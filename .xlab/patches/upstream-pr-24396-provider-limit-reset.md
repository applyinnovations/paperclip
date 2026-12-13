# Derive typed provider limit retryAt from structured rate-limit report (upstream PR #24396)

- Branch: `release/2026-12-13` (cherry-picked from upstream PR [#24396](https://github.com/paperclipai/paperclip/pull/24396))
- Upstream status: Open upstream PR https://github.com/paperclipai/paperclip/pull/24396
- Disposition: drop-on-upstream

Carries upstream PR #24396 ahead of merge so typed `rate_limit` / `quota_exhausted` provider failures without an explicit `retryAt` take their reset timestamp from the turn's structured `provider.rate_limits` notice (in live observation, persisted evidence replay, and limit-resume planning) instead of falling back to timezone-free clock text parsing. Drop this record once #24396 lands in an upstream checkpoint.
