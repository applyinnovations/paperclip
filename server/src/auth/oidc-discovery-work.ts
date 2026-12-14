import type { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
import type { OidcDiscoveryRetry } from "./oidc.js";

/**
 * Runs OIDC discovery retries on the shared work coordinator.
 *
 * Trigger: a failed discovery records a deadline and wakes this worker.
 * Source of truth: the auth contexts still waiting for the provider.
 * Next deadline: the doubling back-off (capped at `maxDelayMs`) after each failure.
 * Quiet: once discovery succeeds, or when OIDC is not configured (not registered).
 * Idle drain and warm standby pause attempts. Stopping the worker, or the
 * coordinator, aborts an in-flight attempt and disposes the retry.
 */
export function registerOidcDiscoveryWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  retry: OidcDiscoveryRetry,
) {
  const worker = coordinator.register(DELIVERY_QUEUES.oidcDiscovery, {
    retryMs: retry.maxDelayMs,
    pausePassiveMaintenance: true,
    run: (signal) => retry.retryIfDue(signal),
    hasPending: async () => false,
    nextRunAt: () => retry.nextRetryAt(),
    onStop: () => retry.dispose(),
  });
  const unsubscribe = retry.onScheduled(worker.wake);
  return {
    ready: worker.ready,
    async stop() {
      unsubscribe();
      await worker.stop();
    },
  };
}
