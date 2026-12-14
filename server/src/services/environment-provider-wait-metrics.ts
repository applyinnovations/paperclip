import { SANDBOX_NOT_READY_REASONS } from "@paperclipai/plugin-sdk";

/**
 * Process-level counts of environment provider refusals before any agent work
 * started (`environment_provider_unavailable`), for the opt-in `/metrics`
 * listener (process-metrics.ts).
 *
 * `outcome` is `requeued` when the run waits in the `environment_provider_wait`
 * lane and `exhausted` when no wait is left. `reason` is the closed errno,
 * `http_<status>`, or closed sandbox-not-ready reason from the provider's
 * structured refusal. No label carries company, agent or run data, so the
 * series stay bounded.
 *
 * Alert on `increase(paperclip_environment_provider_unavailable_total{outcome="exhausted"}[15m]) > 0`
 * (an outage outlasted the lane) or on a sustained `requeued` rate (an outage
 * is still going on).
 */
export type EnvironmentProviderWaitOutcome = "requeued" | "exhausted";

const SANDBOX_NOT_READY_REASON_SET: ReadonlySet<string> = new Set(SANDBOX_NOT_READY_REASONS);

const counts = new Map<string, { outcome: EnvironmentProviderWaitOutcome; reason: string; count: number }>();

export function environmentProviderWaitReason(input: {
  httpStatus: number | null;
  errorCode: string | null;
  notReadyReason?: string | null;
}): string {
  if (input.notReadyReason && SANDBOX_NOT_READY_REASON_SET.has(input.notReadyReason)) {
    return input.notReadyReason;
  }
  if (input.httpStatus !== null) return `http_${input.httpStatus}`;
  return input.errorCode && /^[A-Z0-9_]{1,40}$/.test(input.errorCode) ? input.errorCode : "unknown";
}

export function recordEnvironmentProviderWait(outcome: EnvironmentProviderWaitOutcome, reason: string): void {
  const key = `${outcome}\u0000${reason}`;
  const entry = counts.get(key);
  if (entry) entry.count += 1;
  else counts.set(key, { outcome, reason, count: 1 });
}

export function environmentProviderWaitCounts(): ReadonlyArray<{ outcome: EnvironmentProviderWaitOutcome; reason: string; count: number }> {
  return [...counts.values()].map((entry) => ({ ...entry }));
}

/** Tests only. */
export function resetEnvironmentProviderWaitCounts(): void {
  counts.clear();
}
