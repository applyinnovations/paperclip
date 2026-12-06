# Plugin `http.fetch` DNS cache: 30 s positive cache, shared in-flight lookups, last answer (up to 10 min) when a lookup fails

- Branch: `APP-1357-dns-lookups-from-the-paperclip-pod-time-out-intermittently-api-github-com-coredns-placement-metrics-resolver-op` ([#177](https://github.com/applyinnovations/paperclip/pull/177))
- Upstream status: Not yet offered; generic, to be offered upstream after merge
- Disposition: upstream-pr

Placement: the cache lives in a new additive module, `server/src/services/plugin-fetch-dns-cache.ts`. Upstream's `plugin-host-services.ts` changes in two lines only: its `node:dns/promises` import becomes an import of `resolvePluginFetchHost`, and `validateAndResolveFetchUrl` calls it (passing upstream's own `DNS_LOOKUP_TIMEOUT_MS`) instead of racing `dns.lookup` inline. The private-address filter and IP pinning stay in upstream's code, untouched, and run on every answer, cached or not. It is not a config seam or a plugin: a config switch would only turn a bug fix on or off, and a plugin cannot reach the host's resolver. Nothing in it is xlab-specific, so the module and the call are offered upstream as they are.

Every plugin fetch did a fresh `dns.lookup` raced against 5 s, glibc's own per-query timeout, so one lost UDP answer failed the call: 2-16 `DNS lookup timed out ... api.github.com` an hour on xlab (75 in the 24 h to 2026-12-01), which held the GitHub plugin's `approval` gate (APP-1353). Only the hostname-to-addresses answer is cached; the private-address filter still runs on every request. The lookup timer is now cleared once the lookup settles, so a finished lookup no longer leaves a 5 s timer behind.
