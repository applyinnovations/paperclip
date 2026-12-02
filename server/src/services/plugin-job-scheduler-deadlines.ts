// Fork seam for plugin-job-scheduler.ts (.xlab/patches/plugin-job-scheduler-deadlines.md):
// client-side deadlines for scheduler waits, and the started scheduler's
// diagnostics for `/metrics`.
import type { SchedulerDiagnostics } from "./plugin-job-scheduler.js";

/** A wait that ran past its deadline. The awaited work may still be running. */
export class PluginJobSchedulerDeadlineError extends Error {
  constructor(what: string, ms: number) {
    super(`${what} did not settle within ${ms}ms`);
    this.name = "PluginJobSchedulerDeadlineError";
  }
}

/**
 * Waits for `promise` for at most `ms`. The promise is not cancelled; a late
 * rejection is observed so it never becomes an unhandled rejection.
 */
export function withDeadline<T>(promise: Promise<T>, ms: number, what: string, onTimeout?: () => void): Promise<T> {
  void promise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new PluginJobSchedulerDeadlineError(what, ms));
    }, ms);
    timer.unref?.();
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

let activeScheduler: { diagnostics(): SchedulerDiagnostics } | null = null;

/** Records (or, with `null`, clears) the started scheduler in this process. */
export function setActivePluginJobScheduler(scheduler: { diagnostics(): SchedulerDiagnostics } | null,
  expected?: { diagnostics(): SchedulerDiagnostics }) {
  if (scheduler === null && expected !== undefined && activeScheduler !== expected) return;
  activeScheduler = scheduler;
}

/** Diagnostics of the started scheduler in this process, for `/metrics`. */
export function activePluginJobSchedulerDiagnostics(): SchedulerDiagnostics | null {
  return activeScheduler?.diagnostics() ?? null;
}
