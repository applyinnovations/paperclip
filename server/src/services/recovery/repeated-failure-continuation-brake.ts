import { and, desc, eq, or, sql } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import { readRunFailureCause, withoutSqlStatementText } from "@paperclipai/shared";
import { GENERIC_RUN_FAILURE_CODES } from "../heartbeat/run-failure-cause.js";
import { PERSON_WAKE_REASONS } from "../heartbeat/queued-run-dispatch-order.js";
import { readWorkspaceProviderFailure } from "../workspace-provider-failure.js";

/**
 * Per-task repeated-equivalent-failure brake for automatic fresh continuations.
 *
 * Prevents indefinite `in_progress -> blocked -> todo` recovery loops when the
 * same underlying failure cause persists across consecutive attempts without
 * forward progress (for example, repeated `adapter_failed` +
 * `workspace_git_scan_failed` when workspace manifest storage is exhausted).
 *
 * Isolated transient interruptions (1–2 attempts), distinct failure causes,
 * explicit graceful server shutdown drains (`server_shutdown_interrupted`),
 * runs that made forward progress, and explicit human Retry / user wakes
 * continue normally.
 */
export const REPEATED_FAILURE_BRAKE_SCHEMA = "paperclip.repeated-failure-continuation-brake.v1" as const;

/**
 * Halt automatic fresh continuation once this many consecutive unfinished runs
 * on the task fail with the exact same failure signature without forward
 * progress or an intervening human Retry / user wake.
 *
 * With threshold = 3:
 * - Failure #1 -> auto-continues (attempt #2)
 * - Failure #2 -> auto-continues (attempt #3)
 * - Failure #3 -> halts cleanly into a single blocked hold (no further auto-retries)
 */
export const REPEATED_EQUIVALENT_FAILURE_THRESHOLD = 3;

const REPEATED_FAILURE_SCAN_LIMIT = 20;
const UNFINISHED_STATUSES = new Set(["failed", "timed_out", "interrupted", "cancelled"]);
const USER_WAKE_RESET_REASONS = new Set(["issue_commented", "issue_reopened_via_comment"]);

/**
 * Failure codes that represent an explicit graceful server drain external to
 * the task. These stay governed by the hourly restart continuation cap rather
 * than the per-task repeated-failure streak brake.
 */
export const REPEATED_FAILURE_EXEMPT_CODES: ReadonlySet<string> = new Set([
  "server_shutdown_interrupted",
]);

export type RepeatedFailureSignature = {
  signature: string;
  failureCode: string;
  failureCause: string | null;
  failureLabel: string;
};

export type RepeatedFailureHalt = {
  kind: "repeated_failure_halted";
  reason: "repeated_equivalent_failure";
  signature: string;
  failureCode: string;
  failureCause: string | null;
  failureLabel: string;
  streakCount: number;
  threshold: number;
  runIds: string[];
};

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/gi;
const HEX_TOKEN_RE = /\b[0-9a-f]{8,}\b/gi;
const NUMBER_RE = /\d+/g;

function normalizeGenericErrorText(error: string | null | undefined): string | null {
  if (typeof error !== "string") return null;
  const cleaned = withoutSqlStatementText(error)
    .replace(UUID_RE, "<id>")
    .replace(ISO_TS_RE, "<ts>")
    .replace(HEX_TOKEN_RE, "<hex>")
    .replace(NUMBER_RE, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 120);
  return cleaned.length > 0 ? cleaned : null;
}

function structuredSecondaryCause(resultJson: unknown): string | null {
  const cause = readRunFailureCause(resultJson);
  if (cause) return cause;
  const workspaceFailure = readWorkspaceProviderFailure(resultJson);
  if (workspaceFailure?.reason) return `workspace_provider:${workspaceFailure.reason}`;
  const restoreFailure = object(resultJson).workspaceRestoreFailure;
  if (typeof restoreFailure === "string" && restoreFailure.trim().length > 0) {
    return `workspace_restore:${restoreFailure.trim()}`;
  }
  return null;
}

/**
 * Computes a deterministic failure signature for a failed/interrupted run.
 *
 * For generic codes (`adapter_failed`, `setup_failed`), combines `errorCode`
 * with `resultJson.failureCause` (or another structured failure reason, or a
 * normalized error message when no structured cause is recorded) so distinct
 * underlying faults remain distinct while repeated identical faults match.
 */
