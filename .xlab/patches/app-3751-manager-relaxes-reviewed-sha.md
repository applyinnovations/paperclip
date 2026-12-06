# A manager can relax `requireReviewedSha` on an unsatisfied review stage of an issue that owns no pull request

- Branch: `APP-3751-let-a-manager-relax-requirereviewedsha-on-an-unsatisfied-review-stage-of-an-issue-with-no-pr`
- Upstream status: Not offered; depends on `app-712-require-reviewed-sha.md` and `app-2025-require-reviewed-sha-only-with-linked-pr.md`, which are not upstream
- Disposition: keep-minimal

Extends `app-2025-require-reviewed-sha-only-with-linked-pr.md`. That waiver fails closed on any GitHub PR URL in the issue's text, which stops an unpinned approval on a real PR build. An issue that only *mentions* a PR (APP-3571 verifies paperclip#298) can therefore never pass its SHA-flagged review stage, and agents cannot edit protected stages (`execution_policy_stages_protected`).

`assertAgentExecutionPolicyStagesNotRemoved` now has one audited exception. An agent `PATCH` of `executionPolicy` may turn `requireReviewedSha` off on unsatisfied stages when:

1. Nothing else about the stages changes: same stages in the same order, each with the same `id`, `type`, `approvalsNeeded` and participants. Otherwise `execution_policy_stages_protected` as before.
2. The actor is an agent above the assignee (or, with no agent assignee, the return assignee) in the chain of command, and is not the assignee, the return assignee or a participant in a relaxed stage. It also must not have implemented the issue earlier: the activity log must not record it as an assignee (before or after an update) or as the agent that checked the issue out, and none of its runs may have created a work product on the issue. Otherwise 422 `reviewed_sha_relax_not_manager`. Board and user edits are unchanged.
3. The issue owns no pull request: no `pull_request` work product, no pull-request external object mention other than one derived from its title, description, comments or documents, and no PR-like issue-scoped plugin entity. Otherwise 422 `reviewed_sha_relax_pr_owned`. PR URLs in the text do not count here.
4. The request's `comment` gives the reason. Otherwise 422 `reviewed_sha_relax_reason_required`.

The check runs again under the issue row lock. A relax writes `issue.execution_policy_reviewed_sha_relaxed` (actor, stage ids, reason) and keeps the execution state, so a `changes_requested` stage and its return assignee stay as they were. The reviewer then approves as on a plain review stage. No schema change.

## Footprint (`keep-minimal`)

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/reviewed-sha-relax.ts` | fork-only | Relax detection, chain-of-command check, PR-ownership check, refusal codes |
| `server/src/services/issue-linked-pull-requests.ts` | fork-only (APP-1750) | Structured PR lookup shared by `findIssueLinkedPullRequests` and the new `findIssueOwnedPullRequests` |
| `server/src/services/issue-execution-policy-guards.ts` | upstream | Optional `reviewedShaRelax` input, the exception branch, return value and the protected-stages message |
| `server/src/routes/issues.ts` | upstream | Passes the relax request at both guard calls and logs the activity entry |
| `server/src/__tests__/reviewed-sha-relax-routes.test.ts` | fork-only test file | Unit and route regressions |
