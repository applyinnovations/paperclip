/** The host adds RPC overhead to the driver's pod startup budget. */
export const DEFAULT_POD_START_TIMEOUT_SEC = 300;

/** The host stops consuming an acquire reply at its RPC deadline. Leave time
 * for pod identity, the final patch, cleanup on error and the reply itself. */
const RELEASE_RESERVE_MS = 5_000;

export class AcquireDeadlineError extends Error {
  readonly code = "ETIMEDOUT";
  constructor() {
    super("Kubernetes sandbox acquisition exceeded the host's remaining startup budget");
  }
}

export function sandboxAcquireBudget(acquireDeadlineAt: string | undefined, shutdownMs: number) {
  const deadline = acquireDeadlineAt === undefined ? null : Date.parse(acquireDeadlineAt);
  if (deadline !== null && !Number.isFinite(deadline)) throw new Error("Invalid sandbox acquire deadline");

  // Set the controller deadline in the create itself. Even an accepted create
  // whose reply never arrives is reaped without a worker, list permission or
  // a persisted lease. Never extend a shorter caller-specified lifetime.
  const initialShutdownMs = deadline === null
    ? shutdownMs
    : Math.min(shutdownMs, Math.ceil(deadline / 1000) * 1000);

  function remainingMs(): number {
    if (deadline === null) return Infinity;
    const now = Date.now();
    const remaining = deadline - now - RELEASE_RESERVE_MS;
    if (remaining <= 0 || now >= initialShutdownMs) throw new AcquireDeadlineError();
    return remaining;
  }
  return { initialShutdownMs, remainingMs };
}
