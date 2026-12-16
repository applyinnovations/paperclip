import { and, desc, eq, getTableColumns, notInArray, or, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, heartbeatRuns, issues, issueWorkProducts, type Db } from "@paperclipai/db";
import { isWaitingConversation } from "../agent-conversations.js";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { externalConversationStateSql } from "../slack-conversation-state.js";
import { isHeartbeatWakeOnDemandEnabled } from "../heartbeat-policy.js";
import {
  executeIssuePostCommitActions,
  issueService,
  TERMINAL_HEARTBEAT_RUN_STATUSES,
  type IssuePostCommitAction,
} from "../issues.js";
import {
  finalStageApprovalOutcome,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
} from "../issue-execution-policy.js";
import {
  buildIssueReviewPathLostIdempotencyKey,
  buildReviewPathTransientRetryWake,
  decideIssueReviewPathRecovery,
  ISSUE_REVIEW_PATH_LOST_WAKE_REASON,
  isReviewPathRecoveryIdempotencyConflict,
  REVIEW_PATH_TRANSIENT_RETRY_MAX,
  readReviewPathTransientRetryCount,
  reviewPathConsumedRefFromRun,
  type ReviewPathTransientRetryWake,
} from "./review-path-recovery.js";
import { reconcileReviewPathPullRequests } from "./review-path-pr-reconciliation.js";
import { buildStrandedRecoveryEscalationNotice } from "./stranded-notice.js";
import { hasUnconsumedIssueMonitorPath } from "./issue-graph-liveness.js";

/** Queues an agent wake; the heartbeat `enqueueWakeup` / recovery wakeup shape. */
export type ReviewPathRecoveryWakeup = (
  agentId: string,
  opts: {
    source: "automation";
    triggerDetail: "system";
    reason: string;
    idempotencyKey?: string | null;
    payload: Record<string, unknown>;
    contextSnapshot: Record<string, unknown>;
    requestedByActorType: "system";
    requestedByActorId: string;
  },
) => Promise<{ id: string } | null>;

export type ReviewPathRecoveryEscalationResult =
  | { kind: "escalated"; recoveryActionId: string }
  | { kind: "transient_retry_queued"; runId: string | null; attempt: number }
  | { kind: "reconciled"; outcome: "pr_merged" | "pr_approved"; status: string };

type Fenced = {
  issue: typeof issues.$inferSelect;
};

/**
 * A spent repair wake must leave an operator action, never another automatic
 * wake — unless the repair never ran (a transient failure, retried a bounded
 * number of times) or a linked pull request already settles the review.
 *
 * `enqueueWakeup` queues the transient retry and wakes the return assignee
 * after an approved-PR hand-back. Without it, a transient failure escalates.
 */
export async function escalateExhaustedIssueReviewPathRecovery(
  db: Db,
  input: {
    run: typeof heartbeatRuns.$inferSelect;
    issueId: string;
    enqueueWakeup?: ReviewPathRecoveryWakeup;
  },
): Promise<ReviewPathRecoveryEscalationResult | null> {
  const { run, issueId } = input;
  const consumedPathRef = reviewPathConsumedRefFromRun({
    runId: run.id, issueId, contextSnapshot: run.contextSnapshot,
  });
  const transientRetry = input.enqueueWakeup
    ? buildReviewPathTransientRetryWake({ issueId, run })
    : null;

  // Pass 1: reconcile against linked PRs, or claim the transient retry.
  const first = await settleUnderIssueFence(db, input, { allowTransientRetry: transientRetry !== null });
  if (first?.kind !== "transient_retry") return first;

  const queued = await queueTransientRetry(db, { run, issueId, wake: transientRetry!, enqueueWakeup: input.enqueueWakeup! });
  if (queued) return queued;
  // The wake was refused (agent paused, budget stop, ...). Escalate rather
  // than leave the task in review with nothing scheduled.
  const second = await settleUnderIssueFence(db, input, { allowTransientRetry: false });
  return second?.kind === "transient_retry" ? null : second;

  async function settleUnderIssueFence(
    database: Db,
    args: typeof input,
    opts: { allowTransientRetry: boolean },
  ): Promise<ReviewPathRecoveryEscalationResult | { kind: "transient_retry" } | null> {
    const publications: ActivityPublication[] = [];
    const postCommitActions: IssuePostCommitAction[] = [];
    let wakeReturnAssignee: string | null = null;
    const result = await database.transaction(async (tx) => {
      const fenced = await lockExhaustedReviewIssue(tx as unknown as Db, args.run, args.issueId);
      if (!fenced) return null;
      const { issue } = fenced;

      const reconciled = await reconcileLinkedPullRequests(tx as unknown as Db, {
        run: args.run, issue, consumedPathRef,
      });
      if (reconciled) {
        publications.push(...reconciled.publications);
        postCommitActions.push(...reconciled.postCommitActions);
        wakeReturnAssignee = reconciled.wakeAgentId;
        return reconciled.result;
      }

      if (opts.allowTransientRetry) return { kind: "transient_retry" as const };
      return escalate(tx as unknown as Db, args.run, issueId, consumedPathRef, publications, postCommitActions);
    });
    for (const publication of publications) publishActivity(publication);
    await executeIssuePostCommitActions(database, postCommitActions);
    if (wakeReturnAssignee && args.enqueueWakeup) {
      await args.enqueueWakeup(wakeReturnAssignee, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId, taskId: issueId, mutation: "review_path_reconciled" },
        contextSnapshot: {
          issueId, taskId: issueId, wakeReason: "issue_assigned", source: "issue.review_path_reconciled",
        },
        requestedByActorType: "system",
        requestedByActorId: "heartbeat",
      }).catch(() => null);
    }
    return result;
  }
}

