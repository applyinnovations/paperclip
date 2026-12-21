import { continuesAutomatically, isSetupFailureBeforeProviderWork } from "../continuation-cause.js";
import { STALE_BLOCK_MS } from "./assigned-work-invariant.js";
import { STRANDED_RUNTIME_RECOVERY_WAKE_POLICY_TYPE } from "./stranded-runtime-routing.js";

export const STRANDED_CONTINUATION_MAX_AGE_MS = 24 * 60 * 60_000;
/**
 * A task blocked by a setup failure before any provider work never started,
 * so continuing it days later repeats nothing: it stays eligible for as long
 * as the sweep continues blocks at all (STALE_BLOCK_MS), so tasks blocked
 * before a release that fixed the cause continue after its deploy.
 */
export const STRANDED_PRE_PROVIDER_SETUP_MAX_AGE_MS = STALE_BLOCK_MS;
export const STRANDED_KIND = "stranded_assigned_issue";

/**
 * How long after a failed run the automatic continuation still owns it. The
 * stranded hold and the stranded-assigned sweep read the same bound, so the
 * sweep never escalates a failure the continuation still owns.
 */
export function strandedContinuationMaxAgeMs(run: { errorCode: string | null; resultJson?: unknown }): number {
  return isSetupFailureBeforeProviderWork({ errorCode: run.errorCode, resultJson: run.resultJson })
    ? STRANDED_PRE_PROVIDER_SETUP_MAX_AGE_MS : STRANDED_CONTINUATION_MAX_AGE_MS;
}

export type StrandedHoldRun = {
  agentId: string;
  status: string;
  errorCode: string | null;
  error: string | null;
  finishedAt: Date | null;
  executionRecovery: { kind?: unknown; providerWorkStarted?: unknown } | null;
  providerFailure?: unknown;
  configurationIncomplete?: unknown;
  workspaceProviderFailure?: unknown;
  connectionFailure?: unknown;
  retryOfRunId?: string | null;
  scheduledRetryReason?: string | null;
  contextSnapshot?: Record<string, unknown> | null;
  runnerProfileJson?: unknown;
};

function strandedHoldResultJson(
  run: Pick<
    StrandedHoldRun,
    "executionRecovery" | "providerFailure" | "configurationIncomplete" | "workspaceProviderFailure" | "connectionFailure"
  >,
) {
  return {
    executionRecovery: run.executionRecovery,
    ...(run.providerFailure !== undefined ? { providerFailure: run.providerFailure } : {}),
    ...(run.configurationIncomplete !== undefined ? { configurationIncomplete: run.configurationIncomplete } : {}),
    ...(run.workspaceProviderFailure !== undefined ? { workspaceProviderFailure: run.workspaceProviderFailure } : {}),
    ...(run.connectionFailure !== undefined ? { connectionFailure: run.connectionFailure } : {}),
  };
}

export function isStrandedHoldAutoContinuableOwner(
  hold: { ownerType: string; wakePolicy?: unknown },
): boolean {
  if (hold.ownerType === "board") return true;
  if (hold.ownerType !== "agent") return false;
  const wakePolicyType =
    hold.wakePolicy && typeof hold.wakePolicy === "object" && !Array.isArray(hold.wakePolicy)
      ? (hold.wakePolicy as Record<string, unknown>).type
      : null;
  return wakePolicyType === STRANDED_RUNTIME_RECOVERY_WAKE_POLICY_TYPE;
}

export function strandedHoldContinuesAutomatically(
  hold: { kind: string; ownerType: string; wakePolicy?: unknown },
  run: StrandedHoldRun | null,
  assigneeAgentId: string | null,
  now: Date,
): boolean {
  if (hold.kind !== STRANDED_KIND || !isStrandedHoldAutoContinuableOwner(hold)) return false;
  if (!run || !assigneeAgentId || run.agentId !== assigneeAgentId || !run.finishedAt) return false;
  const maxAge = strandedContinuationMaxAgeMs({ errorCode: run.errorCode, resultJson: strandedHoldResultJson(run) });
  if (now.getTime() - run.finishedAt.getTime() > maxAge) return false;
  return strandedRunCauseIsTemporary(run);
}

export function strandedRunCauseIsTemporary(
  run: Pick<
    StrandedHoldRun,
    | "status"
    | "errorCode"
    | "error"
    | "executionRecovery"
    | "providerFailure"
    | "configurationIncomplete"
    | "workspaceProviderFailure"
    | "connectionFailure"
    | "retryOfRunId"
    | "scheduledRetryReason"
    | "contextSnapshot"
    | "runnerProfileJson"
  >,
): boolean {
  return continuesAutomatically({ status: run.status, errorCode: run.errorCode, error: run.error,
    retryOfRunId: run.retryOfRunId ?? null, scheduledRetryReason: run.scheduledRetryReason ?? null,
    contextSnapshot: run.contextSnapshot ?? null, runnerProfileJson: run.runnerProfileJson,
    resultJson: strandedHoldResultJson(run) });
}
