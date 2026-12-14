# Unified AI provider usage store, passive telemetry posture, and burn-rate forecasts (APP-6360)

- Branch: `feat/usage-metrics`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — unifies passive Paperclip Runner rate-limit telemetry and manual/public usage checks into one account+window model with burn-rate forecasting

To stay strictly compliant with provider Terms of Service, this patch adopts a **passive telemetry + manual-only OpenAI `wham/usage`** posture:
- **No active HTTP probing or spoofed `User-Agent` headers for Google or Anthropic:** Removes active HTTP probes to `v1internal:*` (Google) and `https://api.anthropic.com/api/oauth/usage` (Anthropic) across `ai-connection-usage.ts`, `ai-connections.ts`, `quota-windows.ts`, and `packages/adapters/claude-local` (`quota.ts`, `quota-probe.ts`). `GET .../usage` and `fetchCompanyQuotaWindows` for Google and Anthropic subscriptions return passive run-reported windows from `aiUsageStore` when available, else `status: "unavailable"` / `ok: false` (`passive_telemetry_only`) — never `0%`.
- **Manual on-demand OpenAI `wham/usage` preserved:** Keeps upstream's manual on-demand OpenAI `GET .../usage` check (through the carried `#21098` shared cache/backoff) alongside passive Codex runner `account/rateLimits/updated` telemetry.
- **Unified Account + Window Store (`server/src/services/ai-usage-store.ts`):** Canonical record per `(provider, opaque accountId, companySlug)` and `windowId` (email-like IDs are SHA-256 hashed), merging passive Paperclip Runner run reports (`recordAgentProviderRateLimits`, supporting `openai`, `anthropic`, and `google`) and on-demand checks with newest-observation-wins semantics, 24h rolling history, automatic window-reset detection, and server-side 1h/6h burn rate, projected usage at reset, projected run-out time, and headroom calculations. Exposes `GET /companies/:companyId/ai-connections/usage`.
- **Public-API-only background poller (`server/src/services/ai-usage-poller.ts`, wired in `server/src/index.ts`):** Re-entrancy-guarded periodic poller (default 10m via `PAPERCLIP_AI_USAGE_POLL_INTERVAL_MS`, 15s initial delay, disabled in tests) restricted strictly to documented public APIs (`supportsBackgroundAiUsagePolling` -> `openrouter` `/api/v1/key` only; never polls consumer OAuth / undocumented endpoints `openai`, `anthropic`, `google`, or `xai`).

### Recovery and connection inventory

Set `PAPERCLIP_AI_USAGE_STATE_DIR` to a private persistent directory for
one active writer per instance. Leave it unset for memory-only reporting.
The server atomically saves normalized reports and bounded history on change,
then restores them for matching active company, provider and connection IDs.
Reports keep their original timestamps. No credentials or raw provider
responses enter the checkpoint. A bad file or a storage failure logs a
warning and leaves live reports available. An initial inventory also works
when polling is disabled. The existing poller maintains the list of passive
connections without sending them requests.

Manual Codex primary and secondary values share the runner's window IDs.
Review and feature quotas stay separate. A change in either direction to
the reset deadline starts a new history when it exceeds the clock tolerance.