/**
 * Locks the issue and re-reads every condition that makes the run's repair
 * spent. Shares the issue fence with ownership, monitor and interaction
 * updates, so a task repaired meanwhile is never blocked.
 */
async function lockExhaustedReviewIssue(
  tx: Db,
  run: typeof heartbeatRuns.$inferSelect,
  issueId: string,
): Promise<Fenced | null> {
  // Services must use the transaction connection for implicit settings reads
  // too; borrowing the outer pool deadlocks when its only connection is held.
  const issuesSvc = issueService(tx);
  const issue = await tx.select({ ...getTableColumns(issues), externalConversationState: externalConversationStateSql() }).from(issues)
    .where(and(eq(issues.companyId, run.companyId), eq(issues.id, issueId)))
    .for("update").then((rows) => rows[0] ?? null);
  if (!issue || issue.status !== "in_review" || issue.assigneeAgentId !== run.agentId
    || issue.assigneeUserId || isWaitingConversation(issue)
    || issue.externalConversationState === "waiting") return null;

  // Startup recovery precedes monitor ticks. Preserve a due or claimed check
  // only while the owner still allows the on-demand wake used by dispatch.
  // Otherwise the dispatcher leaves it overdue indefinitely without consuming it.
  if (hasUnconsumedIssueMonitorPath(issue, new Date())) {
    const owner = await tx.select({ runtimeConfig: agents.runtimeConfig }).from(agents)
      .where(and(eq(agents.companyId, run.companyId), eq(agents.id, issue.assigneeAgentId)))
      .then((rows) => rows[0] ?? null);
    if (owner && isHeartbeatWakeOnDemandEnabled(owner)) return null;
  }

  const attention = (await issuesSvc.listReviewAttention(run.companyId, [issue], tx)).get(issueId);
  if (!attention || decideIssueReviewPathRecovery({
    issueId,
    sourceRunId: run.id,
    assigneeAgentId: issue.assigneeAgentId,
    contextSnapshot: run.contextSnapshot,
    reviewAttention: attention,
    existingWake: false,
  }).kind !== "exhausted") return null;

  const latestRun = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, run.companyId), or(
      eq(heartbeatRuns.issueId, issueId),
      eq(heartbeatRuns.nativeIssueId, issueId),
      sql`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId') = ${issueId}`,
    )))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1)
    .then((rows) => rows[0] ?? null);
  if (latestRun?.id !== run.id || !TERMINAL_HEARTBEAT_RUN_STATUSES.has(run.status)) return null;
  return { issue };
}

/**
 * Settles the review from linked pull requests instead of asking the board:
 * a merged PR completes the task, and an open PR the execution policy already
 * approved gets the outcome that approval should have applied. Each change
 * runs in a savepoint; if the issue update is refused (for example a required
 * quality review is still open), nothing is written and the caller escalates.
 */
