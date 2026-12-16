// Fork seam (APP-859): stop a sandbox agent before the provider shuts the
// sandbox pod down, keeping time for post-run restore, and tell the agent when.
//
// The Kubernetes Sandbox pod is shut down at lease acquire + 3,600 s while the
// sandbox adapter timeout defaults to 14,400 s, so the agent used to die with
// the pod and post-run restore (instruction save, git export, copy-back) failed
// against a dead pod. execution-target.ts calls in here from three places only:
// timeout resolution and the two sandbox launch paths.
import type {
  AdapterExecutionTarget,
  AdapterExecutionTargetTimeoutResolution,
} from "./execution-target.js";

// Time kept between the adapter stopping the agent and the provider stopping
// the sandbox pod, for post-run restore against a live pod.
export const SANDBOX_POD_SHUTDOWN_HEADROOM_MS = 5 * 60_000;

// Below this the run is not launched at all: a budget that rounds to zero
// seconds would read as "no timeout" to the timeout APIs.
const MIN_LAUNCH_BUDGET_MS = 1_000;

export const SANDBOX_RUN_BUDGET_EXHAUSTED_CODE = "sandbox_run_budget_exhausted";

/**
 * Thrown instead of launching (or resolving a timeout for) an agent when the
 * sandbox pod shuts down within {@link SANDBOX_POD_SHUTDOWN_HEADROOM_MS}: any
 * run started now would either die with the pod or eat the restore reserve.
 */
export class SandboxRunBudgetExhaustedError extends Error {
  readonly code = SANDBOX_RUN_BUDGET_EXHAUSTED_CODE;
  constructor(
    readonly podShutdownAt: string,
    readonly remainingMs: number,
  ) {
    super(
      `Not starting the agent: the sandbox pod shuts down at ${podShutdownAt}, ` +
        `${Math.max(0, Math.round((remainingMs + SANDBOX_POD_SHUTDOWN_HEADROOM_MS) / 1000))}s from now, ` +
        `which leaves no run time after the ${SANDBOX_POD_SHUTDOWN_HEADROOM_MS / 60_000} min post-run restore reserve ` +
        `(${SANDBOX_RUN_BUDGET_EXHAUSTED_CODE}). Retry on a fresh sandbox lease.`,
    );
    this.name = "SandboxRunBudgetExhaustedError";
  }
}

