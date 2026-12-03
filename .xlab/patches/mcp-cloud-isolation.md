# Cloud-native MCP isolation and strict sandbox allowlist (`codex_local`, `claude_local`)

- Branch: `feat/mcp-cloud-isolation`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic MCP isolation

Prevents personal account connectors (`codex_apps` in ChatGPT/OpenAI and `claude.ai` connectors in Anthropic) and stray host MCP configs from loading in Paperclip-managed runs. `codex_local` always passes `-c features.apps=false`, writes `[features]\napps = false`, and strips unmanaged `[mcp_servers.*]` tables from managed `config.toml` so only Paperclip-allowlisted gateways remain; `claude_local` unconditionally injects `ENABLE_CLAUDEAI_MCP_SERVERS=false` and always passes `--mcp-config <path> --strict-mcp-config` even with zero allowlisted servers (`{"mcpServers":{}}`)
