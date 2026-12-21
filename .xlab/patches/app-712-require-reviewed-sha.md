# Review stages can require a `Reviewed-SHA` (`requireReviewedSha` stage flag)

- Branch: `fix/APP-712-require-reviewed-sha` ([#129](https://github.com/applyinnovations/paperclip/pull/129)); `APP-808-build-audited-reviewed-sha-attestation-for-completed-review-decisions-require-sha-on-review-approvals` ([#143](https://github.com/applyinnovations/paperclip/pull/143)); bridge allowlist: `APP-2041-allow-reviewed-sha-attestation-through-the-sandbox-callback-bridge` ([#221](https://github.com/applyinnovations/paperclip/pull/221)); `APP-1560-approval-gate-one-decision-approves-only-one-pr-when-an-issue-has-prs-in-several-repos` ([#186](https://github.com/applyinnovations/paperclip/pull/186)); `APP-1750-build-paperclip-allow-non-pr-issues-rfcs-diagnoses-operational-tasks-to-pass-review-without-reviewed_sha_requir` ([#208](https://github.com/applyinnovations/paperclip/pull/208)); `APP-2025-paperclip-enforce-requirereviewedsha-only-when-an-issue-has-a-linked-pr-auto-skip-for-non-pr-doc-design-ops-iss`; `APP-3751-let-a-manager-relax-requirereviewedsha-on-an-unsatisfied-review-stage-of-an-issue-with-no-pr` · [fix/APP-4644-reviewed-sha-sibling-denials](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3Afix%2FAPP-4644-reviewed-sha-sibling-denials)
- Upstream status: Not yet offered (whole family); upstream has no reviewed-SHA gate, so nothing supersedes it
- Disposition: decouple-plugin — Wave 2: the `requireReviewedSha` gate, its attestation, `reviewedShas`, the no-PR waiver and the manager relax are one fork-only feature whose remaining inline hunks sit in the hot upstream files `server/src/services/issue-execution-policy.ts` and `server/src/routes/issues.ts`. Collect them behind one approval-validator call (thin dedicated file, as `reviewed-target-no-pr.ts` and `issue-linked-pull-requests.ts` already are), and move the PR/SHA policy toward the GitHub plugin's `approval` check; offer the validator seam upstream
- Review-by: 2027-01-31

A Code Reviewer could approve a review stage without naming the commit, and the GitHub gate only noticed after the issue was done and board-approved (APP-660, deployments#512). A review stage with `requireReviewedSha: true` now rejects an approval whose comment has no valid `Reviewed-SHA: <40 hex>` line with HTTP 422 `reviewed_sha_required`, before anything is recorded. The flag survives project defaults, company import/export and the board UI editor, and agents cannot drop it from an unsatisfied stage. Extends `app-43-execution-decision-event.md`. No schema change

## Folded follow-up records

These records extended this change's own carried code and could not ship or drop without it, so they are one logical carried change (APP-6890). Their text is kept as it was; their branches and PRs are on the `Branch:` line above.

### Reviewed-SHA attestation on a recorded approval (`POST /api/issues/:id/execution-decisions/:decisionId/reviewed-sha`, `issue.execution_decision.amended`)

Folded from `app-808-build-audited-reviewed-sha-attestation-for-completed-review-decisions-require-sha-on-review-approvals.md` (APP-6890). Former upstream status: Not yet offered; generic, upstream candidate Former disposition: `keep-minimal`.

A review approval saved without a `Reviewed-SHA` line could never be corrected once its stages completed (APP-661, APP-824): a later comment records no decision and the GitHub gate stays pending. The decision's own actor (same agent or same user; no board override) can now attest a missing SHA once on an `approved` decision. The body, `createdAt` and stage state are kept; the attestation is its `issue.execution_decision_amended` activity row (who, when, run, comment), trusted only when written by the decision's own actor, and sent to plugins as `issue.execution_decision.amended`. `issue.execution_decision*` activity actions are now reserved: the board's generic `POST /companies/:id/activity` and plugin `ctx.activity.log` refuse them, which also stops either from faking a `recorded` event. Decisions report `reviewedShaSource` (`body` / `attestation`) and `reviewedShaAttestedAt`. No schema change

Sandboxed runs reach the route through the sandbox callback bridge: `POST` on `.../execution-decisions/:decisionId/reviewed-sha` is in `DEFAULT_SANDBOX_CALLBACK_BRIDGE_ROUTE_ALLOWLIST` (`packages/adapter-utils/src/sandbox-callback-bridge.ts`, APP-2041). Without it the bridge answered `403 Route not allowed` and no sandboxed reviewer could attest. Queue and HTTP/2 tests cover the exact POST and reject GET, PATCH and DELETE on the attestation, extra path segments, other subresources, POST to a decision and GET or POST to the collection.

### Every `Reviewed-SHA` line of a decision (`reviewedShas`)

Folded from `app-1560-reviewed-shas.md` (APP-6890). Former upstream status: Not yet offered; generic, upstream candidate Former disposition: `upstream-pr`.

One issue can have a PR in each of several repositories, and a reviewer approves them in one decision with one `Reviewed-SHA:` line per PR. Decisions reported only the last line (`reviewedSha`), so the GitHub approval gate approved one PR and every other PR needed its own full review and board cycle (APP-879). Decision events and `ctx.issues.listExecutionDecisions` now also carry `reviewedShas`: every valid line in order, without duplicates and ending with `reviewedSha` (`parseReviewedShas` in `@paperclipai/shared`); the one attested SHA; or `[]`. `reviewedSha` and `reviewed_sha_required` are unchanged. Extends `app-43-execution-decision-event.md` and `app-808-build-audited-reviewed-sha-attestation-for-completed-review-decisions-require-sha-on-review-approvals.md`. No schema change

### A `requireReviewedSha` review stage accepts `Reviewed-Target: no-pr` on issues with no linked pull request

Folded from `app-1750-build-paperclip-allow-non-pr-issues-rfcs-diagnoses-operational-tasks-to-pass-review-without-reviewed-sha-requir.md` (APP-6890). Former upstream status: Not offered; depends on `app-712-require-reviewed-sha.md`, which is not upstream Former disposition: `keep-minimal`.

Extends `app-712-require-reviewed-sha.md`. Project defaults put a `requireReviewedSha` review stage on every issue, so an issue with no commit to name (an RFC, a diagnosis, an operational task) could never be approved. The reviewer got 422 `reviewed_sha_required`, agents could not drop the flag, and the issue stalled until the board stepped in. An approval may now carry the line `Reviewed-Target: no-pr` in place of `Reviewed-SHA`. The server accepts it only after checking that the issue has no linked pull request, which means:

- no `pull_request` work product, and
- no GitHub PR reference anywhere it looks: the description (stored, or patched in the same request), any comment, any recorded decision, or the approval comment itself.

PR references are matched fail-closed: scheme optional, host and path case-insensitive, `www.` allowed. If any PR is found, the server still answers 422 `reviewed_sha_required`, adding `reason: "reviewed_target_no_pr_has_pull_request"` and the `linkedPullRequests` it found. An approval with neither line was still rejected; since `app-2025-require-reviewed-sha-only-with-linked-pr.md` the server waives `Reviewed-SHA` on its own when the issue has no linked pull request, so the attestation is optional. The recorded decision has no reviewed SHA, so it can never satisfy a PR merge gate that compares the reviewed SHA with the PR head. No schema change.

#### Footprint (`keep-minimal`)

The logic lives in new files. The change is fork-only because the `requireReviewedSha` gate it extends (APP-712) is fork-only, so it cannot be offered upstream on its own.

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/reviewed-target-no-pr.ts` | new | Attestation gate, error messages, PR reference matching |
| `server/src/services/issue-linked-pull-requests.ts` | new | DB lookup of the issue's linked PRs |
| `server/src/__tests__/reviewed-target-no-pr.test.ts` | new | Unit tests for the gate and the matcher; nothing added to upstream `issue-execution-policy.test.ts` |
| `server/src/__tests__/issue-execution-decision-events.test.ts` | fork-only test file | Route regressions (embedded Postgres) |
| `packages/shared/src/reviewed-sha.ts`, `reviewed-sha.test.ts` | fork-only (APP-712) | `parseReviewedTarget` sits next to `parseReviewedSha` |
| `packages/shared/src/index.ts` | upstream | Extends APP-712's existing fork export line |
| `server/src/services/issue-execution-policy.ts` | upstream | One import, an optional `linkedPullRequests` input field, one extra condition on APP-712's existing fork `requireReviewedSha` check, and an appended hint in its message. The transition is synchronous and DB-free, so the PR list has to be passed in. |
| `server/src/routes/issues.ts` | upstream | One import and one appended `linkedPullRequests:` argument on each of the three transition calls (resolve, PATCH, approving comment). Only the route has the transaction and the issue row to run the lookup. |

### A `requireReviewedSha` review stage waives `Reviewed-SHA` when the issue has no linked pull request

Folded from `app-2025-require-reviewed-sha-only-with-linked-pr.md` (APP-6890). Former upstream status: Not offered; depends on `app-712-require-reviewed-sha.md` and `app-1750-…-without-reviewed-sha-requir.md`, which are not upstream Former disposition: `keep-minimal`.

Extends `app-1750-build-paperclip-allow-non-pr-issues-rfcs-diagnoses-operational-tasks-to-pass-review-without-reviewed-sha-requir.md`. Project defaults put a `requireReviewedSha` review stage on every issue in a code project, so RFCs, design documents and operational tasks with no pull request still failed approval with 422 `reviewed_sha_required` unless the reviewer typed `Reviewed-Target: no-pr`. Reviewers missed it and looped on `changes_requested`, and the Board's Approve button in the Approvals queue had no way to add it (APP-1574).

The server now runs the APP-1750 linked-PR lookup for every approval of such an issue that has no valid `Reviewed-SHA`, and waives the line when the lookup finds nothing. `Reviewed-Target: no-pr` is still accepted, and is still rejected with `reason: "reviewed_target_no_pr_has_pull_request"` on an issue with a PR. The lookup stays fail-closed and now also counts the issue title, `pull_request` external object mentions, and issue-scoped plugin entities that look like pull requests (`paperclip-plugin-github` link records). If the PR list was never checked, the stage still requires the SHA. A PR-linked issue still needs a valid `Reviewed-SHA` exactly as before. The waived decision records no reviewed SHA, so it can never satisfy a PR merge gate. No schema change.

Applies to `PATCH /api/issues/:id` (decision or status `done`), the approving review comment, stage resolution on recovery, and `POST /api/approvals/:id/approve` (Board Approvals queue, which previously never ran the lookup). The UI has no client-side `Reviewed-SHA` gate; it only showed the server's 422, so no UI change was needed.

APP-2388 added regressions for the production report (an issue that named other PRs only as short `owner/repo#N` refs, with GitHub issue mentions and plugin entities, got 422 on `status: done`). The lookup already ignored those; production was running an image built before this patch merged. No code change.

#### Footprint (`keep-minimal`)

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/reviewed-target-no-pr.ts` | fork-only (APP-1750) | `waivesReviewedShaWithoutPullRequest` replaces `acceptsReviewedTargetNoPr`; message hint updated |
| `server/src/services/issue-linked-pull-requests.ts` | fork-only (APP-1750) | Lookup runs for any SHA-less approval on a flagged policy; adds title, mentions and plugin entities |
| `server/src/services/execution-stage-approvals.ts` | fork-only (`unified-board-approvals.md`) | One `linkedPullRequests:` argument on the Board approve transition and one import |
| `server/src/services/issue-execution-policy.ts` | upstream | Renamed helper on APP-1750's existing fork import and condition; doc comment on the existing fork field |
| `server/src/routes/issues.ts` | upstream | Renamed helper on APP-1750's existing import and three call lines |
| `server/src/__tests__/reviewed-target-no-pr.test.ts`, `issue-execution-decision-events.test.ts`, `execution-stage-approvals.test.ts` | fork-only test files | Unit, route and Board-approval regressions |

### A manager can relax `requireReviewedSha` on an unsatisfied review stage of an issue that owns no pull request

Folded from `app-3751-manager-relaxes-reviewed-sha.md` (APP-6890). Former upstream status: Not offered; depends on `app-712-require-reviewed-sha.md` and `app-2025-require-reviewed-sha-only-with-linked-pr.md`, which are not upstream Former disposition: `keep-minimal`.

Extends `app-2025-require-reviewed-sha-only-with-linked-pr.md`. That waiver fails closed on any GitHub PR URL in the issue's text, which stops an unpinned approval on a real PR build. An issue that only *mentions* a PR (APP-3571 verifies paperclip#298) can therefore never pass its SHA-flagged review stage, and agents cannot edit protected stages (`execution_policy_stages_protected`).

`assertAgentExecutionPolicyStagesNotRemoved` now has one audited exception. An agent `PATCH` of `executionPolicy` may turn `requireReviewedSha` off on unsatisfied stages when:

1. Nothing else about the stages changes: same stages in the same order, each with the same `id`, `type`, `approvalsNeeded` and participants. Otherwise `execution_policy_stages_protected` as before.
2. The actor is an agent above the assignee (or, with no agent assignee, the return assignee) in the chain of command, and is not the assignee, the return assignee or a participant in a relaxed stage. It also must not have implemented the issue earlier: the activity log must not record it as an assignee (before or after an update) or as the agent that checked the issue out, and none of its runs may have created a work product on the issue. Otherwise 422 `reviewed_sha_relax_not_manager`. Board and user edits are unchanged.
3. The issue owns no pull request: no `pull_request` work product, no pull-request external object mention other than one derived from its title, description, comments or documents, and no PR-like issue-scoped plugin entity. Otherwise 422 `reviewed_sha_relax_pr_owned`. PR URLs in the text do not count here.
4. The request's `comment` gives the reason. Otherwise 422 `reviewed_sha_relax_reason_required`.

The check runs again under the issue row lock. A relax writes `issue.execution_policy_reviewed_sha_relaxed` (actor, stage ids, reason) and keeps the execution state, so a `changes_requested` stage and its return assignee stay as they were. The reviewer then approves as on a plain review stage. No schema change.

#### Footprint (`keep-minimal`)

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/reviewed-sha-relax.ts` | fork-only | Relax detection, chain-of-command check, PR-ownership check, refusal codes |
| `server/src/services/issue-linked-pull-requests.ts` | fork-only (APP-1750) | Structured PR lookup shared by `findIssueLinkedPullRequests` and the new `findIssueOwnedPullRequests` |
| `server/src/services/issue-execution-policy-guards.ts` | upstream | Optional `reviewedShaRelax` input, the exception branch, return value and the protected-stages message |
| `server/src/routes/issues.ts` | upstream | Passes the relax request at both guard calls and logs the activity entry |
| `server/src/__tests__/reviewed-sha-relax-routes.test.ts` | fork-only test file | Unit and route regressions |
