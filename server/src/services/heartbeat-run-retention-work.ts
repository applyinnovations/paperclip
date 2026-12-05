import { registerDeadlineWork } from "./deadline-work.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import type { HeartbeatRunRetentionCursor, heartbeatRunRetentionService } from "./heartbeat-run-retention.js";
import { registerIdleLocalWorkProbe } from "./idle-local-work.js";

/** How often a finished pass looks again for runs that left the window. */
export const HEARTBEAT_RUN_RETENTION_RECHECK_MS = 60 * 60 * 1000;
const CONTINUATION_MS = 5_000;

export function registerHeartbeatRunRetentionWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  service: ReturnType<typeof heartbeatRunRetentionService>,
  canRun: () => boolean,
) {
  let cursor: HeartbeatRunRetentionCursor | null = null;
  let deadline: number | undefined;
  // Retention is deferrable: only a due sweep counts as local work, and a
  // sleeping instance simply resumes the pass when it next wakes.
  const unregister = registerIdleLocalWorkProbe(() =>
    deadline !== undefined && deadline <= Date.now() ? "present" : "none");
  const worker = registerDeadlineWork(coordinator, DELIVERY_QUEUES.heartbeatRunRetention, {
    canRun,
    retryMs: 60_000,
    continuationMs: CONTINUATION_MS,
    onSettled: () => { deadline = undefined; },
    run: async (signal) => {
      if (signal.aborted) return;
      // A failed sweep restarts its pass; the coordinator reports the error.
      try { cursor = (await service.sweep(new Date(), cursor, signal)).cursor; }
      catch (err) { cursor = null; throw err; }
    },
    next: async () => {
      deadline = cursor ? Date.now() : Date.now() + HEARTBEAT_RUN_RETENTION_RECHECK_MS;
      return deadline;
    },
  });
  return {
    ...worker,
    stop: async () => {
      unregister();
      await worker.stop();
    },
  };
}
