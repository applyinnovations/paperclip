# PATCH agent permission grants use the audited grant path, keep scopes and match PUT's authority (`PATCH /api/agents/:id/permission-grants`)

- Branch: `APP-2738-route-patch-agent-permission-grants-through-the-audited-grant-path`
- Upstream status: Not yet offered; generic upstream bug fix (layer 2), to be offered against upstream `master`
- Disposition: upstream-pr — generic fix to upstream's own route; drop it once upstream ships an equivalent

Upstream's single-grant PATCH (added by the checkpoint at f91e05406d0c) wrote grants in its own transaction, outside the
principal grant advisory lock that `PUT /agents/:id/grants` and `PATCH /agents/:id/permissions` take through
`accessService.changePrincipalGrantsAudited`, so an overlapping PUT could record a before/after that was not its own.
Enabling a key the agent already held rewrote the row with `scope = null`, silently widening a scoped grant to the whole
company. It required only `users:manage_permissions` where PUT also requires `agents:create`, and it never emitted
`agent.assignment_grants_removed` when an active agent lost its last assignment grant.

The route now runs inside `changePrincipalGrantsAudited` (grant lock first, then agent and membership row locks), checks
the same board-only `agents:create` + `users:manage_permissions` authority as PUT, leaves an already-held grant untouched
on enable (response and audit carry `scopeKept: true` when it is scoped), records `summarizeAssignmentGrants` before and
after in `agent.permission_grant_updated`, and emits `agent.assignment_grants_removed`. Request and response contract are
otherwise unchanged; it still never reactivates an inactive membership. Tests: `server/src/__tests__/agent-permission-grants.test.ts`.
Source decision: APP-2566 item 4.