export function computeFailureSignature(run: {
  errorCode: string | null | undefined;
  error?: string | null | undefined;
  resultJson?: unknown;
}): RepeatedFailureSignature | null {
  const failureCode = typeof run.errorCode === "string" && run.errorCode.trim().length > 0
    ? run.errorCode.trim()
    : null;
  if (!failureCode) return null;

  const failureCause = structuredSecondaryCause(run.resultJson);
  if (failureCause) {
    return {
      signature: `${failureCode}:${failureCause}`,
      failureCode,
      failureCause,
      failureLabel: `${failureCode} (${failureCause})`,
    };
  }

  if (GENERIC_RUN_FAILURE_CODES.has(failureCode)) {
    const normalizedError = normalizeGenericErrorText(run.error);
    if (normalizedError) {
      return {
        signature: `${failureCode}:err:${normalizedError}`,
        failureCode,
        failureCause: null,
        failureLabel: failureCode,
      };
    }
  }

  return {
    signature: failureCode,
    failureCode,
    failureCause: null,
    failureLabel: failureCode,
  };
}

type StreakCandidate = {
  id: string;
  status: string;
  errorCode: string | null;
  error: string | null;
  resultJson: Record<string, unknown> | null;
  startedAt: Date | null;
  lastUsefulActionAt: Date | null;
  invocationSource: string;
  triggerDetail: string | null;
  contextSnapshot: Record<string, unknown> | null;
  hasUserWakeup: boolean;
  wasPersonRetryContinuation: boolean;
};

function isDispatchRefusalMarker(candidate: Pick<StreakCandidate, "status" | "startedAt" | "errorCode">): boolean {
  return candidate.status === "cancelled"
    && candidate.startedAt === null
    && candidate.errorCode === "execution_reconciliation_required";
}

function isStreakResetBoundary(candidate: StreakCandidate): boolean {
  if (candidate.lastUsefulActionAt !== null) return true;
  if (candidate.hasUserWakeup || candidate.wasPersonRetryContinuation) return true;
  const context = object(candidate.contextSnapshot);
  const wakeReason = typeof context.wakeReason === "string" ? context.wakeReason : null;
  return Boolean(
    context.explicitUserContinuation
    || context.taskRetryRequestId
    || (wakeReason !== null && (PERSON_WAKE_REASONS.has(wakeReason) || USER_WAKE_RESET_REASONS.has(wakeReason)))
    || (candidate.invocationSource === "on_demand" && candidate.triggerDetail === "manual"),
  );
}

/**
 * Evaluates consecutive unfinished runs on `issueId` up to `run` (newest-first)
 * and returns a `RepeatedFailureHalt` if the task has hit the repeated
 * equivalent-failure threshold without forward progress or a human Retry /
 * user wake reset.
 */
