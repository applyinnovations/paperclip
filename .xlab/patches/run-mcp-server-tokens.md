# Run-scoped MCP servers (`PAPERCLIP_RUN_MCP_SERVERS_FILE`, `/api/run-mcp/<name>`)

- Branch: `feat/run-mcp-server-tokens` ([#22](https://github.com/applyinnovations/paperclip/pull/22))
- Upstream status: Not yet offered

Allowlisted agents query xlab Grafana (logs and metrics) through a server proxy authenticated by the run JWT; the server holds the Keycloak client and refreshes its token, so access lasts exactly the run

The server re-reads the file when its `stat` changes (APP-2265), so a list edit needs no rollout; the upstream token cache is keyed on name, token URL, client, secret file and scopes so a reloaded entry never reuses another's token.
