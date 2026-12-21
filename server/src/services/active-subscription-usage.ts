import type { AiConnectionUsage } from "@paperclipai/shared";
import { observeSubscriptionReaders, type SubscriptionBinding } from "./runner-subscription-reads.js";
import { createWorkScheduler } from "./work-scheduler.js";

const refreshAfter = 15 * 60_000;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export type ActiveQuotaTarget = SubscriptionBinding & {
  connectionId: string;
  grantId: string;
  active: () => boolean;
};
type Outcome = Pick<AiConnectionUsage, "status" | "errorCode" | "retryAt">;
type Read = (target: ActiveQuotaTarget) => Promise<Outcome | null>;

function scopes(value: string | undefined) {
  const map = new Map<string, { connectionId: string; grantId: string }>();
  if (!value) return map;
  for (const entry of value.split(",")) {
    const [provider, companyId, connectionId, grantId, extra] = entry.split(":");
    if (extra !== undefined || (provider !== "google" && provider !== "openai")
      || !companyId || !connectionId || !grantId || ![companyId, connectionId, grantId].every(id => uuid.test(id))) {
      return new Map<string, { connectionId: string; grantId: string }>();
    }
    const key = [provider, companyId, grantId].join(":");
    if (map.has(key)) return new Map<string, { connectionId: string; grantId: string }>();
    map.set(key, { connectionId, grantId });
  }
  return map;
}

/**
 * Only the lifetime of an admitted client creates work. Reuse the same
 * backoff across short runs. No provider discovery, login, or session start.
 */
export function startActiveSubscriptionUsage(value: string | undefined, read: Read) {
  const selected = scopes(value);
  const scheduler = createWorkScheduler();
  const deadlines = new Map<string, { identity: string; at: number }>();
  const active = new Map<string, SubscriptionBinding>();
  const pending = new Set<Promise<void>>();

  function arm(key: string, binding: SubscriptionBinding) {
    const scope = selected.get(key)!;
    const previous = deadlines.get(key);
    const due = previous?.identity === binding.accountIdentity ? previous.at : 0;
    if (!Number.isFinite(due)) return;
    // Give the session time to finish attaching. Never block agent startup.
    scheduler.schedule(key, Math.max(due, Date.now() + 2_000), () => {
      const current = () => active.get(key) === binding;
      if (!current()) return;
      async function check() {
        let at = Date.now() + refreshAfter;
        try {
          const result = await read({ ...scope, ...binding, active: current });
          if (!current() || !result) return;
          if (result.errorCode === "authentication_required" || result.errorCode === "permission_denied") {
            at = Infinity;
          } else if (result.retryAt) {
            const retry = Date.parse(result.retryAt);
            if (Number.isFinite(retry)) at = Math.max(at, retry);
          }
        } catch {
          // Authorization and transport errors may include private input.
          // Leave old observations untouched and retry only on a live client.
        }
        if (!current()) return;
        deadlines.set(key, { identity: binding.accountIdentity, at });
        arm(key, binding);
      }
      const task = check().finally(() => { pending.delete(task); });
      pending.add(task);
    });
  }

  const unsubscribe = observeSubscriptionReaders((binding, open) => {
    const grantId = binding.accountIdentity.split(":", 1)[0];
    const key = [binding.provider, binding.companyId, grantId].join(":");
    if (!selected.has(key)) return;
    if (open) {
      // Each admission has a fresh lifetime, even if the caller reuses its object.
      const admitted = { ...binding };
      active.set(key, admitted);
      arm(key, admitted);
    } else if (active.get(key)?.accountIdentity === binding.accountIdentity) {
      active.delete(key);
      scheduler.cancel(key);
    }
  });
  return {
    nextWakeAt: scheduler.nextWakeAt,
    async stop() {
      unsubscribe();
      active.clear();
      scheduler.stop();
      await Promise.allSettled(pending);
    },
  };
}
