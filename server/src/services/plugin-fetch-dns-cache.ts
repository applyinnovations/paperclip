import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { logger } from "../middleware/logger.js";

/**
 * DNS cache for plugin `http.fetch`. Plugins call the same few hosts (such as
 * api.github.com) many times a minute, and every fetch did a fresh lookup, so
 * one lost UDP answer failed the call. Only the hostname -> addresses answer
 * is cached: the caller still filters private/reserved addresses and pins the
 * connection on every request, so a cached answer is checked like a fresh one.
 *
 * - A successful answer is reused for DNS_CACHE_TTL_MS.
 * - Concurrent lookups for one hostname share one query.
 * - When a fresh lookup fails or times out, an answer up to
 *   DNS_CACHE_STALE_MS old stands in for it.
 * - IP literals are not cached (lookup returns them as they are).
 */
const DNS_CACHE_TTL_MS = 30_000;
const DNS_CACHE_STALE_MS = 10 * 60_000;
const DNS_CACHE_MAX_ENTRIES = 256;

const dnsCache = new Map<string, { addresses: LookupAddress[]; resolvedAt: number }>();
const dnsInFlight = new Map<string, Promise<LookupAddress[]>>();

/** Test hook: forget every cached and in-flight lookup. */
export function clearPluginFetchDnsCache(): void {
  dnsCache.clear();
  dnsInFlight.clear();
}

async function lookupWithTimeout(hostname: string, timeoutMs: number): Promise<LookupAddress[]> {
  // Race the DNS lookup against a timeout to prevent indefinite hangs
  // when DNS is misconfigured or unresponsive.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`DNS lookup timed out after ${timeoutMs}ms for ${hostname}`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([dnsLookup(hostname, { all: true }), timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Resolve a plugin fetch hostname to all its addresses, through the cache. */
export async function resolvePluginFetchHost(hostname: string, timeoutMs: number): Promise<LookupAddress[]> {
  if (isIP(hostname) !== 0) return lookupWithTimeout(hostname, timeoutMs);

  const cached = dnsCache.get(hostname);
  if (cached && Date.now() - cached.resolvedAt < DNS_CACHE_TTL_MS) return cached.addresses;

  let pending = dnsInFlight.get(hostname);
  if (!pending) {
    pending = lookupWithTimeout(hostname, timeoutMs).finally(() => dnsInFlight.delete(hostname));
    dnsInFlight.set(hostname, pending);
  }

  try {
    const addresses = await pending;
    if (addresses.length > 0) {
      dnsCache.delete(hostname); // re-insert so the oldest entry is evicted first
      dnsCache.set(hostname, { addresses, resolvedAt: Date.now() });
      if (dnsCache.size > DNS_CACHE_MAX_ENTRIES) {
        const oldest = dnsCache.keys().next().value;
        if (oldest !== undefined) dnsCache.delete(oldest);
      }
    }
    return addresses;
  } catch (err) {
    const stale = dnsCache.get(hostname);
    if (stale && Date.now() - stale.resolvedAt < DNS_CACHE_STALE_MS) {
      logger.warn(
        { hostname, ageMs: Date.now() - stale.resolvedAt, err: (err as Error).message },
        "plugin fetch DNS lookup failed; using the last answer",
      );
      return stale.addresses;
    }
    throw err;
  }
}
