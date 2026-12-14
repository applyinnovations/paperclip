# The CTO may drop an unsatisfied `requireReviewedSha` review stage on an issue with no pull request, with a recorded reason

- Branch: `APP-3779-let-the-cto-drop-an-unsatisfied-sha-required-review-stage-on-an-issue-with-no-pr-with-a-recorded-reason`
- Upstream status: Not offered; depends on `app-712-require-reviewed-sha.md`, `app-2025-require-reviewed-sha-only-with-linked-pr.md` and the fork-only execution-policy guards, which are not upstream
- Disposition: keep-minimal

A non-code child (ops, incident, coordination) of a build issue inherits the project's SHA-flagged review stage. When a comment links someone else's PR, the APP-2025 no-PR waiver fails closed, and `assertAgentExecutionPolicyStagesNotRemoved` blocks every agent from removing the stage, so the issue is stranded (APP-2339).

An agent with `role = "cto"` in the issue's company may now remove unsatisfied stages in a PATCH only when every removed unsatisfied stage is a `review` stage with `requireReviewedSha: true`, the issue has no `pull_request` work product and no PR-shaped issue-scoped plugin entity (free-text PR URLs don't count), and the PATCH carries a non-empty `comment`. The waiver logs `issue.execution_policy_stage_waived` with the stage ids and comment id. A refusal keeps the 422 `execution_policy_stages_protected` and adds `reason`: `not_cto`, `stage_not_sha_review`, `reason_required` or `has_pull_request`. The rule runs at both the pre-check and the locked transaction. No schema change.

## Footprint (`keep-minimal`)

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/execution-policy-stage-waiver.ts` | fork-only | Every waiver condition |
| `server/src/services/issue-execution-policy-guards.ts` | fork-only | Optional `stageWaiver` input; one call; returns waived stage ids |
| `server/src/services/issue-linked-pull-requests.ts` | fork-only (APP-1750) | `findIssueAttachedPullRequests` shares the work-product and plugin-entity queries |
| `server/src/routes/issues.ts` | upstream | One import, `stageWaiver` on the two existing guard calls, one activity entry in the existing transaction |
| `server/src/__tests__/execution-policy-stage-waiver.test.ts` | fork-only test file | APP-2339 reproduction and refusals |

## Checkpoint `83655e086ff5` review (APP-5370)

Upstream `#17503` (`bfbe2e3a7f`, *fix(issues): refuse execution policy stage removal by non-board actors*) added an unconditional `403 { code: "execution_stage_removal_locked" }` guard at `server/src/routes/issues.ts:16454-16466` for any non-board `PATCH` that removes an existing stage ID. That guard executes before `assertAgentExecutionPolicyStagesNotRemoved` (`server/src/routes/issues.ts:16506`) and shadows this patch's CTO `stageWaiver`, while `app-3751` in-place `requireReviewedSha` relaxation (without removing stages) remains active. Keeping `keep-minimal` pending CTO and Security Watch decision on whether to drop `app-3779` in favor of upstream `#17503` + `app-3751` (tracked in APP-6451).
