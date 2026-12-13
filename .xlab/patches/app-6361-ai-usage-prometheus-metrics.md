# Prometheus AI provider usage & burn-rate metrics on `/metrics` (APP-6361)

- Branch: `feat/usage-metrics`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — exports unified AI provider quota utilization, freshness, check failure state, and burn-rate projections on the opt-in `/metrics` endpoint

Exports seven Prometheus metrics from `server/src/services/ai-usage-metrics.ts` wired into `server/src/process-metrics.ts` (and reserved in `server/src/services/plugin-metrics-bridge.ts`):
- `paperclip_ai_usage_used_percent{provider, account_id, company_slug, window_id}` (Gauge; omitted when `unavailable`, never 0 for unknown)
- `paperclip_ai_usage_reset_timestamp_seconds{provider, account_id, company_slug, window_id}` (Gauge)
- `paperclip_ai_usage_last_observed_timestamp_seconds{provider, account_id, company_slug}` (Gauge)
- `paperclip_ai_usage_check_failures_total{provider, account_id, company_slug}` (Counter)
- `paperclip_ai_usage_check_failing{provider, account_id, company_slug}` (Gauge; 1 when last check failed or account unavailable, 0 when ok)
- `paperclip_ai_usage_projected_used_percent_at_reset{provider, account_id, company_slug, window_id}` (Gauge)
- `paperclip_ai_usage_projected_runout_timestamp_seconds{provider, account_id, company_slug, window_id}` (Gauge; Unix epoch seconds or 0 if not projected to run out before reset)

Updates the `/metrics` "no company labels" rule in `server/src/process-metrics.ts` to permit the low-cardinality `company_slug` label on `paperclip_ai_usage_*` metrics while strictly enforcing opaque `account_id` values (any email-like string is SHA-256 hashed and never emitted).