export async function detectRepeatedEquivalentFailure(
  tx: Db,
  input: {
    companyId: string;
    issueId: string;
    run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "createdAt" | "errorCode" | "error" | "resultJson" | "lastUsefulActionAt">;
    threshold?: number;
  },
): Promise<RepeatedFailureHalt | null> {
  const threshold = input.threshold ?? REPEATED_EQUIVALENT_FAILURE_THRESHOLD;
  if (threshold <= 1) return null;

  const target = computeFailureSignature(input.run);
  if (!target || REPEATED_FAILURE_EXEMPT_CODES.has(target.failureCode)) return null;

  // If the current run itself recorded concrete forward progress, it starts a
  // fresh streak of 1 and cannot trip a threshold >= 2.
  if (input.run.lastUsefulActionAt !== null) return null;

  const recentRuns = await tx.select({
    id: heartbeatRuns.id,
    status: heartbeatRuns.status,
    errorCode: heartbeatRuns.errorCode,
    error: heartbeatRuns.error,
    resultJson: heartbeatRuns.resultJson,
    startedAt: heartbeatRuns.startedAt,
    lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt,
    invocationSource: heartbeatRuns.invocationSource,
    triggerDetail: heartbeatRuns.triggerDetail,
    contextSnapshot: heartbeatRuns.contextSnapshot,
    hasUserWakeup: sql<boolean>`exists (
      select 1 from ${agentWakeupRequests} w
      where w.company_id = ${heartbeatRuns.companyId}
        and w.requested_by_actor_type = 'user'
        and (w.id = ${heartbeatRuns.wakeupRequestId} or w.run_id = ${heartbeatRuns.id})
    )`,
    wasPersonRetryContinuation: sql<boolean>`exists (
      select 1 from ${issueRecoveryActions} a
      where a.company_id = ${heartbeatRuns.companyId}
        and a.source_issue_id = ${input.issueId}
        and a.evidence#>>'{freshContinuationSettlement,requestedBy}' = 'person_retry'
        and a.evidence->>'continuationRunId' = ${heartbeatRuns.id}::text
    )`,
  })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      or(
        eq(heartbeatRuns.nativeIssueId, input.issueId),
        eq(heartbeatRuns.issueId, input.issueId),
        sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${input.issueId}`,
      ),
      sql`(${heartbeatRuns.createdAt}, ${heartbeatRuns.id}) <= (${input.run.createdAt.toISOString()}::timestamptz, ${input.run.id}::uuid)`,
    ))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
    .limit(REPEATED_FAILURE_SCAN_LIMIT);

  const matchingRunIds: string[] = [];
  for (const candidate of recentRuns) {
    if (candidate.status === "succeeded") break;
    if (isDispatchRefusalMarker(candidate)) continue;
    if (!UNFINISHED_STATUSES.has(candidate.status)) break;

    const sig = computeFailureSignature(candidate);
    if (!sig || sig.signature !== target.signature) break;

    matchingRunIds.push(candidate.id);
    if (matchingRunIds.length >= threshold) {
      return {
        kind: "repeated_failure_halted",
        reason: "repeated_equivalent_failure",
        signature: target.signature,
        failureCode: target.failureCode,
        failureCause: target.failureCause,
        failureLabel: target.failureLabel,
        streakCount: matchingRunIds.length,
        threshold,
        runIds: matchingRunIds,
      };
    }

    // Include a human-initiated or forward-progress run as the start of the
    // current streak, then stop walking past it.
    if (isStreakResetBoundary(candidate)) break;
  }

  return null;
}

export function repeatedFailureHaltNote(halt: RepeatedFailureHalt): string {
  return `Automatic continuation paused after ${halt.streakCount} consecutive identical failures (${halt.failureLabel}). `
    + "Saved work is preserved; press Retry once the underlying issue is resolved.";
}

export function repeatedFailureCheckMarker(
  halt: RepeatedFailureHalt,
  now: Date,
  checks = 1,
): Record<string, unknown> {
  return {
    kind: halt.kind,
    reason: halt.reason,
    signature: halt.signature,
    failureCode: halt.failureCode,
    failureCause: halt.failureCause,
    streakCount: halt.streakCount,
    threshold: halt.threshold,
    runIds: halt.runIds,
    checks,
    checkedAt: now.getTime(),
    nextCheckAt: null,
  };
}

export function repeatedFailureBrakeEvidence(
  halt: RepeatedFailureHalt,
  now: Date,
): Record<string, unknown> {
  return {
    schema: REPEATED_FAILURE_BRAKE_SCHEMA,
    reason: halt.reason,
    signature: halt.signature,
    failureCode: halt.failureCode,
    failureCause: halt.failureCause,
    streakCount: halt.streakCount,
    threshold: halt.threshold,
    runIds: halt.runIds,
    haltedAt: now.toISOString(),
  };
}

/**
 * Settles an active native interruption hold when the repeated-failure brake
 * halts automatic continuation, leaving the task in a single blocked state with
 * `nextCheckAt: null` so the disposition worker does not spin-recheck it.
 */
export async function settleHaltedNativeInterruptionHold(
  tx: Db,
  input: {
    action: typeof issueRecoveryActions.$inferSelect;
    run: Pick<typeof heartbeatRuns.$inferSelect, "id" | "agentId">;
    halt: RepeatedFailureHalt;
    checkKey: string;
    now: Date;
  },
): Promise<void> {
  const { action, run, halt, checkKey, now } = input;
  const note = repeatedFailureHaltNote(halt);
  const [task] = await tx.select().from(issues).where(and(
    eq(issues.companyId, action.companyId),
    eq(issues.id, action.sourceIssueId),
  )).for("update");
  let nativeFailureBlock = action.evidence.nativeFailureBlock;
  if (task && !["done", "cancelled"].includes(task.status) && task.assigneeAgentId === run.agentId) {
    const [projected] = await tx.update(issues).set({
      status: "blocked",
      executionRunId: null,
      checkoutRunId: null,
      updatedAt: now,
    }).where(eq(issues.id, task.id)).returning();
    if (task.status !== "blocked" && projected) {
      nativeFailureBlock = { runId: run.id, statusVersion: projected.statusVersion };
    }
  }
  await tx.update(issueRecoveryActions).set({
    status: "resolved",
    outcome: "blocked",
    resolvedAt: now,
    updatedAt: now,
    nextAction: note,
    resolutionNote: note,
    wakePolicy: null,
    monitorPolicy: null,
    evidence: {
      ...action.evidence,
      ...(nativeFailureBlock ? { nativeFailureBlock } : {}),
      [checkKey]: repeatedFailureCheckMarker(halt, now),
      repeatedFailureBrake: repeatedFailureBrakeEvidence(halt, now),
      automaticRecovery: {
        policy: "preserve_without_replay_v1",
        runId: run.id,
        replay: "blocked",
        actionOutcome: "unknown",
        recordedAt: now.toISOString(),
      },
    },
  }).where(eq(issueRecoveryActions.id, action.id));
}
