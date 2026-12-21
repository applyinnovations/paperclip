# Allow recovery-action resolution (`POST /api/issues/:id/recovery-actions/resolve`) through sandbox callback bridge

- Branch: `APP-5774-build-allow-post-api-issues-id-recovery-actions-resolve-through-sandbox-callback-bridge`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: `keep-minimal` — single route rule in `DEFAULT_SANDBOX_CALLBACK_BRIDGE_ROUTE_ALLOWLIST`; cannot move into a plugin because the callback bridge allowlist is compiled into `@paperclipai/adapter-utils` before plugin hooks load
- Review-by: 2027-03-21
- Why-not-Layer-0: The sandbox callback bridge allowlist is enforced in `packages/adapter-utils/src/sandbox-callback-bridge.ts`; Layer 0 (plugins, deployments, container images) cannot admit a route through the bridge without an entry there, and no existing carried patch covers recovery-action resolution routes.

When Paperclip wakes a sandboxed agent to resolve an agent-owned recovery action,
`POST /api/issues/:id/recovery-actions/resolve` failed at the sandbox callback
bridge with HTTP 403 `Route not allowed` before reaching the server handler.
The server route (`server/src/routes/issues.ts`) already supports
`board_or_agent` callers and enforces `decideIssueAccess(req, existing, "issue:mutate")`,
`requireAgentRunId`, the cross-issue influence cap, and `assertBoard(req)` for
board-only outcomes and workspace/controller-stop operations.

Adding `{ method: "POST", path: /^\/api\/issues\/[^/]+\/recovery-actions\/resolve$/ }`
to `DEFAULT_SANDBOX_CALLBACK_BRIDGE_ROUTE_ALLOWLIST` admits that exact route on
both the queue and HTTP/2 transports while keeping other HTTP methods, trailing
path segments, and all board-only recovery subpaths (`confirm-owner-gone`,
`confirm-run-stopped`, `confirm-controller-stopped`,
`resume-workspace-finalization`, `retry-workspace-export`, `recover-workspace`,
`reconstruct-workspace`) denied at the bridge. Drop this patch once upstream
admits the same route.
