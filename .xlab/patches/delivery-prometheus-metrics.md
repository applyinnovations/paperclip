# Prometheus bridge for plugin `metrics.write` and cached Paperclip issue/run lifecycle phase metrics on `/metrics`

- Branch: `feat/delivery-prometheus-metrics`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic metrics; upstream's instance-admin metrics endpoint (#21708) is JSON for admins, not a Prometheus exposition, so it does not replace this

Plugins using `ctx.metrics.write` (such as the GitHub plugin emitting per-repository PR/commit/phase stats) previously persisted only to `plugin_logs` and were unreachable from Prometheus/Mimir, and Paperclip issue/run lifecycle phase queues lacked time-series history. `server/src/services/plugin-metrics-bridge.ts` exposes bounded, cardinality-capped, TTL-pruned gauges and counters from `ctx.metrics.write` on the opt-in `PAPERCLIP_METRICS_PORT` `/metrics` listener (skipping `plugin_logs` duplication when `_sink: "prometheus"`), and `server/src/services/delivery-lifecycle-metrics.ts` exports cached 30s aggregate gauges/counters for issue phases, assignee queues, and run statuses (zero PII or text). No schema change
