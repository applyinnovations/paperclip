# Shared bounded AI connection usage cache and 429 backoff (upstream PR #21098)

- Branch: `release/2026-12-13` (cherry-picked from upstream PR [#21098](https://github.com/paperclipai/paperclip/pull/21098))
- Upstream status: Open upstream PR https://github.com/paperclipai/paperclip/pull/21098
- Disposition: drop-on-upstream

Carries upstream PR #21098 ahead of merge so AI connection usage checks share one bounded in-memory cache with in-flight coalescing, 429/401/403 backoff (`Retry-After` + exponential fallback), stale `lastGood` surfacing, and timed-out check fencing. Drop this record once #21098 lands in an upstream checkpoint.
