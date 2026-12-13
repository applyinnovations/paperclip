# Unified AI provider usage store, Google (Antigravity) quota probe, and burn-rate forecasts (APP-6360)

- Branch: `feat/usage-metrics`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — unifies on-demand provider usage checks and Paperclip Runner rate-limit reports into one account+window model with burn-rate forecasting and adds Google (Antigravity) quota checks

Previously, provider usage checks explicitly rejected Google subscriptions (`supportsAiConnectionUsage` and `probeAiConnectionUsageDetailed`), Anthropic `setup-token` checks failed with HTTP 403 (`permission_denied`) without falling back to fresh runner-reported rate-limit windows, and no server-side burn rate or reset projection existed.

This patch:
- Removes the Google subscription rejection gate and implements Google quota checks via OAuth refresh (`oauth2.googleapis.com/token`), optional `loadCodeAssist`, and `retrieveUserQuotaSummary` (`daily-cloudcode-pa.googleapis.com` with fallback to `cloudcode-pa.googleapis.com`, `User-Agent: antigravity`), failing closed (`unavailable` / `invalid_response`, never `0%`) when buckets are absent or malformed.
- Adds `server/src/services/ai-usage-store.ts`, a bounded account+window store keyed by `(provider, opaque accountId, companySlug)` merging on-demand checks and runner rate-limit reports with newest-observation-wins semantics, 24h rolling history, automatic window-reset detection, and server-side 1h/6h burn rate, projected usage at reset, projected run-out time, and headroom calculations.
- Feeds both `aiConnectionService.probeUsage` and `recordAgentProviderRateLimits` into the unified store, preserves fresh run-observed windows when Anthropic `/api/oauth/usage` returns 403, and exposes `GET /companies/:companyId/ai-connections/usage`.
- Adds `server/src/services/ai-usage-poller.ts` (wired into server startup/shutdown in `server/src/index.ts`), a re-entrancy-guarded periodic background poller (default 10m interval via `PAPERCLIP_AI_USAGE_POLL_INTERVAL_MS`, 15s initial delay, disabled in tests) that polls active supported AI connections through the shared `#21098` cache/backoff so `/metrics` stays fresh even when accounts are idle.
