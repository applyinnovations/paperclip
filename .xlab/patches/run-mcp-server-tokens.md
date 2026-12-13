# Run-scoped MCP servers (`PAPERCLIP_RUN_MCP_SERVERS_FILE`, `/api/run-mcp/<name>`)

- Branch: `feat/run-mcp-server-tokens` ([#22](https://github.com/applyinnovations/paperclip/pull/22))
- Upstream status: Not yet offered
- Disposition: keep-minimal

Allowlisted agents query xlab Grafana (logs and metrics) through a server proxy authenticated by the run JWT; the server holds the Keycloak client and refreshes its token, so access lasts exactly the run

The server re-reads the file when it changes (one `stat` per lookup) and keeps the last good list if an edit is invalid. Mount it from a ConfigMap with no name hash, so that a change to the allowlist takes effect without a rollout (APP-2261).

The token outlives identity provider restarts (APP-2929): it is renewed at half-life, on a timer once used, and kept while renewal fails (with a 15 min token, outages up to 390 s go unnoticed). Failed requests back off from 1 s to 10 s for timers and requests alike. A request with no usable token waits up to 90 s for the token endpoint, and the runtime MCP server carries `startupTimeoutSec` (120 s), which the Codex adapter writes as `startup_timeout_sec` so Codex waits that long.

Why `keep-minimal`: the patch has to add MCP servers to a run while the heartbeat builds it (`runtime-execution.ts`, next to `buildPaperclipRuntimeMcpServers`), and the proxy has to accept the run JWT on `/api/run-mcp/<name>`. The plugin SDK has neither a hook that adds MCP servers to a run nor run-JWT auth for plugin routes, so a plugin can't do this today. The logic lives in its own files (`server/src/services/run-mcp-servers.ts`, `server/src/routes/run-mcp.ts`). Core carries only the route mount, the startup check in `index.ts` and one call in the heartbeat. Re-check at each checkpoint: switch to `drop-on-upstream` if upstream connections can carry an operator-held OAuth client credential to an allowlisted agent, or to `decouple-plugin` if the SDK gains a run-MCP hook.

## Follow-up APP-2382: run-MCP servers at run start

A run started while the server was still in startup recovery got no run MCP servers and nothing recorded it, because the CLI drops a server it cannot reach at start and the API base URL (the Service) had no ready endpoint. Before the legacy adapter starts the CLI, the run's applicable servers are decided first. An applicable server that cannot be built fails the run at once: reason `api_url_unconfigured` (no `PAPERCLIP_API_URL`) or `run_token_unavailable` (no run JWT). Otherwise each server is probed at `GET /api/run-mcp/<name>/probe` with the run JWT (the proxy's checks plus the upstream token, without contacting upstream) for up to a minute. A server still unavailable fails the run before dispatch with `run_mcp_unavailable`, logs `run MCP unavailable at run start` with `runId`, `agentId` and `server`, and counts `paperclip_run_mcp_unavailable_total{server, reason}`. The failure uses the existing bounded bootstrap retry. Holding new dispatch until the server is Ready was considered and not done: the probe covers it without changing queue admission, and the infrastructure side is closed by `publishNotReadyAddresses` on the Service (deployments#788).

### Where it lives

- Fork files: `server/src/services/run-mcp-availability.ts` (applicability, prerequisites, probe, logging, counter, `RunMcpUnavailableError`; new), `server/src/routes/run-mcp.ts` (the probe route), and the standalone tests `server/src/__tests__/run-mcp-availability.test.ts` and `run-mcp-servers.test.ts`.
- `server/src/services/heartbeat/runtime-execution.ts`: the run-MCP block this patch already added there is now one awaited `resolveRunMcpServersAtRunStart(...)` call, with one import line changed.
- `server/src/services/heartbeat/run-completion.ts`: one `findRunMcpUnavailableError` line next to the equal `findRepositoryCatalogUnavailableError` line, one `?? runMcpUnavailable?.code` entry in the error-code chain, and one `||` entry in `interactionOwnsRetry`, plus the import.
- `heartbeat/retries.ts`, `legacy-execution-recovery.ts`, `recovery/service.ts`, `recovery/stranded-notice.ts`: one entry each in an existing list of pre-dispatch codes, plus an import.
- `process-metrics.ts`: one register call, one import and one doc line (extends `app-195-process-metrics.md`). `routes/openapi.ts`: the probe route registration and its auth level, which the OpenAPI coverage test requires for every route.
- Upstream test files: `heartbeat/runtime-execution.test.ts` gets one `vi.mock` of `configuredRunMcpServers` and one `describe` block of five cases appended after the existing cases; `heartbeat/run-completion.test.ts` gets one appended case and an import.

### Why keep-minimal and not a seam

- The run-MCP proxy is xlab-specific (operator-configured OAuth client credentials for in-cluster Grafana and Kubernetes MCP), so it is not offered upstream as is.
- The bounded bootstrap retry has no registration point for pre-dispatch error codes. Upstream names each one (`plugin_worker_unavailable`, `environment_provider_unavailable`, `repository_catalog_unavailable`) in these same lists, and the run-completion settlement finds each with its own `find…Error` line. Adding the code to those lists is the smallest change that reuses upstream's retry, settlement, recovery and stranded notice. A code registry would be a larger refactor of those hot paths; it is a candidate for an upstream PR, after which these entries collapse to one registration.
- The two regressions need the real execution and settlement boundaries with embedded Postgres. Those boundaries are only reachable through the file-local `fixture()` helpers in the two upstream test files, which are not exported. A standalone copy would duplicate about 50 lines of `HeartbeatRuntimeExecutionInput` wiring that changes with upstream. Logic tests stay in the standalone fork test files.
- Drop this follow-up together with the rest of the record. On an upstream checkpoint, a conflict in the lists is resolved by keeping both entries.

### Checkpoint `f91e05406d0c` (APP-1766)

- Upstream moved the transient pre-dispatch code list out of `heartbeat/retries.ts` into `TRANSIENT_WORKSPACE_PREPARATION_CODES` in `server/src/services/failed-preparation-retry.ts`, which `retries.ts` now re-exports. `run_mcp_unavailable` is one entry in that list and one in `failedPreparationOwnsBoundedRetry`'s accepted-interaction list (beside `workspace_storage_pending`), instead of the `retries.ts` function; the `retries.ts` interaction-continuation list keeps its one entry. That list is close to the registration point named above.
- `recovery/stranded-notice.ts`: the notice is reworded in upstream's new style (what happened, then what to press) next to upstream's rewritten entries.
- The proxy itself remains a candidate for a plugin route once the plugin SDK can serve run-JWT-authenticated proxies.
