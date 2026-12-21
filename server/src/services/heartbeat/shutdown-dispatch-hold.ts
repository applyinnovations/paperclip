import { isProcessRunAdmissionClosed } from "./run-admission.js";

export const SHUTDOWN_DISPATCH_HOLD_MESSAGE =
  "[paperclip] Server is shutting down; the agent was not started. The run will be retried by the next server.\n";

const HELD_RUN_RECHECK_MS = 1_000;

/**
 * Keep a prepared legacy run from starting its provider once this process has
 * begun shutting down.
 *
 * Shutdown closes run admission and the HTTP listener first, but a run that was
 * admitted earlier can still be preparing (for example waiting for its sandbox).
 * If its provider started now, the provider's MCP clients would connect to a
 * server that no longer accepts connections, and the agent would run with no
 * Paperclip, Kubernetes or Grafana tools.
 *
 * A held run is never dispatched. Like a run that shutdown interrupted during
 * preparation, the graceful shutdown drain marks it interrupted and enqueues
 * its retry, or the next server recovers it after this process exits. The
 * returned promise resolves at once when shutdown has not begun. Otherwise it
 * rejects when the run's execution signal is aborted, or once the run is no
 * longer running (the drain settled it), so shutdown does not wait on it.
 */
export async function holdDispatchDuringShutdown(input: {
  signal: AbortSignal;
  onHeld: () => Promise<void>;
  isRunStillRunning: () => Promise<boolean>;
  isShuttingDown?: () => boolean;
  recheckMs?: number;
}): Promise<void> {
  const isShuttingDown = input.isShuttingDown ?? isProcessRunAdmissionClosed;
  if (!isShuttingDown()) return;
  await input.onHeld();
  await new Promise<never>((_resolve, reject) => {
    let timer: NodeJS.Timeout | null = null;
    const finish = (error: unknown) => {
      if (timer) clearTimeout(timer);
      input.signal.removeEventListener("abort", onAbort);
      reject(error);
    };
    const onAbort = () => finish(input.signal.reason ?? new Error("Run stopped while held for server shutdown"));
    const recheck = () => {
      timer = setTimeout(() => {
        input.isRunStillRunning().then(
          running => running ? recheck() : finish(new Error("Run was settled by server shutdown before its provider started")),
          () => recheck(),
        );
      }, input.recheckMs ?? HELD_RUN_RECHECK_MS);
      timer.unref?.();
    };
    if (input.signal.aborted) return onAbort();
    input.signal.addEventListener("abort", onAbort, { once: true });
    recheck();
  });
}