async function reconcileLinkedPullRequests(
  tx: Db,
  input: { run: typeof heartbeatRuns.$inferSelect; issue: typeof issues.$inferSelect; consumedPathRef: string },
): Promise<{
  result: ReviewPathRecoveryEscalationResult;
  publications: ActivityPublication[];
  postCommitActions: IssuePostCommitAction[];
  wakeAgentId: string | null;
} | null> {
  const { run, issue } = input;
  const pullRequests = await tx.select({
    id: issueWorkProducts.id,
    status: issueWorkProducts.status,
    reviewState: issueWorkProducts.reviewState,
    metadata: issueWorkProducts.metadata,
  }).from(issueWorkProducts).where(and(
    eq(issueWorkProducts.companyId, run.companyId),
    eq(issueWorkProducts.issueId, issue.id),
    eq(issueWorkProducts.type, "pull_request"),
  )).limit(21);
  if (pullRequests.length === 0 || pullRequests.length > 20) return null;

  let policy: ReturnType<typeof normalizeIssueExecutionPolicy> = null;
  try {
    policy = normalizeIssueExecutionPolicy(issue.executionPolicy ?? null);
  } catch {
    return null;
  }
  const state = parseIssueExecutionState(issue.executionState);
  const reconciliation = reconcileReviewPathPullRequests({ pullRequests, policy, state });
  if (reconciliation.kind === "unresolved") return null;

  const outcome = reconciliation.kind === "merged" ? "pr_merged" as const : "pr_approved" as const;
  const handBack = reconciliation.kind === "approved_open" ? finalStageApprovalOutcome(state) : null;
  const patch: Partial<typeof issues.$inferInsert> = handBack?.kind === "hand_back"
    ? { status: handBack.status, ...handBack.assigneePatch }
    : { status: "done" };

  const publications: ActivityPublication[] = [];
  const postCommitActions: IssuePostCommitAction[] = [];
  try {
    const status = await tx.transaction(async (savepoint) => {
      const db = savepoint as unknown as Db;
      const issuesSvc = issueService(db);
      const updated = await issuesSvc.update(issue.id, {
        ...patch,
        companyGuard: run.companyId,
        expectedExecutionLock: { executionRunId: issue.executionRunId, checkoutRunId: issue.checkoutRunId },
      }, db, publications, postCommitActions);
      if (!updated) throw new Error("review-path reconciliation update was not applied");
      const body = reconciliation.kind === "merged"
        ? "The automatic review-path repair ended without a maintained review path, but every linked pull request is already merged. Paperclip marked this task done instead of asking for a disposition."
        : handBack?.kind === "hand_back"
          ? "The automatic review-path repair ended without a maintained review path, but the review stages are already approved and the linked pull request is open with no conflicts or requested changes. Paperclip returned the task to its executor to continue delivery instead of asking for a disposition."
          : "The automatic review-path repair ended without a maintained review path, but the review stages are already approved and completion was requested. Paperclip applied the approved outcome instead of asking for a disposition.";
      const comment = await issuesSvc.addComment(issue.id, body, {}, { authorType: "system" }, db);
      await logActivity(db, {
        companyId: run.companyId,
        actorType: "system",
        actorId: "heartbeat",
        agentId: run.agentId,
        runId: run.id,
        action: reconciliation.kind === "merged"
          ? "issue.review_path_reconciled_pr_merged"
          : "issue.review_path_reconciled_pr_approved",
        entityType: "issue",
        entityId: issue.id,
        details: {
          commentId: comment.id,
          consumedPathRef: input.consumedPathRef,
          pullRequestWorkProductIds: reconciliation.pullRequestIds,
          previousStatus: issue.status,
          status: updated.status,
          previousAssigneeAgentId: issue.assigneeAgentId,
          assigneeAgentId: updated.assigneeAgentId,
        },
      }, publications);
      return updated.status;
    });
    const wakeAgentId = handBack?.kind === "hand_back" && handBack.returnAssignee?.type === "agent"
      ? handBack.returnAssignee.agentId ?? null
      : null;
    return { result: { kind: "reconciled", outcome, status }, publications, postCommitActions, wakeAgentId };
  } catch {
    // The savepoint rolled back: escalate exactly as before.
    return null;
  }
}

