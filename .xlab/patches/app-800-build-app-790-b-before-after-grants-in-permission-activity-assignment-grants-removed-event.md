# Permission activity records grants before and after; `agent.assignment_grants_removed`

- Branch: `APP-800-build-app-790-b-before-after-grants-in-permission-activity-assignment_grants_removed-event` ([#145](https://github.com/applyinnovations/paperclip/pull/145))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic audit detail

Detection gap (APP-790, APP-550): `agent.permissions_updated` logged only booleans and `company_member.permissions_updated` only a grant count, so a scope-only change was invisible and nothing marked an agent losing its last assignment grant. Both entries now carry `details.before` / `details.after` (sorted permission keys and `tasks:assign` / `tasks:assign_scope` scope ids only), and an active agent going from an assignment grant to none writes `agent.assignment_grants_removed`. Shared helper in `server/src/lib/assignment-grant-audit.ts`. Grant writers in `services/access.ts` take a per-principal advisory lock, and the snapshots, write and audit entries run in one transaction (`changePrincipalGrantsAudited`, `setMemberPermissions` audit callback), so overlapping changes each record only their own before/after. Existing detail fields kept. No schema change
