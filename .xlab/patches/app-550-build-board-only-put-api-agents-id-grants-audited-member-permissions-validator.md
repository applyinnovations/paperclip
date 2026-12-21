# Board API to set an agent's grants (`GET`/`PUT /api/agents/:id/grants`)

- Branch: `APP-550-build-board-only-put-api-agents-id-grants-audited-member-permissions-validator` ([#116](https://github.com/applyinnovations/paperclip/pull/116)); `APP-800-build-app-790-b-before-after-grants-in-permission-activity-assignment_grants_removed-event` ([#145](https://github.com/applyinnovations/paperclip/pull/145)); `APP-2738-route-patch-agent-permission-grants-through-the-audited-grant-path` ([#310](https://github.com/applyinnovations/paperclip/pull/310))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — one audited agent-grant write path (board `PUT`, upstream's `PATCH` routed through it, before/after audit and the grant lock); upstream's `PATCH /agents/:id/permission-grants` (#20323) does not supersede it. Any drop or replacement needs Security Watch and CTO sign-off
- Review-by: 2027-03-14

The board could not narrow an agent's grants: the member-permissions route refuses agent memberships and `PATCH /agents/:id/permissions` only toggles hiring, so the alerts-bridge agent (Alert Intake) could not be cut to a single `tasks:assign_scope` grant before its key was minted (APP-533, APP-58 condition 1). Board only (`agents:create` + `users:manage_permissions`), every agent gets 403 (CEO included); same body as member permissions; replaces the agent's grants in one transaction; audited as `agent.grants_updated` with previous and new keys and `before` / `after` summaries (`agent.assignment_grants_removed` on losing the last assignment grant). The previous-set read, replacement and audit run in one transaction under the per-agent grant lock (`changePrincipalGrantsAudited`), so overlapping PUTs never leave the union of two sets (APP-979)

## Folded follow-up records

These records extended this change's own carried code and could not ship or drop without it, so they are one logical carried change (APP-6890). Their text is kept as it was; their branches and PRs are on the `Branch:` line above.

### Permission activity records grants before and after; `agent.assignment_grants_removed`

Folded from `app-800-build-app-790-b-before-after-grants-in-permission-activity-assignment-grants-removed-event.md` (APP-6890). Former upstream status: Not yet offered; generic, upstream candidate Former disposition: `upstream-pr`.

Detection gap (APP-790, APP-550): `agent.permissions_updated` logged only booleans and `company_member.permissions_updated` only a grant count, so a scope-only change was invisible and nothing marked an agent losing its last assignment grant. Both entries now carry `details.before` / `details.after` (sorted permission keys and `tasks:assign` / `tasks:assign_scope` scope ids only), and an active agent going from an assignment grant to none writes `agent.assignment_grants_removed`. Shared helper in `server/src/lib/assignment-grant-audit.ts`. Grant writers in `services/access.ts` take a per-principal advisory lock, and the snapshots, write and audit entries run in one transaction (`changePrincipalGrantsAudited`, `setMemberPermissions` audit callback), so overlapping changes each record only their own before/after. Existing detail fields kept. No schema change

### PATCH agent permission grants use the audited grant path, keep scopes and match PUT's authority (`PATCH /api/agents/:id/permission-grants`)

Folded from `app-2738-route-patch-agent-permission-grants-through-the-audited-grant-path.md` (APP-6890). Former upstream status: Not yet offered; generic upstream bug fix (layer 2), to be offered against upstream `master` Former disposition: `upstream-pr`.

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
otherwise unchanged; it still never reactivates an inactive membership. Source decision: APP-2566 item 4.

#### Footprint

The fixed handler lives in a fork-owned router that `app.ts` mounts directly before upstream's
`agentPermissionGrantRoutes`. Express dispatches `PATCH /agents/:id/permission-grants` to the first matching handler,
so the seam answers every request and upstream's handler is never reached. Upstream's route file and its test file are
unchanged; upstream's own tests keep exercising upstream's handler.

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/audited-agent-permission-grant-routes.ts` | new | The audited PATCH handler (grant lock, kept scopes, PUT's authority, removal event) |
| `server/src/__tests__/audited-agent-permission-grant-routes.test.ts` | new | All coverage, with the seam mounted ahead of upstream's router as in `app.ts`: overlapping PATCH/PUT on the grant lock, scope kept on enable, PUT-equal authority (403 on PATCH and PUT), last-assignment removal event, plus upstream's original cases and a check that `app.ts` mounts the seam first. Nothing added to upstream's `agent-permission-grants.test.ts` |
| `server/src/app.ts` | upstream, keep-minimal | One import and one `api.use(auditedAgentPermissionGrantRoutes(db))` line before upstream's mount. Routers are mounted only in `createApp`, so this is the only place the seam can take the route. Both lines are additions; no upstream line changes |
| `server/src/routes/openapi.ts` | upstream, keep-minimal | One description string for this operation now states PUT's authority, scope keeping and the audit. The published API document is generated only from this registration, so the contract change cannot be described from a separate file |

On upstream intake: if upstream changes `PATCH /agents/:id/permission-grants`, compare it with the seam. Once upstream
takes the grant lock, keeps scopes and requires PUT's authority, delete the two files and the two `app.ts` lines, and
revert the `openapi.ts` description to upstream's.
