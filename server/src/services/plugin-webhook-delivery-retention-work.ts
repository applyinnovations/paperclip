import { registerDeadlineWork } from "./deadline-work.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { registerIdleLocalWorkProbe } from "./idle-local-work.js";
import type {
  PluginWebhookDeliveryRetentionCursor,
  pluginWebhookDeliveryRetentionService,
} from "./plugin-webhook-delivery-retention.js";

/** How often a finished pass checks again for deliveries that left their window. */
export const PLUGIN_WEBHOOK_DELIVERY_RETENTION_RECHECK_MS = 60 * 60 * 1000;
const CONTINUATION_MS = 5_000;

export function registerPluginWebhookDeliveryRetentionWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  service: Pick<ReturnType<typeof pluginWebhookDeliveryRetentionService>, "sweep">,
  canRun: () => boolean,
) {
  let cursor: PluginWebhookDeliveryRetentionCursor | null = null;
  let hasMore = false;
  let deadline: number | undefined;
  // Retention is deferrable: only a due sweep counts as local work, and a
  // sleeping instance resumes the pass when it next wakes.
  const unregister = registerIdleLocalWorkProbe(() =>
    deadline !== undefined && deadline <= Date.now() ? "present" : "none");
  const worker = registerDeadlineWork(coordinator, DELIVERY_QUEUES.pluginWebhookDeliveryRetention, {
    canRun,
    retryMs: 60_000,
    continuationMs: CONTINUATION_MS,
    onSettled: () => { deadline = undefined; },
    run: async (signal) => {
      if (signal.aborted) return;
      // A failed sweep restarts its pass; the coordinator reports the error.
      try {
        const result = await service.sweep(new Date(), cursor, signal);
        cursor = result.cursor;
        hasMore = result.hasMore;
      } catch (err) {
        cursor = null;
        hasMore = false;
        throw err;
      }
    },
    next: async () => {
      deadline = hasMore ? Date.now() : Date.now() + PLUGIN_WEBHOOK_DELIVERY_RETENTION_RECHECK_MS;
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
