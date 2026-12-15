# Prometheus AI provider usage & burn-rate metrics on `/metrics` (APP-6361)

- Branch: `feat/usage-metrics`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — exports unified AI provider quota utilization, freshness, check failure state, and burn-rate projections on the opt-in `/metrics` endpoint

Exports twelve Prometheus metrics from `server/src/services/ai-usage-metrics.ts` wired into `server/src/process-metrics.ts` (and reserved in `server/src/services/plugin-metrics-bridge.ts`):
- `paperclip_ai_usage_used_percent{provider, account_id, company_slug, window_id}` (Gauge; omitted when `unavailable`, never 0 for unknown)
- `paperclip_ai_usage_remaining_amount` reports the count supplied by the provider, including zero.
- `paperclip_ai_usage_window_disabled` is 1 only for disabled windows.
- `paperclip_ai_usage_reset_timestamp_seconds{provider, account_id, company_slug, window_id}` (Gauge)
- `paperclip_ai_usage_last_observed_timestamp_seconds{provider, account_id, company_slug}` (Gauge)
- `paperclip_ai_usage_last_activity_timestamp_seconds{provider, account_id, company_slug}` reports the latest positive token receipt for the current owner-only subscription grant within 24 hours. Inventory refresh reads it from the parent run and cost ledger. It is omitted without activity, never advances a quota observation and never triggers a provider request.
- `paperclip_ai_usage_check_failures_total{provider, account_id, company_slug}` (Counter)
- `paperclip_ai_usage_check_failing{provider, account_id, company_slug}` (Gauge; 1 only when a check failed)
- `paperclip_ai_usage_projected_used_percent_at_reset{provider, account_id, company_slug, window_id}` (Gauge)
- `paperclip_ai_usage_projected_runout_timestamp_seconds{provider, account_id, company_slug, window_id}` (Gauge; Unix epoch seconds or 0 if not projected to run out before reset)

- `paperclip_ai_usage_report_status` (Gauge per account, 0 current, 1 check failed, 2 no percentage, 3 awaiting report, 4 stale, 5 login required)
- `paperclip_ai_usage_window_observed_timestamp_seconds` (Gauge per window, preserves the original observation time across restarts)

A missing percentage has no numerical utilization. Failed checks and stale or expired windows suppress projection metrics.

Updates the `/metrics` "no company labels" rule in `server/src/process-metrics.ts` to permit the low-cardinality `company_slug` label on `paperclip_ai_usage_*` metrics while strictly enforcing opaque `account_id` values (any email-like string is SHA-256 hashed and never emitted).
