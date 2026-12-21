import { and, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import {
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
  type Db,
} from "@paperclipai/db";
import type { IssueCommentMetadata, IssueCommentPresentation } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { redactSensitiveText } from "../../redaction.js";
import { persistActivity } from "../activity-log.js";
import { notifyChatResponseAvailability } from "../chat-response-availability.js";
import { isRecoveryRun } from "../continuation-cause.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { insertIssueComment } from "../issue-comment-writes.js";
import { notifyNativeStatusReassessment } from "../native-status-reassessment-notifications.js";
import { emitSystemTaskBlockedAfterCommit } from "../product-telemetry.js";
import { notifyRoutineExecutionStatus } from "../routine-execution-status-notifications.js";
import { boundRunIssueIdSql } from "../run-task-binding.js";
import { notifyStatusCardIssueChange } from "../status-card-notifications.js";
import { keyValueRow, runLinkRow, systemNoticePresentation } from "./notice-format.js";

/**
 * Guard against infinite recovery loops on deterministic failures (APP-4616).
 *
 * When recovery restores and re-wakes an issue repeatedly and N consecutive
 * recovery-triggered runs on that issue fail with the same `errorCode` and the
 * same normalized `error`, automatic recovery stops re-waking the issue, moves
 * it to `blocked` while keeping its current owner, and posts a system comment
 * naming the repeating error and the failing run IDs.
 *
 * A different error, a succeeded run, or a non-recovery run (such as a user
 * Retry or explicit comment wake) resets the consecutive count.
 */

export const DEFAULT_MAX_CONSECUTIVE_DETERMINISTIC_RECOVERY_FAILURES = 3;
export const REPEATED_RECOVERY_FAILURE_CAUSE = "repeated_recovery_failure" as const;
export const REPEATED_RECOVERY_FAILURE_SCHEMA = "paperclip.repeated-recovery-failure.v1" as const;
export const REPEATED_RECOVERY_FAILURE_ACTOR = "deterministic-recovery-loop-breaker" as const;
export const REPEATED_RECOVERY_FAILURE_COMMENT_TITLE = "Automatic recovery stopped: repeated failure";

const RUN_SAMPLE_LIMIT = 24;
const MAX_COMMENT_ERROR_LENGTH = 500;
const NON_TERMINAL_RUN_STATUSES = new Set(["queued", "running", "scheduled_retry"]);
const FAILED_RECOVERY_STATUSES = new Set(["failed", "timed_out", "interrupted"]);

export type RecoveryLoopRunSample = {
  id: string;
  status: string;
  errorCode: string | null;
  error: string | null;
  retryOfRunId: string | null;
  scheduledRetryReason: string | null;
  contextSnapshot: Record<string, unknown> | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
};

export type DeterministicRecoveryLoopTripped = {
  tripped: true;
  count: number;
  threshold: number;
  errorCode: string;
  normalizedError: string;
  sampleError: string;
  /** Chronological (oldest -> newest) failing recovery run IDs in the streak. */
  runIds: string[];
  latestRunId: string;
};

export type DeterministicRecoveryLoopVerdict =
  | DeterministicRecoveryLoopTripped
  | { tripped: false; count: number; threshold: number };

/**
 * Normalizes a run error string by replacing per-attempt ephemeral values
 * (timestamps, UUIDs, long hex digests, pod/sandbox/run/lease/session IDs,
 * PIDs, attempt counters, loopback ports, durations) while keeping semantic
 * details such as exit codes, file paths, and error names intact.
 */
export function normalizeRecoveryError(error: string | null | undefined): string {
  if (typeof error !== "string") return "";
  return error
    .trim()
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gi, "<timestamp>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<hex>")
    .replace(
      /\b(run(?:_?id)?|lease(?:_?id)?|session(?:_?id)?|sandbox(?:_?id|_?name)?|pod(?:_?name)?)\s*([=:])\s*["']?[^\s,"'()\[\]{}]+["']?/gi,
      "$1$2<id>",
    )
    .replace(/\b(pod|sandbox|container)\s+["']?([a-z0-9][a-z0-9._-]*\d[a-z0-9._-]*)["']?/gi, "$1 <id>")
    .replace(/\bpid\s*(?:=|:|\s)\s*\d+\b/gi, "pid=<pid>")
    .replace(/\battempt\s*(?:=|:|\s)\s*\d+(?:\s*\/\s*\d+)?\b/gi, "attempt=<n>")
    .replace(/\b(127\.0\.0\.1|localhost):\d+\b/gi, "$1:<port>")
    .replace(/\b\d+(?:\.\d+)?\s*ms\b/gi, "<duration>")
    .replace(/\bafter\s+\d+(?:\.\d+)?\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes)\b/gi, "after <duration>")
    .replace(/\b\d{10,13}\b/g, "<epoch>")
    .replace(/\s+/g, " ")
    .trim();
}

function isSyntheticDispatchRefusal(run: Pick<RecoveryLoopRunSample, "status" | "startedAt" | "errorCode">): boolean {
  return run.status === "cancelled" && run.startedAt === null && run.errorCode === "execution_reconciliation_required";
}

function compareNewestFirst(a: RecoveryLoopRunSample, b: RecoveryLoopRunSample): number {
  const timeDiff = b.createdAt.getTime() - a.createdAt.getTime();
  if (timeDiff !== 0) return timeDiff;
  return b.id.localeCompare(a.id);
}

/**
 * Inspects an issue's recent runs (in any order) and reports whether the
 * newest consecutive recovery-triggered terminal runs have failed at least
 * `threshold` times in a row with the same `errorCode` and normalized `error`.
 */
export function detectConsecutiveDeterministicRecoveryFailure(
  runs: RecoveryLoopRunSample[],
  options?: { threshold?: number },
): DeterministicRecoveryLoopVerdict {
  const threshold = Math.max(
    1,
    Math.floor(options?.threshold ?? DEFAULT_MAX_CONSECUTIVE_DETERMINISTIC_RECOVERY_FAILURES),
  );
  const ordered = [...runs].sort(compareNewestFirst);
  const seen = new Set<string>();
  const matched: RecoveryLoopRunSample[] = [];
  let target: { errorCode: string; normalizedError: string; sampleError: string } | null = null;

  for (const run of ordered) {
    if (seen.has(run.id)) continue;
    seen.add(run.id);
    if (NON_TERMINAL_RUN_STATUSES.has(run.status)) continue;
    if (isSyntheticDispatchRefusal(run)) continue;
    if (!FAILED_RECOVERY_STATUSES.has(run.status)) break;
    if (!isRecoveryRun(run)) break;
    const errorCode = run.errorCode?.trim() ?? "";
    if (!errorCode) break;
    const normalizedError = normalizeRecoveryError(run.error);
    if (!target) {
      target = {
        errorCode,
        normalizedError,
        sampleError: run.error?.trim() || errorCode,
      };
      matched.push(run);
      continue;
    }
    if (errorCode !== target.errorCode || normalizedError !== target.normalizedError) break;
    matched.push(run);
  }

  if (target && matched.length >= threshold) {
    return {
      tripped: true,
      count: matched.length,
      threshold,
      errorCode: target.errorCode,
      normalizedError: target.normalizedError,
      sampleError: target.sampleError,
      runIds: [...matched].reverse().map((run) => run.id),
      latestRunId: matched[0]!.id,
    };
  }
  return { tripped: false, count: matched.length, threshold };
}

export async function readConsecutiveDeterministicRecoveryFailure(
  db: Db,
  input: { companyId: string; issueId: string; threshold?: number },
): Promise<DeterministicRecoveryLoopVerdict> {
  const runs = await db
    .select({
      id: heartbeatRuns.id,
      status: heartbeatRuns.status,
      errorCode: heartbeatRuns.errorCode,
      error: heartbeatRuns.error,
      retryOfRunId: heartbeatRuns.retryOfRunId,
      scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
      contextSnapshot: heartbeatRuns.contextSnapshot,
      startedAt: heartbeatRuns.startedAt,
      finishedAt: heartbeatRuns.finishedAt,
      createdAt: heartbeatRuns.createdAt,
    })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, input.companyId),
        or(
          eq(heartbeatRuns.issueId, input.issueId),
          eq(heartbeatRuns.nativeIssueId, input.issueId),
          sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${input.issueId}`,
        ),
        sql`${boundRunIssueIdSql()} = ${input.issueId}`,
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(RUN_SAMPLE_LIMIT);

  return detectConsecutiveDeterministicRecoveryFailure(runs, { threshold: input.threshold });
}

function summarizeErrorForComment(raw: string): string {
  const redacted = redactSensitiveText(raw).replace(/\s+/g, " ").trim();
  if (redacted.length <= MAX_COMMENT_ERROR_LENGTH) return redacted;
  return `${redacted.slice(0, MAX_COMMENT_ERROR_LENGTH - 3)}...`;
}

export function buildRepeatedRecoveryFailureComment(streak: DeterministicRecoveryLoopTripped): {
  body: string;
  presentation: IssueCommentPresentation;
  metadata: IssueCommentMetadata;
} {
  const safeError = summarizeErrorForComment(streak.sampleError || streak.normalizedError || streak.errorCode);
  const safeNormalized = summarizeErrorForComment(streak.normalizedError || streak.errorCode);
  const formattedRunIds = streak.runIds.map((id) => `\`${id}\``).join(", ");

  const body = [
    `Automatic recovery stopped after ${streak.count} consecutive recovery runs failed with the same error (\`${streak.errorCode}\`). This issue has been moved to \`blocked\` and remains assigned to its current owner.`,
    "",
    `- Error code: \`${streak.errorCode}\``,
    `- Repeating error: \`${safeError}\``,
    `- Failing recovery runs: ${formattedRunIds}`,
    "",
    "Fix the underlying failure, then press Retry or send a new message to start a fresh attempt.",
  ].join("\n");

  const presentation = systemNoticePresentation({
    tone: "danger",
    title: REPEATED_RECOVERY_FAILURE_COMMENT_TITLE,
  });

  const metadata: IssueCommentMetadata = {
    version: 1,
    sections: [
      {
        title: "Repeated recovery failure",
        rows: [
          keyValueRow("Error code", streak.errorCode),
          keyValueRow("Consecutive recovery failures", String(streak.count)),
          keyValueRow("Normalized error", safeNormalized),
          ...streak.runIds.map((runId, index) =>
            runLinkRow(`Recovery run ${index + 1}`, { id: runId, status: "failed" }),
          ),
        ],
      },
    ],
  };

  return { body, presentation, metadata };
}

