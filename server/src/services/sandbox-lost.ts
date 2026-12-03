/**
 * A run whose sandbox was lost: the pod it ran in was deleted, evicted,
 * preempted or replaced while the run used it. The sandbox provider reports it
 * with `SANDBOX_LOST_MARKER` in the failing command's stderr (or the thrown
 * error) and `metadata.sandboxLost` on the command result.
 *
 * This is not a failing command. A replacement pod that is still Pending is
 * waiting for capacity, so the run gets its own retry lane with many attempts
 * and long delays (modelled on `RUNNER_REVISION_MISMATCH_RETRY`) instead of
 * the two short transient retries.
 */

export const SANDBOX_LOST_CODE = "sandbox_lost";

/** Stable token the sandbox provider writes when the sandbox is gone. */
export const SANDBOX_LOST_MARKER = "[paperclip:sandbox_lost]";

export const SANDBOX_LOST_WAIT_RETRY_REASON = "sandbox_lost_wait";

export const SANDBOX_LOST_RETRY = {
  retryReason: SANDBOX_LOST_WAIT_RETRY_REASON, wakeReason: "sandbox_lost_retry", maxAttempts: 10, delayMs: 120_000,
} as const;

function carriesSandboxLost(value: unknown, depth: number): boolean {
  if (depth > 4 || value == null) return false;
  if (typeof value === "string") return value.includes(SANDBOX_LOST_MARKER);
  if (typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const sandboxLost = record.sandboxLost;
  if (sandboxLost != null && typeof sandboxLost === "object") return true;
  if (value instanceof Error && carriesSandboxLost(value.message, depth + 1)) return true;
  return ["metadata", "cause", "errorMessage", "message", "stderr"].some(key =>
    key in record && carriesSandboxLost(record[key], depth + 1));
}

/**
 * Whether any of the given failure texts, errors (with their causes) or
 * result objects carry the sandbox provider's loss signal.
 */
export function isSandboxLostFailure(...values: unknown[]): boolean {
  return values.some(value => carriesSandboxLost(value, 0));
}

/**
 * `SANDBOX_LOST_CODE` when any source carries the loss signal, otherwise
 * null. Settlement puts this first in its error-code chain: the marker names
 * the cause even when the adapter reported a generic or downstream code.
 */
export function sandboxLostErrorCode(...values: unknown[]): typeof SANDBOX_LOST_CODE | null {
  return isSandboxLostFailure(...values) ? SANDBOX_LOST_CODE : null;
}

/** Whether a settled run was recorded as a lost sandbox. */
export function isSandboxLostRun(run: { errorCode?: string | null }): boolean {
  return run.errorCode === SANDBOX_LOST_CODE;
}
