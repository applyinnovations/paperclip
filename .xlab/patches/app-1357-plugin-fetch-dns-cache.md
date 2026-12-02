# Plugin `http.fetch` DNS cache: 30 s positive cache, shared in-flight lookups, last answer (up to 10 min) when a lookup fails

- Branch: `APP-1357-dns-lookups-from-the-paperclip-pod-time-out-intermittently-api-github-com-coredns-placement-metrics-resolver-op` ([#177](https://github.com/applyinnovations/paperclip/pull/177))
- Upstream status: Not yet offered; generic, upstream candidate

Every plugin fetch did a fresh `dns.lookup` raced against 5 s, glibc's own per-query timeout, so one lost UDP answer failed the call: 2-16 `DNS lookup timed out ... api.github.com` an hour on xlab (75 in the 24 h to 2026-12-01), which held the GitHub plugin's `approval` gate (APP-1353). Only the hostname-to-addresses answer is cached; the private-address filter still runs on every request. The lookup timer is now cleared
