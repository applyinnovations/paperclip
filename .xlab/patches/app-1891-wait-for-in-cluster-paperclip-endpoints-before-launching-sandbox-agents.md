# Sandbox agent runs wait for the Paperclip MCP and broker endpoints before launching the agent CLI

- Branch: `APP-1891-paperclip-dispatches-agent-runs-before-the-server-is-ready-so-runs-start-with-every-in-cluster-mcp-refused` ([#218](https://github.com/applyinnovations/paperclip/pull/218))
- Upstream status: Not yet offered; generic, upstream candidate (to offer once it has run in production)
- Disposition: keep-minimal

A sandbox reaches the Paperclip-managed MCP servers and the GitHub broker through the server's network address. While the server is starting or restarting, that address can refuse connections (on Kubernetes, the Service has no Ready endpoint). Claude Code and Codex connect MCP servers only at session start and never reconnect. A run launched in that window therefore went its whole session without those tools, and nothing showed it (incident APP-1856, 2026-12-02). Before the first agent attempt on a sandbox target, `claude-local` (CLI engine) and `codex-local` now wait inside the sandbox until every MCP and broker `host:port` accepts a TCP connection. The wait is bounded at 300s. If an endpoint never accepts, the run fails with `runtime_endpoint_unreachable` and lists that endpoint. The probe makes a direct TCP connect: it clears inherited proxy variables and runs curl with `--noproxy '*'`, so a proxy answering for a refused endpoint cannot make it look ready. If the probe itself cannot run (sandbox exec error or unexpected exit), it is retried within the same 300s bound; if reachability still cannot be established, or the sandbox has none of curl, node, bash or nc, the run fails the same visible way rather than launching unchecked. Local, SSH and loopback-bridge endpoints are not probed.

**Where it lives.** The behaviour is in a new file, `packages/adapter-utils/src/sandbox-endpoint-readiness.ts`, tested in `sandbox-endpoint-readiness.test.ts`. The adapter-level checks that the agent is not launched after a failed wait are in new files, `claude-local/src/server/execute.endpoint-wait.test.ts` and `codex-local/src/server/execute.endpoint-wait.test.ts`. No upstream test file is edited.

**Remaining inline lines.** In both `claude-local/src/server/execute.ts` and `codex-local/src/server/execute.ts`, there is one import and one block before the first `runAttempt`: call the wait, and return `sandboxEndpointWaitFailure(...)` when it is not null. Only the adapter knows its MCP server list and the moment just before the agent CLI launches.

Not covered: the Claude ACP engine and acpx-engine agents (follow-up APP-2060).