/**
 * Stops automatic recovery for an issue whose consecutive recovery-triggered
 * runs keep failing with the same deterministic error.
 *
 * Runs inside the caller's transaction following the shared lock order
 * (`issues` -> `issueRecoveryActions`):
 * 1. Moves the issue to `blocked` (keeping its current assignee unchanged).
 * 2. Invalidates any pending automatic continuation deliveries for the issue.
 * 3. Resolves superseded active/escalated recovery holds and records one active
 *    board-owned `repeated_recovery_failure` action so recovery sweeps leave
 *    the issue alone while a human Retry remains unblocked.
 * 4. Posts one deduplicated system comment naming the repeating error and the
 *    failing recovery run IDs.
 */
export async function blockIssueForRepeatedRecoveryFailure(
  tx: Db,
  input: {
    companyId: string;
    issueId: string;
    streak: DeterministicRecoveryLoopTripped;
    now?: Date;
    pendingActionId?: string;
    pendingDecision?: SQL;
  },
): Promise<{ blocked: boolean; commentId: string | null; recoveryActionId: string | null }> {
  const now = input.now ?? new Date();
  const { companyId, issueId, streak } = input;

  const [issue] = await tx
    .select()
    .from(issues)
    .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
    .for("update");
  if (!issue || ["done", "cancelled"].includes(issue.status)) {
    return { blocked: false, commentId: null, recoveryActionId: null };
  }

  const streakEvidence = {
    schema: REPEATED_RECOVERY_FAILURE_SCHEMA,
    errorCode: streak.errorCode,
    normalizedError: streak.normalizedError,
    count: streak.count,
    threshold: streak.threshold,
    runIds: streak.runIds,
    latestRunId: streak.latestRunId,
    recordedAt: now.toISOString(),
  };

  const safeError = summarizeErrorForComment(streak.sampleError || streak.normalizedError || streak.errorCode);
  const nextActionNote = `Automatic recovery stopped after ${streak.count} consecutive recovery runs failed with ${streak.errorCode}: ${safeError}. Fix the underlying error, then press Retry.`;

  const previousStatus = issue.status;
  if (issue.status !== "blocked" || issue.executionRunId !== null || issue.checkoutRunId !== null) {
    await notifyNativeStatusReassessment(tx, { companyId, issueId: issue.id });
    if (issue.status !== "blocked") {
      await notifyChatResponseAvailability(tx, { companyId, issueId: issue.id });
    }
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.issueMonitors);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
    await notifyStatusCardIssueChange(tx, companyId);
    await notifyRoutineExecutionStatus(tx, issue.id, companyId);
    const [projected] = await tx
      .update(issues)
      .set({
        status: "blocked",
        executionRunId: null,
        checkoutRunId: null,
        blockedTransitionAt: issue.status === "blocked" ? (issue.blockedTransitionAt ?? now) : now,
        updatedAt: now,
      })
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issue.id)))
      .returning();
    if (projected && previousStatus !== "blocked") {
      await emitSystemTaskBlockedAfterCommit(tx, projected, previousStatus);
      await persistActivity(tx, {
        companyId,
        actorType: "system",
        actorId: REPEATED_RECOVERY_FAILURE_ACTOR,
        action: "issue.updated",
        entityType: "issue",
        entityId: issue.id,
        agentId: issue.assigneeAgentId,
        runId: streak.latestRunId,
        details: {
          status: "blocked",
          previousStatus,
          reason: REPEATED_RECOVERY_FAILURE_CAUSE,
          errorCode: streak.errorCode,
          consecutiveFailures: streak.count,
          runIds: streak.runIds,
          _previous: { status: previousStatus },
        },
      });
    }
  }

  // Invalidate any pending automatic continuation deliveries on this issue.
  if (input.pendingActionId) {
    await tx
      .update(issueRecoveryActions)
      .set({
        updatedAt: now,
        evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify({
          continuationDelivery: "invalidated",
          repeatedRecoveryFailure: streakEvidence,
        })}::jsonb`,
      })
      .where(
        input.pendingDecision ??
          and(
            eq(issueRecoveryActions.companyId, companyId),
            eq(issueRecoveryActions.id, input.pendingActionId),
            sql`${issueRecoveryActions.evidence}->>'continuationDelivery' = 'pending'`,
          ),
      );
  }
  await tx
    .update(issueRecoveryActions)
    .set({
      updatedAt: now,
      evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify({
        continuationDelivery: "invalidated",
        repeatedRecoveryFailure: streakEvidence,
      })}::jsonb`,
    })
    .where(
      and(
        eq(issueRecoveryActions.companyId, companyId),
        eq(issueRecoveryActions.sourceIssueId, issue.id),
        eq(issueRecoveryActions.status, "resolved"),
        sql`${issueRecoveryActions.evidence}->>'continuationDelivery' = 'pending'`,
        sql`(${issueRecoveryActions.evidence} ? 'freshContinuation'
          or coalesce(${issueRecoveryActions.evidence}#>>'{executionReconciliation,actorId}', '') in ('fresh-continuation', 'execution-recovery', 'system', ''))`,
      ),
    );

  // Release settled no-replay holds for the latest failing run (unless they carry
  // workspace-restore evidence) so held-execution sweeps do not re-poll them and
  // a human Retry is not blocked once the underlying issue is fixed.
  const settledNoReplay = await tx
    .select()
    .from(issueRecoveryActions)
    .where(
      and(
        eq(issueRecoveryActions.companyId, companyId),
        eq(issueRecoveryActions.sourceIssueId, issue.id),
        eq(issueRecoveryActions.status, "resolved"),
        sql`coalesce(${issueRecoveryActions.evidence}->>'runId', ${issueRecoveryActions.evidence}->>'sourceRunId') = ${streak.latestRunId}`,
        sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`,
        sql`not (${issueRecoveryActions.evidence} ?| array['workspaceRestoreFailure', 'workspaceRestoreRecovery'])`,
      ),
    )
    .for("update");
  for (const hold of settledNoReplay) {
    const { automaticRecovery, ...restEvidence } = hold.evidence;
    await tx
      .update(issueRecoveryActions)
      .set({
        updatedAt: now,
        nextAction: nextActionNote,
        resolutionNote: REPEATED_RECOVERY_FAILURE_CAUSE,
        evidence: {
          ...restEvidence,
          ...(automaticRecovery !== undefined ? { automaticRecoveryHistory: automaticRecovery } : {}),
          repeatedRecoveryFailure: streakEvidence,
        },
      })
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.id, hold.id)));
  }

  // Respect the unique index `issue_recovery_actions_active_source_uq` (at most
  // one active/escalated action per issue): settle any existing active holds,
  // then ensure one active board-owned `repeated_recovery_failure` hold exists.
  const activeActions = await tx
    .select()
    .from(issueRecoveryActions)
    .where(
      and(
        eq(issueRecoveryActions.companyId, companyId),
        eq(issueRecoveryActions.sourceIssueId, issue.id),
        inArray(issueRecoveryActions.status, ["active", "escalated"]),
      ),
    )
    .for("update");

  let recoveryActionId: string | null = null;
  const existingBreakerAction = activeActions.find(
    (action) => action.cause === REPEATED_RECOVERY_FAILURE_CAUSE,
  );
  for (const action of activeActions) {
    if (existingBreakerAction && action.id === existingBreakerAction.id) continue;
    const { automaticRecovery, ...restEvidence } = action.evidence;
    const keepWorkspaceEvidence =
      action.evidence.workspaceRestoreFailure !== undefined ||
      action.evidence.workspaceRestoreRecovery !== undefined;
    await tx
      .update(issueRecoveryActions)
      .set({
        status: "resolved",
        outcome: "blocked",
        resolvedAt: now,
        updatedAt: now,
        wakePolicy: null,
        monitorPolicy: null,
        nextAction: nextActionNote,
        resolutionNote: REPEATED_RECOVERY_FAILURE_CAUSE,
        evidence: {
          ...(keepWorkspaceEvidence ? action.evidence : restEvidence),
          ...(!keepWorkspaceEvidence && automaticRecovery !== undefined
            ? { automaticRecoveryHistory: automaticRecovery }
            : {}),
          ...(action.evidence.continuationDelivery === "pending"
            ? { continuationDelivery: "invalidated" }
            : {}),
          repeatedRecoveryFailure: streakEvidence,
        },
      })
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.id, action.id)));
  }

  if (existingBreakerAction) {
    recoveryActionId = existingBreakerAction.id;
    await tx
      .update(issueRecoveryActions)
      .set({
        updatedAt: now,
        nextAction: nextActionNote,
        attemptCount: streak.count,
        maxAttempts: streak.threshold,
        returnOwnerAgentId: issue.assigneeAgentId,
        evidence: {
          ...existingBreakerAction.evidence,
          runId: streak.latestRunId,
          originalFailureCode: streak.errorCode,
          repeatedRecoveryFailure: streakEvidence,
        },
      })
      .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.id, existingBreakerAction.id)));
  } else {
    const [created] = await tx
      .insert(issueRecoveryActions)
      .values({
        companyId,
        sourceIssueId: issue.id,
        kind: "active_run_watchdog",
        status: "active",
        ownerType: "board",
        ownerAgentId: null,
        ownerUserId: null,
        returnOwnerAgentId: issue.assigneeAgentId,
        cause: REPEATED_RECOVERY_FAILURE_CAUSE,
        fingerprint: `repeated-recovery-failure:${streak.latestRunId}`,
        nextAction: nextActionNote,
        wakePolicy: null,
        monitorPolicy: null,
        attemptCount: streak.count,
        maxAttempts: streak.threshold,
        evidence: {
          runId: streak.latestRunId,
          originalFailureCode: streak.errorCode,
          repeatedRecoveryFailure: streakEvidence,
        },
      })
      .returning({ id: issueRecoveryActions.id });
    recoveryActionId = created?.id ?? null;
  }

  // Deduplicate the comment per streak (`latestRunId`) under the issue row lock.
  const commentKey = `repeated-recovery-failure:${streak.latestRunId}`;
  const [existingComment] = await tx
    .select({ id: issueComments.id })
    .from(issueComments)
    .where(
      and(
        eq(issueComments.companyId, companyId),
        eq(issueComments.issueId, issue.id),
        eq(issueComments.clientRequestId, commentKey),
        isNull(issueComments.deletedAt),
      ),
    )
    .limit(1);

  let commentId = existingComment?.id ?? null;
  if (!commentId) {
    const notice = buildRepeatedRecoveryFailureComment(streak);
    const [inserted] = await insertIssueComment(tx, {
      companyId,
      issueId: issue.id,
      authorType: "system",
      clientRequestId: commentKey,
      body: notice.body,
      presentation: notice.presentation,
      metadata: notice.metadata,
    });
    commentId = inserted?.id ?? null;
    await persistActivity(tx, {
      companyId,
      actorType: "system",
      actorId: REPEATED_RECOVERY_FAILURE_ACTOR,
      action: "issue.execution_recovery_settled",
      entityType: "issue",
      entityId: issue.id,
      agentId: issue.assigneeAgentId,
      runId: streak.latestRunId,
      details: {
        reason: REPEATED_RECOVERY_FAILURE_CAUSE,
        recoveryActionId,
        commentId,
        errorCode: streak.errorCode,
        normalizedError: streak.normalizedError,
        consecutiveFailures: streak.count,
        threshold: streak.threshold,
        runIds: streak.runIds,
        outcome: "blocked",
      },
    });
    logger.warn(
      {
        companyId,
        issueId: issue.id,
        assigneeAgentId: issue.assigneeAgentId,
        errorCode: streak.errorCode,
        consecutiveFailures: streak.count,
        runIds: streak.runIds,
        recoveryActionId,
        commentId,
      },
      "Stopped automatic recovery loop after consecutive identical recovery failures",
    );
  }

  return { blocked: true, commentId, recoveryActionId };
}
