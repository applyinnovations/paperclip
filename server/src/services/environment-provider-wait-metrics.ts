/**
 * Process-level counts of environment provider refusals before any agent work
 * started (`environment_provider_unavailable`), for the opt-in `/metrics`
 * listener (process-metrics.ts).
 *
 * `outcome` is `requeued` when the run waits in the `environment_provider_wait`
 * or `database_unavailable_wait` lane and `exhausted` when no wait is left.
 * `reason` is the closed errno or `http_<status>` from the provider's structured
 * refusal, or `database_unavailable` for transient Postgres setup waits. No
 * label carries company, agent or run data, so the series stay bounded.
 *
 * Alert on `increase(paperclip_environment_provider_unavailable_total{outcome="exhausted"}[15m]) > 0`
 * (an outage outlasted the lane) or on a sustained `requeued` rate (an outage
 * is still going on).
 */
import { logger } from "../middleware/logger.js";

export type EnvironmentProviderWaitOutcome = "requeued" | "exhausted";

const counts = new Map<string, { outcome: EnvironmentProviderWaitOutcome; reason: string; count: number }>();

export function environmentProviderWaitReason(input: { httpStatus: number | null; errorCode: string | null }): string {
  if (input.httpStatus !== null) return `http_${input.httpStatus}`;
  return input.errorCode && /^[A-Z0-9_]{1,40}$/.test(input.errorCode) ? input.errorCode : "unknown";
}

export function recordEnvironmentProviderWait(outcome: EnvironmentProviderWaitOutcome, reason: string): void {
  const key = `${outcome}\u0000${reason}`;
  const entry = counts.get(key);
  if (entry) entry.count += 1;
  else counts.set(key, { outcome, reason, count: 1 });
}

function readProviderRefusal(resultJson: unknown): { httpStatus: number | null; errorCode: string | null } {
  const result = resultJson && typeof resultJson === "object" && !Array.isArray(resultJson)
    ? resultJson as Record<string, unknown> : null;
  const failure = result?.providerFailure && typeof result.providerFailure === "object" && !Array.isArray(result.providerFailure)
    ? result.providerFailure as Record<string, unknown> : null;
  const httpStatus = typeof failure?.httpStatus === "number" && Number.isInteger(failure.httpStatus)
    && failure.httpStatus >= 100 && failure.httpStatus <= 599
    ? failure.httpStatus : null;
  const errorCode = typeof failure?.providerCode === "string" ? failure.providerCode : null;
  return { httpStatus, errorCode };
}

/**
 * Counts one `environment_provider_wait` lane decision on `/metrics` and emits
 * a structured warning log line. Never throws.
 */
export function recordEnvironmentProviderWaitDecision(
  outcome: EnvironmentProviderWaitOutcome,
  run: { id: string; resultJson?: Record<string, unknown> | null },
  details?: { retryRunId?: string; attempt?: number; maxAttempts?: number; delayMs?: number },
): string {
  const reason = environmentProviderWaitReason(readProviderRefusal(run.resultJson));
  try {
    recordEnvironmentProviderWait(outcome, reason);
    logger.warn(
      {
        event: "environment_provider_wait",
        outcome,
        reason,
        runId: run.id,
        ...(details?.retryRunId ? { retryRunId: details.retryRunId } : {}),
        ...(details?.attempt !== undefined ? { attempt: details.attempt } : {}),
        ...(details?.maxAttempts !== undefined ? { maxAttempts: details.maxAttempts } : {}),
        ...(details?.delayMs !== undefined ? { delayMs: details.delayMs } : {}),
      },
      outcome === "exhausted"
        ? "environment_provider_wait exhausted; no further automatic retry will be queued"
        : "environment_provider_wait requeued run after environment provider refusal",
    );
  } catch {
    // Diagnostics must never change retry scheduling.
  }
  return reason;
}

export function environmentProviderWaitCounts(): ReadonlyArray<{ outcome: EnvironmentProviderWaitOutcome; reason: string; count: number }> {
  return [...counts.values()].map((entry) => ({ ...entry }));
}

/** Tests only. */
export function resetEnvironmentProviderWaitCounts(): void {
  counts.clear();
}
