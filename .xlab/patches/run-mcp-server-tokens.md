# Run-scoped MCP servers (`PAPERCLIP_RUN_MCP_SERVERS_FILE`, `/api/run-mcp/<name>`)

- Branch: `feat/run-mcp-server-tokens` ([#22](https://github.com/applyinnovations/paperclip/pull/22))
- Upstream status: Not yet offered
- Disposition: keep-minimal

Allowlisted agents query xlab Grafana (logs and metrics) through a server proxy authenticated by the run JWT; the server holds the Keycloak client and refreshes its token, so access lasts exactly the run

The server re-reads the file when it changes (one `stat` per lookup) and keeps the last good list if an edit is invalid. Mount it from a ConfigMap with no name hash, so that a change to the allowlist takes effect without a rollout (APP-2261).

Why `keep-minimal`: the patch has to add MCP servers to a run while the heartbeat builds it (`runtime-execution.ts`, next to `buildPaperclipRuntimeMcpServers`), and the proxy has to accept the run JWT on `/api/run-mcp/<name>`. The plugin SDK has neither a hook that adds MCP servers to a run nor run-JWT auth for plugin routes, so a plugin can't do this today. The logic lives in its own files (`server/src/services/run-mcp-servers.ts`, `server/src/routes/run-mcp.ts`). Core carries only the route mount, the startup check in `index.ts` and one call in the heartbeat. Re-check at each checkpoint: switch to `drop-on-upstream` if upstream connections can carry an operator-held OAuth client credential to an allowlisted agent, or to `decouple-plugin` if the SDK gains a run-MCP hook.
