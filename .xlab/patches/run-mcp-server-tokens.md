# Run-scoped MCP servers (`PAPERCLIP_RUN_MCP_SERVERS_FILE`, `/api/run-mcp/<name>`)

- Branch: `feat/run-mcp-server-tokens` ([#22](https://github.com/applyinnovations/paperclip/pull/22))
- Upstream status: Not yet offered
- Disposition: `keep-minimal` — the proxy is xlab-specific (an allowlist of agents reaching our Keycloak-protected Grafana and Kubernetes MCP gateways), and all of its logic, including the APP-2929 token cache, lives in fork-only files (`server/src/services/run-mcp-servers.ts`, `server/src/routes/run-mcp.ts` and their test). No upstream test file is edited; the Codex config test is in a new file, `codex-local/src/server/codex-home.startup-timeout.test.ts`

Allowlisted agents query xlab Grafana (logs and metrics) through a server proxy authenticated by the run JWT; the server holds the Keycloak client and refreshes its token, so access lasts exactly the run

The token outlives identity provider restarts (APP-2929): it is renewed at half-life, on a timer once used, and kept while renewal fails (with a 15 min token, outages up to 390 s go unnoticed). Failed requests back off from 1 s to 10 s for timers and requests alike. A request with no usable token waits up to 90 s for the token endpoint, and the runtime MCP server carries `startupTimeoutSec` (120 s), which the Codex adapter writes as `startup_timeout_sec` so Codex waits that long.

**Remaining inline lines in upstream files (APP-2929).** Codex reads an MCP server's startup timeout only from `startup_timeout_sec` in the config the adapter writes, and the adapter builds that config from the runtime MCP server list, so there is no seam outside these three places: one optional field `startupTimeoutSec` on `AdapterRuntimeMcpServer` (`packages/adapter-utils/src/types.ts`), the same field passed through in `codex-local/src/server/execute.ts` (one line), and on `ManagedCodexMcpGateway` plus one guarded `startup_timeout_sec` line in `buildManagedMcpBlock` (`codex-local/src/server/codex-home.ts`). The field is generic and unset by every upstream caller, so Codex's default is unchanged; it is a candidate to offer upstream on its own.