async function escalate(
  tx: Db,
  run: typeof heartbeatRuns.$inferSelect,
  issueId: string,
  consumedPathRef: string,
  publications: ActivityPublication[],
  postCommitActions: IssuePostCommitAction[],
): Promise<ReviewPathRecoveryEscalationResult> {
  const issuesSvc = issueService(tx);
  const transientRetries = readReviewPathTransientRetryCount(run.contextSnapshot);
  const nextAction = "Inspect the run, then restore a scheduled check or review path, retry the original assignee, or record an intentional resolution.";
  const recoveryAction = await issueRecoveryActionService(tx).upsertSourceScoped({
    companyId: run.companyId,
    sourceIssueId: issueId,
    kind: "missing_disposition",
    ownerType: "board",
    previousOwnerAgentId: run.agentId,
    returnOwnerAgentId: run.agentId,
    cause: ISSUE_REVIEW_PATH_LOST_WAKE_REASON,
    fingerprint: buildIssueReviewPathLostIdempotencyKey({ issueId, consumedPathRef }),
    evidence: {
      correctiveRunId: run.id,
      correctiveRunStatus: run.status,
      consumedPathRef,
      previousStatus: "in_review",
      recoveryAttempt: 1,
      maxRecoveryAttempts: 1,
      transientRetryCount: transientRetries,
      maxTransientRetries: REVIEW_PATH_TRANSIENT_RETRY_MAX,
    },
    nextAction,
    wakePolicy: { type: "board_escalation", preservesSourceAssignee: true },
    attemptCount: 1,
    maxAttempts: 1,
    lastAttemptAt: run.finishedAt ?? new Date(),
  });
  await issuesSvc.update(issueId, {
    status: "blocked", companyGuard: run.companyId,
  }, tx, publications, postCommitActions);
  const notice = buildStrandedRecoveryEscalationNotice({
    seed: {
      title: "No follow-up scheduled",
      tone: "danger",
      body: run.status === "succeeded"
        ? "The automatic review-path repair finished without saving a scheduled check, reviewer, approval, or other maintained path. Paperclip has blocked this task for a user decision; no further automatic follow-up is scheduled."
        : `The automatic review-path repair could not complete (run ${run.status}${transientRetries > 0 ? ` after ${transientRetries} automatic ${transientRetries === 1 ? "retry" : "retries"}` : ""}). Paperclip has blocked this task for a user decision; no further automatic follow-up is scheduled.`,
      nextAction,
    },
    recoveryCause: ISSUE_REVIEW_PATH_LOST_WAKE_REASON,
    recoveryActionId: recoveryAction.id,
    recoveryOwner: null,
    sourceRun: { id: run.id, agentId: run.agentId, status: run.status },
  });
  const comment = await issuesSvc.addComment(issueId, notice.body, {}, {
    authorType: "system", presentation: notice.presentation, metadata: notice.metadata,
  }, tx);
  await logActivity(tx, {
    companyId: run.companyId,
    actorType: "system",
    actorId: "heartbeat",
    agentId: run.agentId,
    runId: run.id,
    action: "issue.review_path_recovery_exhausted",
    entityType: "issue",
    entityId: issueId,
    details: {
      recoveryActionId: recoveryAction.id, commentId: comment.id, consumedPathRef,
      recoveryAttempt: 1, maxRecoveryAttempts: 1,
      correctiveRunStatus: run.status, transientRetryCount: transientRetries,
    },
  }, publications);
  return { kind: "escalated", recoveryActionId: recoveryAction.id };
}

/**
 * Queues the next repair for a corrective run that never completed. Returns
 * null when no wake now stands for it, so the caller escalates.
 */
async function queueTransientRetry(
  db: Db,
  input: {
    run: typeof heartbeatRuns.$inferSelect;
    issueId: string;
    wake: ReviewPathTransientRetryWake;
    enqueueWakeup: ReviewPathRecoveryWakeup;
  },
): Promise<ReviewPathRecoveryEscalationResult | null> {
  const { run, issueId, wake } = input;
  let conflicted = false;
  const queued = await input.enqueueWakeup(run.agentId, {
    source: "automation",
    triggerDetail: "system",
    reason: ISSUE_REVIEW_PATH_LOST_WAKE_REASON,
    idempotencyKey: wake.idempotencyKey,
    payload: wake.payload,
    contextSnapshot: wake.contextSnapshot,
    requestedByActorType: "system",
    requestedByActorId: "heartbeat",
  }).catch((error: unknown) => {
    if (isReviewPathRecoveryIdempotencyConflict(error)) {
      conflicted = true;
      return null;
    }
    throw error;
  });
  // A concurrent finalizer queued it, or the wake was deferred behind other
  // work: a request still stands, and it is itself a review path.
  const standing = queued ? null : await db.select({ id: agentWakeupRequests.id, runId: agentWakeupRequests.runId })
    .from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, run.companyId),
      eq(agentWakeupRequests.idempotencyKey, wake.idempotencyKey),
      notInArray(agentWakeupRequests.status, ["skipped", "failed", "cancelled"]),
    )).limit(1).then((rows) => rows[0] ?? null);
  if (!queued && !standing) return null;
  if (!queued && conflicted) return { kind: "transient_retry_queued", runId: standing?.runId ?? null, attempt: wake.attempt };

  await logActivity(db, {
    companyId: run.companyId,
    actorType: "system",
    actorId: "heartbeat",
    agentId: run.agentId,
    runId: run.id,
    action: "issue.review_path_recovery_transient_retry_queued",
    entityType: "issue",
    entityId: issueId,
    details: {
      correctiveRunId: run.id,
      correctiveRunStatus: run.status,
      correctiveRunErrorCode: run.errorCode ?? null,
      recoveryRunId: queued?.id ?? standing?.runId ?? null,
      transientRetryAttempt: wake.attempt,
      maxTransientRetries: REVIEW_PATH_TRANSIENT_RETRY_MAX,
      recoveryAttempt: 1,
      maxRecoveryAttempts: 1,
    },
  });
  return { kind: "transient_retry_queued", runId: queued?.id ?? standing?.runId ?? null, attempt: wake.attempt };
}
