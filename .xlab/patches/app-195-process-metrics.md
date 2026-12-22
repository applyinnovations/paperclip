# Opt-in Prometheus process metrics (`PAPERCLIP_METRICS_PORT`)

- Branch: `feat/APP-195-process-metrics` · [APP-7061 PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-7061-build-workspace-source-in-process-gate-held-for-hours-with-no-db-lock-behind-it-strands-every-run-on-the-paperc) · [APP-6426 PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-6426-expose-paperclip_build_info-metric-and-startup-log-for-verifier-safe-release-checks) · `APP-7538-build-expose-paperclip_environment_acquire_duration_seconds-histogram-on-metrics`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic Prometheus process metrics; upstream's admin metrics endpoint (#21708) does not replace it

The server sent no app metrics, so a memory step showed only as container RSS, which cannot tell heap from Buffers or the server from its plugin worker children (where the APP-195 leak sat). A separate `/metrics` listener exports Node defaults, `nodejs_array_buffers_bytes`, each plugin worker's RSS and the transfer limiter's counts. Off unless the port is set

## Checkpoint `f91e05406d0c` (APP-1766)

Upstream split `doc/DEVELOPING.md` into focused docs (#21670). The env-var notes now live in a new "Sandbox transfers and process metrics" section of `doc/observability.md`.

## AI Usage Metrics Label Rule Update (APP-6361)

The original `/metrics` "no company labels" rule is relaxed for unified AI provider usage metrics (`paperclip_ai_usage_*`), which carry low-cardinality `company_slug` and opaque `account_id` (never email addresses or user PII) labels so per-company quota alerting and dashboards work on `/metrics`. See `.xlab/patches/app-6361-ai-usage-prometheus-metrics.md`.

APP-7061 exports `paperclip_workspace_source_gate_age_seconds` and `paperclip_workspace_source_lock_waiters` by source key. Scrapes include only gates held on the server database.

APP-6426 exports `paperclip_build_info{commit,version,bootstrap_status,hosted_google_ai_login_supported} 1` and logs one structured `paperclip_build_info` startup line (same fields plus `deploymentMode`), so release verifiers that cannot reach `/api/health` read the running commit from Mimir or Loki. The logic sits in the new `server/src/build-info.ts`; `process-metrics.ts` and `index.ts` only call it.

APP-7538 exports the `paperclip_environment_acquire_duration_seconds{provider,outcome}` Prometheus histogram (buckets `0.5`s through `300`s) on `/metrics`, instrumented around `environmentRuntimeService.acquireRunLease` with monotonic timing (`process.hrtime.bigint()`) and strictly bounded, PII-free `provider` and `outcome` (`succeeded`, `timeout`, `failed`) labels. The histogram and classification logic sit in `server/src/services/environment-acquire-metrics.ts`; `process-metrics.ts` and `environment-runtime.ts` only register and record through it.
