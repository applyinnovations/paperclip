# Opt-in Prometheus process metrics (`PAPERCLIP_METRICS_PORT`)

- Branch: `feat/APP-195-process-metrics` · [APP-7061 PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-7061-build-workspace-source-in-process-gate-held-for-hours-with-no-db-lock-behind-it-strands-every-run-on-the-paperc)
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic Prometheus process metrics; upstream's admin metrics endpoint (#21708) does not replace it

The server sent no app metrics, so a memory step showed only as container RSS, which cannot tell heap from Buffers or the server from its plugin worker children (where the APP-195 leak sat). A separate `/metrics` listener exports Node defaults, `nodejs_array_buffers_bytes`, each plugin worker's RSS and the transfer limiter's counts. Off unless the port is set

## Checkpoint `f91e05406d0c` (APP-1766)

Upstream split `doc/DEVELOPING.md` into focused docs (#21670). The env-var notes now live in a new "Sandbox transfers and process metrics" section of `doc/observability.md`.

## AI Usage Metrics Label Rule Update (APP-6361)

The original `/metrics` "no company labels" rule is relaxed for unified AI provider usage metrics (`paperclip_ai_usage_*`), which carry low-cardinality `company_slug` and opaque `account_id` (never email addresses or user PII) labels so per-company quota alerting and dashboards work on `/metrics`. See `.xlab/patches/app-6361-ai-usage-prometheus-metrics.md`.

APP-7061 exports `paperclip_workspace_source_gate_age_seconds` and `paperclip_workspace_source_lock_waiters` by source key. Scrapes include only gates held on the server database.
