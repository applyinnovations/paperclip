/**
 * The sandbox-loss retry lane's scheduling policy, kept beside (not inside)
 * the bounded retry scheduler so that scheduler only gains one call per hook.
 */
import { executionRetryAttemptCount } from "../execution-recovery-attempt.js";
import { isSandboxLostRun, SANDBOX_LOST_RETRY } from "../sandbox-lost.js";

type LaneOptions = { retryReason?: string; wakeReason?: string; maxAttempts?: number; delayMs?: number };

/**
 * A lost sandbox waits for its replacement pod on its own lane unless the
 * caller already chose a lane. Every caller of the bounded retry scheduler
 * therefore gets the long wait, not the two short transient retries.
 */
export function withSandboxLostRetry<T extends LaneOptions>(
  run: { errorCode?: string | null },
  opts: T | undefined,
): T | undefined {
  return !opts?.retryReason && isSandboxLostRun(run) ? { ...SANDBOX_LOST_RETRY, ...opts } as T : opts;
}

/**
 * For a lost sandbox, whether its own lane is exhausted; spent transient
 * failures do not shorten the wait. Null for any other run, so the caller's
 * own budget check applies.
 */
export function sandboxLostRetryBudgetSpent(
  run: Parameters<typeof executionRetryAttemptCount>[0] & { errorCode?: string | null },
): boolean | null {
  return isSandboxLostRun(run)
    ? executionRetryAttemptCount(run, SANDBOX_LOST_RETRY.retryReason) >= SANDBOX_LOST_RETRY.maxAttempts
    : null;
}
