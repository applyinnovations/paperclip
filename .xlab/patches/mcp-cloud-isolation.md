# Cloud-native MCP isolation and strict sandbox allowlist (`codex_local`, `claude_local`)

- Branch: `feat/mcp-cloud-isolation`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic MCP isolation

Prevents personal account connectors (`codex_apps` in ChatGPT/OpenAI and `claude.ai` connectors in Anthropic) and stray host MCP configs from loading in Paperclip-managed runs. `codex_local` always passes `-c features.apps=false`, writes `[features]\napps = false`, and strips unmanaged `[mcp_servers.*]` tables from managed `config.toml` so only Paperclip-allowlisted gateways remain; `claude_local` unconditionally injects `ENABLE_CLAUDEAI_MCP_SERVERS=false` and always passes `--mcp-config <path> --strict-mcp-config` even with zero allowlisted servers (`{"mcpServers":{}}`)

Checkpoint f91e05406d0c (APP-1766): upstream's SSH host-auth mode (`spec.useHostAuth`) runs Codex in the remote user's own native `CODEX_HOME` and expects its `[mcp_servers.*]` entries to survive, with an overlapping managed gateway renamed `paperclip-<name>` (`execute.ssh-host-auth.test.ts`). `writeManagedCodexMcpConfig` now takes `preserveUnmanagedMcpServers`, set only for host-auth runs: that path keeps upstream's behaviour (config bytes untouched, overlap rename and warning). Paperclip-managed homes still strip unmanaged servers and write `[features] apps = false`; host-auth runs still get `-c features.apps=false` on the command line.
