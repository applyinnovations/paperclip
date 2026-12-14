import { idleWorkSnapshot, subscribeIdleWorkSettled } from "../../services/task-admission.js";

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
