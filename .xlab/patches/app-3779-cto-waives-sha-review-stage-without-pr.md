# Execution-policy stage provenance, agent Board approval guard, and CTO stage waivers

- Branch: `APP-3779-let-the-cto-drop-an-unsatisfied-sha-required-review-stage-on-an-issue-with-no-pr-with-a-recorded-reason`, `APP-4682-guard-agent-added-board-approval-stages-and-let-the-cto-remove-misrouted-ones-deployments-1080`
- Upstream status: Not offered; depends on `app-712-require-reviewed-sha.md`, `app-2025-require-reviewed-sha-only-with-linked-pr.md` and the fork-only execution-policy guards, which are not upstream
- Disposition: keep-minimal

1. **APP-3779 (CTO SHA-review waiver):** A non-code child (ops, incident, coordination) of a build issue inherits the project's SHA-flagged review stage. When a comment links someone else's PR, the APP-2025 no-PR waiver fails closed, and `assertAgentExecutionPolicyStagesNotRemoved` blocks every agent from removing the stage, so the issue is stranded (APP-2339). An agent with `role = "cto"` in the issue's company may remove unsatisfied `review` stages with `requireReviewedSha: true` in a PATCH when the issue has no `pull_request` work product and no PR-shaped issue-scoped plugin entity (free-text PR URLs don't count), and the PATCH carries a non-empty `comment`.
2. **APP-4682 (stage provenance, agent Board approval guard, and CTO removal of misrouted agent-added Board stages):** Records server-side `addedBy: { type: "agent" | "user" | "plugin", id }` on newly added stages (stripping client-supplied values, preserving existing stages' `addedBy`, and leaving project-default / pre-existing stages without `addedBy`). Rejects agent create/PATCH requests that add a new Board `approval` stage (any `user` participant) with HTTP 422 `board_approval_stage_not_allowed` unless the stage carries `boardDecisionRef` pointing to an `approved` approval in the same company (unknown/foreign/unapproved returns HTTP 422 `invalid_board_decision_ref`). Plugin actors (`plugin-host-services.ts`), board users, and server-applied `defaultIssueExecutionPolicy` stages are unaffected. Extends the CTO waiver so the company CTO (`role = "cto"`) with a non-empty `comment` may also remove an unsatisfied Board `approval` stage where `addedBy.type === "agent"` and no `boardDecisionRef` is set, even when the issue has an attached pull request. Refusals keep HTTP 422 `execution_policy_stages_protected` with `reason`: `not_cto`, `stage_not_sha_review`, `stage_not_agent_added`, `reason_required`, or `has_pull_request`. Waivers log `issue.execution_policy_stage_waived` with `stageIds`, `stages` (`id`, `type`, `addedBy`), `commentId`, and `reason`. Both guards run at pre-check and under the locked transaction. No schema migration.

## Footprint (`keep-minimal`)

| File | Kind | Why it stays |
| --- | --- | --- |
| `packages/shared/src/types/issue.ts`, `packages/shared/src/types/index.ts`, `packages/shared/src/index.ts`, `packages/shared/src/validators/issue.ts` | upstream | Adds optional `addedBy` and `boardDecisionRef` stage fields and validator |
| `ui/src/lib/issue-execution-policy.ts` | upstream | Preserves `boardDecisionRef` on existing approval stage edits |
| `server/src/services/issue-execution-policy.ts` | upstream | Preserves `addedBy`/`boardDecisionRef` during normalization, protects `boardDecisionRef` in `stagePreserved`, and adds `isBoardApprovalStage` / `applyExecutionPolicyStageProvenance` |
| `server/src/services/execution-policy-stage-waiver.ts` | fork-only | Every CTO waiver condition (SHA review and agent-added Board approval) |
| `server/src/services/issue-execution-policy-guards.ts` | fork-only | `assertAgentBoardApprovalStagesAllowed` and `assertAgentExecutionPolicyStagesNotRemoved` with `stageWaiver` |
| `server/src/services/issue-linked-pull-requests.ts` | fork-only (APP-1750) | `findIssueAttachedPullRequests` shares the work-product and plugin-entity queries |
| `server/src/routes/issues.ts` | upstream | Provenance stamping and guard calls on create/PATCH and locked transaction; enriched waiver activity payload |
| `server/src/services/plugin-host-services.ts` | upstream | Stamps `addedBy: { type: "plugin", id: pluginId }` on plugin issue create/update |
| `docs/api/issues.md`, `docs/guides/execution-policy.md` | upstream | Documents `addedBy`, `boardDecisionRef`, 422 codes, and CTO stage removal |
| `server/src/__tests__/execution-policy-stage-waiver.test.ts` | fork-only test file | APP-2339 and APP-4682 guard, provenance, plugin, default-policy, and CTO waiver coverage |
