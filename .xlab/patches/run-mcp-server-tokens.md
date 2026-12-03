# Run-scoped MCP servers (`PAPERCLIP_RUN_MCP_SERVERS_FILE`, `/api/run-mcp/<name>`)

- Branch: `feat/run-mcp-server-tokens` ([#22](https://github.com/applyinnovations/paperclip/pull/22))
- Upstream status: Not yet offered
- Disposition: decouple-plugin — the proxy and its client token are a candidate for a plugin route once the plugin SDK can serve run-JWT-authenticated proxies; until then it stays in its own files with one route registration

Allowlisted agents query xlab Grafana (logs and metrics) through a server proxy authenticated by the run JWT; the server holds the Keycloak client and refreshes its token, so access lasts exactly the run
