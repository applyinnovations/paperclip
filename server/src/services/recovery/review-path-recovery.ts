import { createHash } from "node:crypto";
import type { IssueReviewAttention } from "@paperclipai/shared";
import { boundExternalChatProvider } from "../native-runtime/external-chat-provider.js";
import { extractWakeCommentIds } from "../../modules/run-dispatch/index.js";
import { withRecoveryContext } from "./status-only-context.js";

export const ISSUE_REVIEW_PATH_LOST_WAKE_REASON = "issue_review_path_lost";
export const REVIEW_PATH_RECOVERY_INSTRUCTION =
  "This issue is still in review but its last maintained review path was consumed. Restore a reviewer, interaction, approval, monitor, or other durable waiting path, or choose an explicit disposition. If an async check is still pending, persist a one-shot issue monitor before ending this run and report its scheduled check time. A promise to check later or a background watcher is not a maintained review path. This is the only automatic review-path recovery wake for this fingerprint; ending without a maintained path will require a user decision.";
const REVIEW_PATH_RECOVERY_IDEMPOTENCY_INDEX = "agent_wakeup_requests_review_path_recovery_idempotency_uq";

function readNonEmptyString(value: unknown) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function buildReviewPathRecoveryDisposition(context: Record<string, unknown>) {
  if (!isIssueReviewPathRecoveryRun(context)) return null;
  return {
    attempt: 1,
    maxAttempts: 1,
    sourceRunId: readNonEmptyString(context.sourceRunId),
    instruction: REVIEW_PATH_RECOVERY_INSTRUCTION,
  };
}

export function isIssueReviewPathRecoveryRun(contextSnapshot: Record<string, unknown> | null | undefined) {
  return readNonEmptyString(contextSnapshot?.wakeReason) === ISSUE_REVIEW_PATH_LOST_WAKE_REASON
    || contextSnapshot?.reviewPathRecoveryAttempt === 1;
}

export function reviewPathConsumedRefFromRun(input: {
  runId: string;
  issueId: string;
  contextSnapshot: Record<string, unknown> | null | undefined;
}) {
  const context = input.contextSnapshot ?? {};
  return readNonEmptyString(context.reviewPathConsumedRef)
    ?? readNonEmptyString(context.interactionId)
    ?? readNonEmptyString(context.approvalId)
    ?? (readNonEmptyString(context.wakeReason)?.startsWith("issue_monitor")
      ? `monitor:${input.issueId}:${readNonEmptyString(context.clearReason) ?? "cleared"}:${String(context.monitorAttemptCount ?? "unknown")}`
      : null)
    ?? input.runId;
}

export function buildIssueReviewPathLostIdempotencyKey(input: {
  issueId: string;
  consumedPathRef: string;
}) {
  const fingerprint = createHash("sha256").update(input.consumedPathRef).digest("hex").slice(0, 24);
  return `${ISSUE_REVIEW_PATH_LOST_WAKE_REASON}:${input.issueId}:${fingerprint}`;
}