function podShutdownAtOf(target: AdapterExecutionTarget | null | undefined): string | null {
  if (!target || target.kind !== "remote" || target.transport !== "sandbox") return null;
  const value = target.podShutdownAt;
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

/**
 * Milliseconds the agent may still run before the adapter must stop it to keep
 * {@link SANDBOX_POD_SHUTDOWN_HEADROOM_MS} before the sandbox pod's shutdown.
 * Zero or negative when that reserve is already reached; never raised to a
 * floor. Null when the target reports no pod shutdown time.
 */
export function remainingSandboxRunBudgetMs(
  target: AdapterExecutionTarget | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  const shutdownAt = podShutdownAtOf(target);
  if (shutdownAt === null) return null;
  return Date.parse(shutdownAt) - SANDBOX_POD_SHUTDOWN_HEADROOM_MS - nowMs;
}

/**
 * The run budget left (ms, at least one second), or null when there is no known
 * pod deadline. Throws {@link SandboxRunBudgetExhaustedError} when the restore
 * reserve leaves less than that, so callers never launch on it.
 */
export function requireSandboxRunBudgetMs(
  target: AdapterExecutionTarget | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  const remainingMs = remainingSandboxRunBudgetMs(target, nowMs);
  if (remainingMs === null) return null;
  if (remainingMs < MIN_LAUNCH_BUDGET_MS) {
    throw new SandboxRunBudgetExhaustedError(podShutdownAtOf(target)!, remainingMs);
  }
  return remainingMs;
}

/**
 * The time the adapter will stop the agent because of the sandbox pod's
 * shutdown (RFC 3339), for the agent's own planning. Null when unknown.
 */
export function sandboxRunDeadlineAt(
  target: AdapterExecutionTarget | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  const remainingMs = remainingSandboxRunBudgetMs(target, nowMs);
  return remainingMs === null ? null : new Date(nowMs + remainingMs).toISOString();
}

/** `PAPERCLIP_RUN_DEADLINE_AT` for the agent's env; empty when unknown. */
export function sandboxRunDeadlineEnv(
  target: AdapterExecutionTarget | null | undefined,
  nowMs: number = Date.now(),
): Record<string, string> {
  const deadlineAt = sandboxRunDeadlineAt(target, nowMs);
  return deadlineAt ? { PAPERCLIP_RUN_DEADLINE_AT: deadlineAt } : {};
}

/**
 * One prompt line that tells the agent when this run will be stopped, so it
 * commits and pushes in time. Empty when there is no known deadline.
 */
export function formatSandboxRunDeadlineNote(deadlineAt: string | null | undefined): string {
  if (!deadlineAt) return "";
  const deadlineMs = Date.parse(deadlineAt);
  if (!Number.isFinite(deadlineMs)) return "";
  const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
  return (
    `Run deadline: this run is stopped at ${hhmm(deadlineMs)} UTC (\`PAPERCLIP_RUN_DEADLINE_AT\`). ` +
    `Anything not committed and pushed by then is lost. Push your work by ${hhmm(deadlineMs - 10 * 60_000)} UTC, ` +
    `and check \`date -u\` before starting anything long.`
  );
}

/**
 * Cut a resolved adapter timeout to the pod deadline. Unchanged when there is
 * no known deadline or it already ends in time. Throws when the budget is gone.
 */
export function clampTimeoutResolutionToSandboxPodShutdown(
  resolved: AdapterExecutionTargetTimeoutResolution,
  target: AdapterExecutionTarget | null | undefined,
): AdapterExecutionTargetTimeoutResolution {
  const remainingMs = requireSandboxRunBudgetMs(target);
  if (remainingMs === null) return resolved;
  const remainingSec = Math.floor(remainingMs / 1000); // >= 1
  if (resolved.timeoutSec > 0 && resolved.timeoutSec <= remainingSec) return resolved;
  return { timeoutSec: remainingSec, source: "sandbox_pod_shutdown" };
}

/**
 * Cut a launch's command timeout (ms; 0 or undefined = none) to the pod
 * deadline, measured at launch. Unchanged, including 0/undefined, when there is
 * no known deadline. Throws, before anything launches, when the budget is gone.
 */
export function clampLaunchTimeoutMsToSandboxPodShutdown(
  timeoutMs: number | undefined,
  target: AdapterExecutionTarget | null | undefined,
): number | undefined {
  const remainingMs = requireSandboxRunBudgetMs(target);
  if (remainingMs === null) return timeoutMs;
  return typeof timeoutMs === "number" && timeoutMs > 0 ? Math.min(timeoutMs, remainingMs) : remainingMs;
}

/**
 * The earliest time the provider is known to stop this lease's sandbox: the
 * attested lease expiry, or the provider's own shutdown time in the lease
 * metadata (the Kubernetes provider reports `shutdownAt`). Null when neither
 * is known. Set on the sandbox target as `podShutdownAt` by the server.
 *
 * A lease whose metadata says `renewShutdownTime: true` has its shutdown time
 * pushed out while it is in use (APP-180), so its recorded `shutdownAt` is only
 * the acquire-time deadline and is ignored; an attested expiry still applies.
 */
export function resolveSandboxPodShutdownAt(
  leaseExpiresAt: Date | string | null | undefined,
  leaseMetadata: Record<string, unknown> | null | undefined,
): string | null {
  const renewed = leaseMetadata?.renewShutdownTime === true;
  const candidates = [
    leaseExpiresAt instanceof Date ? leaseExpiresAt.getTime() : typeof leaseExpiresAt === "string" ? Date.parse(leaseExpiresAt) : Number.NaN,
    !renewed && typeof leaseMetadata?.shutdownAt === "string" ? Date.parse(leaseMetadata.shutdownAt) : Number.NaN,
  ].filter((value) => Number.isFinite(value));
  return candidates.length > 0 ? new Date(Math.min(...candidates)).toISOString() : null;
}
