import { isEnvironmentCapacityWaitReason } from "@paperclipai/plugin-sdk";

/**
 * Process-level counts of environment provider refusals and capacity waits
 * before any agent work started (`environment_provider_unavailable`), for the
 * opt-in `/metrics` listener (process-metrics.ts).
 *
 * `outcome` is `requeued` when the run waits in the `environment_provider_wait`
 * lane and `exhausted` when no wait is left. `reason` is the closed capacity
 * wait reason, closed errno, or `http_<status>` from the provider's structured
 * evidence. No label carries company, agent or run data, so the series stay
 * bounded.
 *
 * Alert on `increase(paperclip_environment_provider_unavailable_total{outcome="exhausted"}[15m]) > 0`
 * (an outage outlasted the lane) or on a sustained `requeued` rate (an outage
 * or capacity queue is still going on).
 */
export type EnvironmentProviderWaitOutcome = "requeued" | "exhausted";

const counts = new Map<string, { outcome: EnvironmentProviderWaitOutcome; reason: string; count: number }>();

export function environmentProviderWaitReason(input: {
  httpStatus: number | null;
  errorCode: string | null;
  waitReason?: string | null;
  cause?: string | null;
}): string {
  if (isEnvironmentCapacityWaitReason(input.waitReason)) return input.waitReason;
  if (input.cause === "capacity_wait") return "capacity_wait";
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
