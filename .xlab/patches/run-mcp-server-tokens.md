# Run-scoped MCP servers (`PAPERCLIP_RUN_MCP_SERVERS_FILE`, `/api/run-mcp/<name>`)

- Branch: `feat/run-mcp-server-tokens` ([#22](https://github.com/applyinnovations/paperclip/pull/22))
- Upstream status: Not yet offered

Allowlisted agents query xlab Grafana (logs and metrics) through a server proxy authenticated by the run JWT; the server holds the Keycloak client and refreshes its token, so access lasts exactly the run

The token outlives identity provider restarts (APP-2929): it is renewed at half-life, on a timer once used, and kept while renewal fails (with a 15 min token, outages up to 390 s go unnoticed). Failed requests back off from 1 s to 10 s for timers and requests alike. A request with no usable token waits up to 90 s for the token endpoint, and the runtime MCP server carries `startupTimeoutSec` (120 s), which the Codex adapter writes as `startup_timeout_sec` so Codex waits that long.
