# Run-scoped MCP servers (`PAPERCLIP_RUN_MCP_SERVERS_FILE`, `/api/run-mcp/<name>`)

- Branch: `feat/run-mcp-server-tokens` ([#22](https://github.com/applyinnovations/paperclip/pull/22))
- Upstream status: Not yet offered
- Disposition: keep-minimal

Allowlisted agents query xlab Grafana (logs and metrics) through a server proxy authenticated by the run JWT; the server holds the Keycloak client and refreshes its token, so access lasts exactly the run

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

## Follow-up APP-2929: tokens through identity provider restarts

The upstream token outlives identity provider restarts: it is renewed at half-life and kept while renewal fails (with a 15 min token, outages up to 390 s go unnoticed). Failed requests back off from 1 s to 10 s for deadlines and requests alike. Renewal and retries without a request are owed only to live runs that used the server: each is a named deadline on a `createWorkScheduler()` instance, cancelled when the run's terminal `heartbeat.run.status` event arrives, when a deadline finds none of the server's runs live (one primary-key read per tracked run), and on shutdown. With no live run the cache holds no deadline and makes no token or database request; the next request reactivates it. Sleep: the cache never keeps an idle instance awake; it does not wake stopped compute either, and needs not to, since a run in progress already holds the instance awake. A request with no usable token waits up to 90 s for the token endpoint, and the runtime MCP server carries `startupTimeoutSec` (120 s), which the Codex adapter writes as `startup_timeout_sec` so Codex waits that long.

Fork files: `server/src/services/run-mcp-servers.ts`, `server/src/routes/run-mcp.ts` and their test, and `codex-local/src/server/codex-home.startup-timeout.test.ts` (new); no upstream test file is edited. Remaining inline lines in upstream files: Codex reads an MCP server's startup timeout only from `startup_timeout_sec` in the config the adapter writes, and the adapter builds that config from the runtime MCP server list, so there is no seam outside these three places: one optional field `startupTimeoutSec` on `AdapterRuntimeMcpServer` (`packages/adapter-utils/src/types.ts`), the same field passed through in `codex-local/src/server/execute.ts` (one line), and on `ManagedCodexMcpGateway` plus one guarded `startup_timeout_sec` line in `buildManagedMcpBlock` (`codex-local/src/server/codex-home.ts`). The field is generic and unset by every upstream caller, so Codex's default is unchanged; it is a candidate to offer upstream on its own. `server/src/app.ts`: the route mount this patch already added there keeps the router in a `runMcp` constant, and `shutdownAppServices` gets one `runMcp.stop()` line beside the other service stops, so no deadline or event subscription outlives the app.