export function isReviewPathRecoveryIdempotencyConflict(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const candidate = current as {
      code?: unknown;
      constraint?: unknown;
      constraint_name?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    const constraint = candidate.constraint ?? candidate.constraint_name;
    if (
      candidate.code === "23505"
      && (
        constraint === REVIEW_PATH_RECOVERY_IDEMPOTENCY_INDEX
        || (typeof candidate.message === "string" && candidate.message.includes(REVIEW_PATH_RECOVERY_IDEMPOTENCY_INDEX))
      )
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

/**
 * A corrective review-path run that never completed (an infrastructure,
 * setup, adapter, timeout or cancellation failure) has not used its single
 * recovery attempt: the agent never got to restore a path. Paperclip queues
 * the same repair again, at most this many times per consumed path, before it
 * asks the board for a disposition.
 */
export const REVIEW_PATH_TRANSIENT_RETRY_MAX = 3;

/**
 * Failures a new attempt cannot fix: a person stopped the work, or the
 * account, agent or company needs someone to act first. These escalate at once.
 */
const REVIEW_PATH_NON_TRANSIENT_ERROR_CODES = new Set([
  "operator_interrupted",
  "company_emergency_stop",
  "agent_not_invokable",
  "configuration_incomplete",
  "github_access_denied",
  "issue_reassigned",
  "issue_closed_before_start",
  "provider_quota",
  "native_provider_usage_limit",
  "sandbox_disk_full",
  "missing_low_trust_boundary_scope",
  "unsupported",
]);

export function readReviewPathTransientRetryCount(contextSnapshot: Record<string, unknown> | null | undefined) {
  const value = contextSnapshot?.reviewPathTransientRetryCount;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

/**
 * Whether a finished corrective run ended before the agent could act on the
 * repair. Only a `succeeded` run has spent the single recovery attempt.
 */
export function isTransientReviewPathRecoveryFailure(run: { status: string; errorCode?: string | null }) {
  if (run.status === "succeeded") return false;
  if (run.errorCode && REVIEW_PATH_NON_TRANSIENT_ERROR_CODES.has(run.errorCode)) return false;
  return run.status === "failed" || run.status === "cancelled" || run.status === "timed_out"
    || run.status === "interrupted";
}

export type ReviewPathTransientRetryWake = {
  attempt: number;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  contextSnapshot: Record<string, unknown>;
};

/**
 * The next wake for a corrective run that ended transiently, or null when the
 * run completed, the failure is not transient, or the retry cap is spent.
 */
export function buildReviewPathTransientRetryWake(input: {
  issueId: string;
  run: { id: string; status: string; errorCode?: string | null; contextSnapshot: Record<string, unknown> | null | undefined };
}): ReviewPathTransientRetryWake | null {
  if (!isTransientReviewPathRecoveryFailure(input.run)) return null;
  const context = input.run.contextSnapshot ?? {};
  const attempt = readReviewPathTransientRetryCount(context) + 1;
  if (attempt > REVIEW_PATH_TRANSIENT_RETRY_MAX) return null;
  const consumedPathRef = reviewPathConsumedRefFromRun({
    runId: input.run.id, issueId: input.issueId, contextSnapshot: context,
  });
  const payload = withRecoveryContext({
    issueId: input.issueId,
    taskId: input.issueId,
    sourceIssueId: input.issueId,
    sourceRunId: readNonEmptyString(context.sourceRunId) ?? input.run.id,
    transientFailureRunId: input.run.id,
    reviewPathLost: true,
    reviewPathConsumedRef: consumedPathRef,
    reviewPathRecoveryAttempt: 1,
    maxReviewPathRecoveryAttempts: 1,
    reviewPathTransientRetryCount: attempt,
    maxReviewPathTransientRetries: REVIEW_PATH_TRANSIENT_RETRY_MAX,
    instruction: REVIEW_PATH_RECOVERY_INSTRUCTION,
  }, "normal_model");
  return {
    attempt,
    // Stays under the review-path idempotency index (`issue_review_path_lost:`
    // prefix), so concurrent finalizers of the same run queue one wake.
    idempotencyKey: `${buildIssueReviewPathLostIdempotencyKey({ issueId: input.issueId, consumedPathRef })}:transient:${attempt}`,
    payload,
    contextSnapshot: withRecoveryContext({
      ...payload,
      wakeReason: ISSUE_REVIEW_PATH_LOST_WAKE_REASON,
      source: readNonEmptyString(context.source) ?? "heartbeat.review_path_disposition",
    }, "normal_model"),
  };
}

export type IssueReviewPathRecoveryDecision =
  | {
      kind: "enqueue";
      idempotencyKey: string;
      payload: Record<string, unknown>;
      contextSnapshot: Record<string, unknown>;
    }
  | { kind: "exhausted" }
  | { kind: "skip"; reason: string };

export function decideIssueReviewPathRecovery(input: {
  issueId: string;
  sourceRunId: string | null;
  assigneeAgentId: string | null;
  contextSnapshot: Record<string, unknown> | null | undefined;
  reviewAttention: IssueReviewAttention;
  existingWake: boolean;
}): IssueReviewPathRecoveryDecision {
  if (!input.assigneeAgentId) return { kind: "skip", reason: "review issue has no agent assignee" };
  if (input.reviewAttention.state !== "stalled") {
    return { kind: "skip", reason: "review issue still has a maintained path" };
  }
  // A stalled review that still lists its execution-stage participant is an
  // agent participant with no run or wake. The execution review sweep owns
  // re-dispatching that participant for its stage (APP-7475); a path-lost
  // wake would ask the reviewer to invent another path instead.
  if (input.reviewAttention.paths.some((path) => path.kind === "execution_participant")) {
    return { kind: "skip", reason: "execution review sweep re-dispatches the idle stage participant" };
  }

  const context = input.contextSnapshot ?? {};
  if (isIssueReviewPathRecoveryRun(context)) {
    return { kind: "exhausted" };
  }

  const consumedPathRef = reviewPathConsumedRefFromRun({
    runId: input.sourceRunId ?? input.issueId,
    issueId: input.issueId,
    contextSnapshot: context,
  });
  const idempotencyKey = buildIssueReviewPathLostIdempotencyKey({
    issueId: input.issueId,
    consumedPathRef,
  });
  if (input.existingWake) return { kind: "skip", reason: "review-path recovery wake already exists" };

  const source = readNonEmptyString(context.source) ?? "heartbeat.review_path_disposition";
  const chatCommentIds = boundExternalChatProvider(source) ? extractWakeCommentIds(context) : [];

  const payload = withRecoveryContext({
    issueId: input.issueId,
    taskId: input.issueId,
    sourceIssueId: input.issueId,
    ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
    reviewPathLost: true,
    reviewPathConsumedRef: consumedPathRef,
    reviewPathRecoveryAttempt: 1,
    maxReviewPathRecoveryAttempts: 1,
    instruction: REVIEW_PATH_RECOVERY_INSTRUCTION,
  }, "normal_model");

  return {
    kind: "enqueue",
    idempotencyKey,
    payload,
    contextSnapshot: withRecoveryContext({
      ...payload,
      wakeReason: ISSUE_REVIEW_PATH_LOST_WAKE_REASON,
      source,
      // Keep the admitted message references, not the source run's authority.
      // Dispatch must prove the new run owns this task and recheck current
      // endpoint, conversation, and principal access for the entire batch.
      ...(chatCommentIds.length > 0 ? {
        wakeCommentIds: chatCommentIds,
        wakeCommentId: chatCommentIds.at(-1),
        commentId: chatCommentIds.at(-1),
      } : {}),
    }, "normal_model"),
  };
}
