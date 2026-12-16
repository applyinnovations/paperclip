import { and, desc, eq, inArray, sql, type SQLWrapper } from "drizzle-orm";
import { activityLog, heartbeatRuns, issueRecoveryActions, issueRelations, issues, type Db } from "@paperclipai/db";
import { holdOwnsBlockedStatus } from "./recovery-hold-blocked-status.js";
import { persistActivity, type ActivityPublication } from "./activity-log.js";
import { hasPendingAgentExecutionStage, parseIssueExecutionState } from "./issue-execution-policy.js";
import { issueTreeControlService } from "./issue-tree-control.js";
import { getExecutionBlocker } from "./execution-blocker.js";

export const BLOCK_ATTRIBUTION_WINDOW_MS = 10_000;

/** Reason recorded when recovery admits the pending stage's participant and restores `in_review`. */
export const REVIEW_STAGE_RECOVERY_RETRY_RESTORED = "review_stage_recovery_retry_restored";

type BlockEntry = { actorType: string; actorId: string; agentId: string | null; details: unknown };

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function blockedStatusDetailsSql(details: SQLWrapper) {
  return sql`(${details}->>'status' = 'blocked' or ${details}->>'toStatus' = 'blocked'
    or ${details}->'changes'->'status'->>'to' = 'blocked')`;
}

export function attributeBlock(entry: BlockEntry | undefined,
  assigneeAgentId: string | null): "user" | "assignee" | "system" | "unknown" {
  if (!entry) return "unknown";
  const details = object(entry.details);
  if (entry.actorType === "user") return "user";
  if (entry.actorType === "agent") return entry.agentId && entry.agentId === assigneeAgentId ? "assignee" : "system";
  if (entry.actorId === "native-status-committer" && details.source === "native_status_decision"
    && details.reasonCode !== "durable_dependency_blocker_bound") return "assignee";
  return "system";
}

type SourceRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "finishedAt">;
type Task = typeof issues.$inferSelect;

async function blockEntryNear(db: Db, task: Task, blockedAt: number): Promise<BlockEntry | undefined> {
  const [entry] = await db.select({ actorType: activityLog.actorType, actorId: activityLog.actorId,
    agentId: activityLog.agentId, details: activityLog.details }).from(activityLog).where(and(
    eq(activityLog.companyId, task.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, task.id),
    sql`${activityLog.createdAt} between ${new Date(blockedAt - BLOCK_ATTRIBUTION_WINDOW_MS).toISOString()}::timestamptz
      and ${new Date(blockedAt + BLOCK_ATTRIBUTION_WINDOW_MS).toISOString()}::timestamptz`,
    blockedStatusDetailsSql(activityLog.details),
  )).orderBy(desc(activityLog.createdAt)).limit(1);
  return entry;
}

export async function latestBlockEntry(db: Db, task: Task): Promise<BlockEntry | undefined> {
  const blockedAt = task.blockedTransitionAt?.getTime();
  const near = blockedAt === undefined ? undefined : await blockEntryNear(db, task, blockedAt);
  if (near) return near;
  const [latest] = await db.select({ actorType: activityLog.actorType, actorId: activityLog.actorId,
    agentId: activityLog.agentId, details: activityLog.details }).from(activityLog).where(and(
    eq(activityLog.companyId, task.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, task.id),
    blockedStatusDetailsSql(activityLog.details),
  )).orderBy(desc(activityLog.createdAt)).limit(1);
  return latest;
}

async function hasOpenBlocker(db: Db, task: Task) {
  const [openBlocker] = await db.select({ id: issueRelations.id }).from(issueRelations)
    .innerJoin(issues, and(eq(issues.id, issueRelations.issueId), eq(issues.companyId, issueRelations.companyId)))
    .where(and(eq(issueRelations.companyId, task.companyId), eq(issueRelations.relatedIssueId, task.id),
      eq(issueRelations.type, "blocks"), sql`${issues.status} not in ('done', 'cancelled')`)).limit(1);
  return Boolean(openBlocker);
}

function pendingStage(task: Task) {
  const state = parseIssueExecutionState(task.executionState);
  return { stageId: state?.currentStageId ?? null, stageType: state?.currentStageType ?? null };
}

