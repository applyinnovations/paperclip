# Run-scoped MCP servers (`PAPERCLIP_RUN_MCP_SERVERS_FILE`, `/api/run-mcp/<name>`)

- Branch: `feat/run-mcp-server-tokens` ([#22](https://github.com/applyinnovations/paperclip/pull/22))
- Upstream status: Not yet offered

Allowlisted agents query xlab Grafana (logs and metrics) through a server proxy authenticated by the run JWT; the server holds the Keycloak client and refreshes its token, so access lasts exactly the run

The server re-reads the file when it changes (one `stat` per lookup) and keeps the last good list if an edit is invalid. Mount it from a ConfigMap with no name hash, so that a change to the allowlist takes effect without a rollout (APP-2261).
