import { idleWorkSnapshot, subscribeIdleWorkSettled } from "../../services/task-admission.js";

const ACTIVE_RUN_STATUSES = new Set(["queued", "running"]);

/**
 * Resolves once no idle-tracked work is active in this process.
 *
 * Unlike `vi.waitFor(() => expect(idleWorkSnapshot().active).toBe(0))`, this
 * has no wall-clock budget of its own (vitest's default is 1 s of real time,
 * which a loaded CI shard can exceed while the work is still progressing). It
 * resolves on the settle notification from task-admission, and the test's
 * own timeout still catches work that never finishes.
 */
export function idleWorkSettled(): Promise<void> {
  if (idleWorkSnapshot().active === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = subscribeIdleWorkSettled(() => {
      unsubscribe();
      resolve();
    });
    // Work may have settled between the snapshot and the subscription.
    if (idleWorkSnapshot().active === 0) {
      unsubscribe();
      resolve();
    }
  });
}

/**
 * Returns the run once it has left `queued`/`running`.
 *
 * Waits on the heartbeat service's in-flight wakeups and run executions
 * (`drainActiveRunExecutions`) rather than polling against a wall-clock
 * deadline, so a slow but progressing run on a loaded CI shard is not
 * reported as stuck. A run that really never finishes still fails the test
 * at its timeout.
 */
export async function waitForRunToSettle<T extends { status: string }>(
  heartbeat: { getRun(runId: string): Promise<T | null | undefined>; drainActiveRunExecutions(): Promise<void> },
  runId: string,
): Promise<T> {
  for (;;) {
    const run = await heartbeat.getRun(runId);
    if (run && !ACTIVE_RUN_STATUSES.has(run.status)) return run;
    await heartbeat.drainActiveRunExecutions();
    // A run can finish its row update a macrotask after its execution settles.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
