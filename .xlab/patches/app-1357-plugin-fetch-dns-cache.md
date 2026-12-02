# Plugin `http.fetch` DNS cache: 30 s positive cache, shared in-flight lookups, last answer (up to 10 min) when a lookup fails

- Branch: `APP-1357-dns-lookups-from-the-paperclip-pod-time-out-intermittently-api-github-com-coredns-placement-metrics-resolver-op` ([#177](https://github.com/applyinnovations/paperclip/pull/177))
- Upstream status: Not yet offered; generic, to be offered upstream after merge
- Disposition: upstream-pr

Why it is not a seam or a plugin: the bug is in upstream's own resolver for plugin `http.fetch` (`plugin-host-services.ts`), and the cache has to sit between `dns.lookup` and the private-address filter and IP pinning in that same request path, so the filtered answer is the one connected to. A config seam would only switch a bug fix on or off, and a plugin cannot reach the host's resolver. It is a layer-2 fix with nothing xlab-specific in it, so it goes upstream as is: the edit is limited to one `import type` line and the resolver block.

Every plugin fetch did a fresh `dns.lookup` raced against 5 s, glibc's own per-query timeout, so one lost UDP answer failed the call: 2-16 `DNS lookup timed out ... api.github.com` an hour on xlab (75 in the 24 h to 2026-12-01), which held the GitHub plugin's `approval` gate (APP-1353). Only the hostname-to-addresses answer is cached; the private-address filter still runs on every request. The lookup timer is now cleared once the lookup settles, so a finished lookup no longer leaves a 5 s timer behind.