export async function liftInterruptionBlock(db: Db, task: Task,
  actions: Array<typeof issueRecoveryActions.$inferSelect>, sources: SourceRun[], successorRunId: string) {
  if (task.status !== "blocked" || task.unblockDescriptor) return;
  const sourceFor = (action: typeof issueRecoveryActions.$inferSelect) =>
    sources.find(run => run.id === String(action.evidence.runId ?? action.evidence.sourceRunId));
  const blockedAt = task.blockedTransitionAt?.getTime();
  const receiptless = actions.every(action =>
    action.evidence.workspaceFinalizationBlock === undefined && action.evidence.nativeFailureBlock === undefined);
  const owned = actions.some(action => { const run = sourceFor(action); return run && holdOwnsBlockedStatus(action, task, run); })
    || (receiptless && task.lastStatusDecisionId === null && blockedAt !== undefined
      && sources.some(run => run.finishedAt !== null && blockedAt >= run.finishedAt.getTime() - 1_000));
  if (!owned) return;
  const blockEntry = blockedAt === undefined ? undefined : await blockEntryNear(db, task, blockedAt);
  if (attributeBlock(blockEntry, task.assigneeAgentId) === "user") return;
  if (await hasOpenBlocker(db, task)) return;
  // A pending agent review/approval stage goes back to its reviewer, not to the implementer's `todo`.
  const reviewStage = hasPendingAgentExecutionStage(task, task.assigneeAgentId);
  const status = reviewStage ? "in_review" : "todo";
  // `statusVersion` is bumped by the issues status trigger on every status change.
  const lifted = await db.update(issues).set({ status, blockedTransitionAt: null, blockedOwnerNotifiedAt: null,
    updatedAt: new Date() }).where(and(eq(issues.companyId, task.companyId), eq(issues.id, task.id),
    eq(issues.status, "blocked"), eq(issues.statusVersion, task.statusVersion))).returning({ id: issues.id });
  if (!lifted.length) return;
  await persistActivity(db, { companyId: task.companyId, actorType: "system", actorId: "task-recovery",
    action: "issue.updated", entityType: "issue", entityId: task.id,
    details: reviewStage
      ? { status, previousStatus: "blocked", reason: REVIEW_STAGE_RECOVERY_RETRY_RESTORED,
        reasonCode: REVIEW_STAGE_RECOVERY_RETRY_RESTORED, ...pendingStage(task), successorRunId,
        _previous: { status: "blocked" } }
      : { status, previousStatus: "blocked", reason: "continuation_queued", successorRunId,
        _previous: { status: "blocked" } } });
}

/** Holds that only park a stalled review; once its participant is admitted again they are settled. */
const STALLED_REVIEW_HOLD_KINDS = ["stranded_assigned_issue", "missing_disposition"];
const STALLED_REVIEW_HOLD_CAUSES = ["execution_review_participant_recovery", "issue_review_path_lost", "stranded_assigned_issue"];

export type RestoreBlockedPendingStageInput = {
  task: Task;
  agentId: string | null | undefined;
  successorRunId: string;
  source: string;
  taskRetryRequestId?: string | null;
  recoveryActionId?: string | null;
};

/**
 * Restores `in_review` when a retry or recovery admits a run for the
 * participant of the issue's pending agent review/approval stage while a
 * recovery hold left the issue `blocked`. Runs inside the caller's issue-row
 * lock and fails closed: declared unblock owners, open dependencies, subtree
 * pauses, execution blocker holds and person-made blocks all keep `blocked`.
 * Returns the activity publication to emit after commit, or null when nothing changed.
 */
export async function restoreBlockedPendingStageForAdmittedRun(tx: Db,
  input: RestoreBlockedPendingStageInput): Promise<ActivityPublication | null> {
  const { task, agentId } = input;
  if (task.status !== "blocked" || task.unblockDescriptor || !agentId) return null;
  if (!hasPendingAgentExecutionStage(task, agentId)) return null;
  if (await hasOpenBlocker(tx, task)) return null;
  if (await issueTreeControlService(tx).getActivePauseHoldGate(task.companyId, task.id)) return null;
  if (await getExecutionBlocker(tx, task.companyId, task.id, { recoveryHoldOnly: true })) return null;
  if (attributeBlock(await latestBlockEntry(tx, task), task.assigneeAgentId) === "user") return null;
  const now = new Date();
  const restored = await tx.update(issues).set({ status: "in_review", blockedTransitionAt: null,
    blockedOwnerNotifiedAt: null, updatedAt: now }).where(and(eq(issues.companyId, task.companyId),
    eq(issues.id, task.id), eq(issues.status, "blocked"), eq(issues.statusVersion, task.statusVersion)))
    .returning({ id: issues.id });
  if (!restored.length) return null;
  await tx.update(issueRecoveryActions).set({ status: "resolved", outcome: "restored",
    resolutionNote: REVIEW_STAGE_RECOVERY_RETRY_RESTORED, resolvedAt: now, updatedAt: now })
    .where(and(eq(issueRecoveryActions.companyId, task.companyId), eq(issueRecoveryActions.sourceIssueId, task.id),
      inArray(issueRecoveryActions.status, ["active", "escalated"]),
      inArray(issueRecoveryActions.kind, STALLED_REVIEW_HOLD_KINDS),
      inArray(issueRecoveryActions.cause, STALLED_REVIEW_HOLD_CAUSES)));
  const { publication } = await persistActivity(tx, { companyId: task.companyId, actorType: "system",
    actorId: "task-recovery", action: "issue.updated", entityType: "issue", entityId: task.id, agentId,
    runId: input.successorRunId, details: { status: "in_review", previousStatus: "blocked",
      reason: REVIEW_STAGE_RECOVERY_RETRY_RESTORED, reasonCode: REVIEW_STAGE_RECOVERY_RETRY_RESTORED,
      source: input.source, ...pendingStage(task), successorRunId: input.successorRunId,
      ...(input.taskRetryRequestId ? { taskRetryRequestId: input.taskRetryRequestId } : {}),
      ...(input.recoveryActionId ? { recoveryActionId: input.recoveryActionId } : {}),
      _previous: { status: "blocked" } } });
  return publication;
}
