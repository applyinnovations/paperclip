# Prometheus bridge for plugin `metrics.write` and cached Paperclip issue/run lifecycle phase metrics on `/metrics`

- Branch: `feat/delivery-prometheus-metrics`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

Plugins using `ctx.metrics.write` (such as the GitHub plugin emitting per-repository PR/commit/phase stats) previously persisted only to `plugin_logs` and were unreachable from Prometheus/Mimir, and Paperclip issue/run lifecycle phase queues lacked time-series history. `server/src/services/plugin-metrics-bridge.ts` exposes bounded, cardinality-capped, TTL-pruned gauges and counters from `ctx.metrics.write` on the opt-in `PAPERCLIP_METRICS_PORT` `/metrics` listener (skipping `plugin_logs` duplication when `_sink: "prometheus"`), and `server/src/services/delivery-lifecycle-metrics.ts` exports cached 30s aggregate gauges/counters for issue phases, assignee queues, and run statuses (zero PII or text). No schema change

**Agent status and snapshot freshness (APP-2702, [#257](https://github.com/applyinnovations/paperclip/pull/257)).** A missing run series meant three things: zero runs, paused agents (pause cancels their runs), or a broken exporter. A failed snapshot load also served the old snapshot with no signal. `delivery-lifecycle-metrics.ts` now exports `paperclip_agents{company_id,company,role,agent,status} = 1` per non-terminated agent, explicit `0` queued/running series on `paperclip_runs_active` per non-terminated agent, `paperclip_delivery_metrics_snapshot_timestamp_seconds` (last successful load, `0` before the first) and `paperclip_delivery_metrics_refresh_failures_total`. `plugin-metrics-bridge.ts` reserves the three new names. The change stays inside these fork-owned files; no upstream file is edited.
