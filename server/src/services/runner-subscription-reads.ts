import { parseProviderRateLimitSnapshot, type ProviderRateLimitSnapshot } from "@paperclipai/shared";

export type SubscriptionReader = {
  readSubscriptionQuota?(signal: AbortSignal): Promise<ProviderRateLimitSnapshot | null>;
  readSubscriptionIdentity?(signal: AbortSignal): Promise<{ email: string } | null>;
};
export type SubscriptionBinding = {
  companyId: string;
  provider: "openai" | "google";
  // Same opaque, grant + responsible user + secret + session epoch identity
  // used by managed runtime admission. No credential or host lookup.
  accountIdentity: string;
};

const readers = new Map<string, Set<SubscriptionReader>>();
const bindings = new Map<string, SubscriptionBinding>();
type Listener = (binding: SubscriptionBinding, active: boolean) => void;
const listeners = new Set<Listener>();

/** Only first-open and last-close change the lifetime of a managed binding. */
export function observeSubscriptionReaders(listener: Listener) {
  listeners.add(listener);
  for (const binding of bindings.values()) listener(binding, true);
  return () => { listeners.delete(listener); };
}
const keyOf = (input: SubscriptionBinding) =>
  JSON.stringify([input.companyId, input.provider, input.accountIdentity]);

/** A run can only register the client admitted for that managed subscription. */
export function registerSubscriptionReader(binding: SubscriptionBinding, session: SubscriptionReader) {
  const key = keyOf(binding);
  const live = readers.get(key) ?? new Set();
  const reader: SubscriptionReader = {
    readSubscriptionQuota: session.readSubscriptionQuota?.bind(session),
    readSubscriptionIdentity: session.readSubscriptionIdentity?.bind(session),
  };
  live.add(reader);
  readers.set(key, live);
  if (live.size === 1) {
    bindings.set(key, binding);
    for (const listener of listeners) listener(binding, true);
  }
  return () => {
    if (!live.delete(reader) || live.size > 0 || readers.get(key) !== live) return;
    readers.delete(key);
    // The last client may have registered an equivalent, distinct object.
    const opened = bindings.get(key)!;
    bindings.delete(key);
    for (const listener of listeners) listener(opened, false);
  };
}

/** One client per request. Never try a second runtime if the first rejects. */
export function subscriptionReader(binding: SubscriptionBinding): SubscriptionReader | null {
  const live = readers.get(keyOf(binding));
  const reader = live?.values().next().value;
  if (!live || !reader) return null;
  return {
    async readSubscriptionQuota(signal) {
      signal.throwIfAborted();
      if (!live.has(reader)) return null;
      const value = parseProviderRateLimitSnapshot(await reader.readSubscriptionQuota?.(signal));
      signal.throwIfAborted();
      return live.has(reader) && value?.provider === binding.provider ? value : null;
    },
    async readSubscriptionIdentity(signal) {
      signal.throwIfAborted();
      if (!live.has(reader) || binding.provider !== "openai") return null;
      const value = await reader.readSubscriptionIdentity?.(signal);
      signal.throwIfAborted();
      return live.has(reader) ? value ?? null : null;
    },
  };
}
