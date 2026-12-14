# Log and count runtime_endpoint_unreachable run failures on settlement (APP-3731)

- Branch: `feat/APP-3731-log-and-count-runtime-endpoint-unreachable`
- Upstream status: Not yet offered; generic, upstream candidate (extends `app-1891-wait-for-in-cluster-paperclip-endpoints-before-launching-sandbox-agents.md`)
- Disposition: keep-minimal — one-line hook in `run-completion.ts` plus dedicated module and process-metrics registration

When a sandbox run fails with `errorCode: runtime_endpoint_unreachable` (produced by `sandboxEndpointWaitFailure` in `packages/adapter-utils/src/sandbox-endpoint-readiness.ts`), `run-completion.ts` previously emitted no server log line (only `GENERIC_RUN_FAILURE_CODES` log `"heartbeat run failed"`) and `paperclip_runs_total` has no error-code label. Runs with no issue were therefore invisible to alerting.

Adds `server/src/services/sandbox-endpoint-unreachable.ts` and wires it into `server/src/services/heartbeat/run-completion.ts` (one import and one call after `setRunStatusIfRunning` settles the run) and `server/src/process-metrics.ts`:

- Emits one structured `logger.warn` line with message `"run sandbox endpoints unreachable"` and fields `{ runId, agentId, companyId, issueId?, errorCode: "runtime_endpoint_unreachable", endpointCheck, unreachableEndpoints, probeFailure? }`, validating `unreachableEndpoints` as strict `host:port` values with no URLs or credentials.
- Exports Prometheus counter `paperclip_run_sandbox_endpoint_unreachable_total{endpoint_check}` on the opt-in `/metrics` endpoint with closed label values (`unreachable`, `probe_failed`, `unknown`).

Tested in `server/src/services/sandbox-endpoint-unreachable.test.ts` (unit + `createProcessMetricsRegistry()` + `createHeartbeatRunCompletion()` integration tests). No upstream test file is edited.
