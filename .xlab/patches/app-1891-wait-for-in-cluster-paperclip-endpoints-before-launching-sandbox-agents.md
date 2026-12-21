# Sandbox agent runs wait for the Paperclip MCP and broker endpoints before launching the agent CLI

- Branch: `APP-1891-paperclip-dispatches-agent-runs-before-the-server-is-ready-so-runs-start-with-every-in-cluster-mcp-refused` ([#218](https://github.com/applyinnovations/paperclip/pull/218)); `feat/APP-3731-log-and-count-runtime-endpoint-unreachable`
- Upstream status: Not yet offered; generic, upstream candidate (to offer once it has run in production)
- Disposition: upstream-pr — generic sandbox endpoint readiness wait and its `runtime_endpoint_unreachable` failure logging; in production since 2026-12-02, offer as one upstream PR
- Review-by: 2027-03-14

A sandbox reaches the Paperclip-managed MCP servers and the GitHub broker through the server's network address. While the server is starting or restarting, that address can refuse connections (on Kubernetes, the Service has no Ready endpoint). Claude Code and Codex connect MCP servers only at session start and never reconnect. A run launched in that window therefore went its whole session without those tools, and nothing showed it (incident APP-1856, 2026-12-02). Before the first agent attempt on a sandbox target, `claude-local` (CLI engine) and `codex-local` now wait inside the sandbox until every MCP and broker `host:port` accepts a TCP connection. The wait is bounded at 300s. If an endpoint never accepts, the run fails with `runtime_endpoint_unreachable` and lists that endpoint. The probe makes a direct TCP connect: it clears inherited proxy variables and runs curl with `--noproxy '*'`, so a proxy answering for a refused endpoint cannot make it look ready. curl runs with `-q`, so a `.curlrc` cannot change it, and counts an endpoint as ready only when it reports a completed TCP connect (non-zero connect time and the peer address), even if the endpoint is then slow to answer; a curl failure without that evidence falls through to node, bash `/dev/tcp` or nc, and never reports ready. If the probe itself cannot run (sandbox exec error or unexpected exit), it is retried within the same 300s bound; if reachability still cannot be established, or the sandbox has none of curl, node, bash or nc, the run fails the same visible way rather than launching unchecked. Local, SSH and loopback-bridge endpoints are not probed.

**Where it lives.** The behaviour is in a new file, `packages/adapter-utils/src/sandbox-endpoint-readiness.ts`, tested in `sandbox-endpoint-readiness.test.ts`. The adapter-level checks that the agent is not launched after a failed wait are in new files, `claude-local/src/server/execute.endpoint-wait.test.ts` and `codex-local/src/server/execute.endpoint-wait.test.ts`. No upstream test file is edited.

**Remaining inline lines.** In both `claude-local/src/server/execute.ts` and `codex-local/src/server/execute.ts`, there is one import and one block before the first `runAttempt`: call the wait, and return `sandboxEndpointWaitFailure(...)` when it is not null. Only the adapter knows its MCP server list and the moment just before the agent CLI launches.

Not covered: the Claude ACP engine and acpx-engine agents (follow-up APP-2060).

## Folded follow-up records

These records extended this change's own carried code and could not ship or drop without it, so they are one logical carried change (APP-6890). Their text is kept as it was; their branches and PRs are on the `Branch:` line above.

### Log and count runtime_endpoint_unreachable run failures on settlement (APP-3731)

Folded from `app-3731-log-and-count-runtime-endpoint-unreachable.md` (APP-6890). Former upstream status: Not yet offered; generic, upstream candidate (extends `app-1891-wait-for-in-cluster-paperclip-endpoints-before-launching-sandbox-agents.md`) Former disposition: `keep-minimal`.

When a sandbox run fails with `errorCode: runtime_endpoint_unreachable` (produced by `sandboxEndpointWaitFailure` in `packages/adapter-utils/src/sandbox-endpoint-readiness.ts`), `run-completion.ts` previously emitted no server log line (only `GENERIC_RUN_FAILURE_CODES` log `"heartbeat run failed"`) and `paperclip_runs_total` has no error-code label. Runs with no issue were therefore invisible to alerting.

Adds `server/src/services/sandbox-endpoint-unreachable.ts` and wires it into `server/src/services/heartbeat/run-completion.ts` (one import and one call after `setRunStatusIfRunning` settles the run) and `server/src/process-metrics.ts`:

- Emits one structured `logger.warn` line with message `"run sandbox endpoints unreachable"` and fields `{ runId, agentId, companyId, issueId?, errorCode: "runtime_endpoint_unreachable", endpointCheck, unreachableEndpoints, probeFailure? }`, validating `unreachableEndpoints` as strict `host:port` values with no URLs or credentials.
- Exports Prometheus counter `paperclip_run_sandbox_endpoint_unreachable_total{endpoint_check}` on the opt-in `/metrics` endpoint with closed label values (`unreachable`, `probe_failed`, `unknown`).

Tested in `server/src/services/sandbox-endpoint-unreachable.test.ts` (unit + `createProcessMetricsRegistry()` + `createHeartbeatRunCompletion()` integration tests). No upstream test file is edited.
