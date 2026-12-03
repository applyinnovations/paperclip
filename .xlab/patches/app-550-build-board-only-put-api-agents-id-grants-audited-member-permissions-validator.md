# Board API to set an agent's grants (`GET`/`PUT /api/agents/:id/grants`)

- Branch: `APP-550-build-board-only-put-api-agents-id-grants-audited-member-permissions-validator` ([#116](https://github.com/applyinnovations/paperclip/pull/116))
- Upstream status: Not yet offered; generic, upstream candidate

The board could not narrow an agent's grants: the member-permissions route refuses agent memberships and `PATCH /agents/:id/permissions` only toggles hiring, so the alerts-bridge agent (Alert Intake) could not be cut to a single `tasks:assign_scope` grant before its key was minted (APP-533, APP-58 condition 1). Board only (`agents:create` + `users:manage_permissions`), every agent gets 403 (CEO included); same body as member permissions; replaces the agent's grants in one transaction; audited as `agent.grants_updated` with previous and new keys and `before` / `after` summaries (`agent.assignment_grants_removed` on losing the last assignment grant). The previous-set read, replacement and audit run in one transaction under the per-agent grant lock (`changePrincipalGrantsAudited`), so overlapping PUTs never leave the union of two sets (APP-979)
