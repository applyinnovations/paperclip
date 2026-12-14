import { logger } from "../middleware/logger.js";

/**
 * Runs post-commit work without holding the HTTP response for it.
 *
 * Use it only for work whose effect is already durable or recoverable once the
 * request's own writes have committed: agent wakeups, run cancellation that
 * leaves a recovery marker, and similar fan-out. A failure is logged with
 * `context` and never reaches the caller.
 */
export function runAfterResponse(
  label: string,
  context: Record<string, unknown>,
  work: () => Promise<unknown>,
): void {
  void Promise.resolve()
    .then(work)
    .catch((err) => {
      logger.warn({ err, ...context }, `failed to run ${label} after the response`);
    });
}
