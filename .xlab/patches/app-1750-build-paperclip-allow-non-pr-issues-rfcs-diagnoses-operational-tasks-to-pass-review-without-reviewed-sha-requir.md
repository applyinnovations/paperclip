# A `requireReviewedSha` review stage accepts `Reviewed-Target: no-pr` on issues with no linked pull request

- Branch: `APP-1750-build-paperclip-allow-non-pr-issues-rfcs-diagnoses-operational-tasks-to-pass-review-without-reviewed_sha_requir` ([#208](https://github.com/applyinnovations/paperclip/pull/208))
- Upstream status: Not offered; depends on `app-712-require-reviewed-sha.md`, which is not upstream
- Disposition: keep-minimal

Extends `app-712-require-reviewed-sha.md`. Project defaults put a `requireReviewedSha` review stage on every issue, so an issue with no commit to name (an RFC, a diagnosis, an operational task) could never be approved. The reviewer got 422 `reviewed_sha_required`, agents could not drop the flag, and the issue stalled until the board stepped in. An approval may now carry the line `Reviewed-Target: no-pr` in place of `Reviewed-SHA`. The server accepts it only after checking that the issue has no linked pull request, which means:

- no `pull_request` work product, and
- no GitHub PR reference anywhere it looks: the description (stored, or patched in the same request), any comment, any recorded decision, or the approval comment itself.

PR references are matched fail-closed: scheme optional, host and path case-insensitive, `www.` allowed. If any PR is found, the server still answers 422 `reviewed_sha_required`, adding `reason: "reviewed_target_no_pr_has_pull_request"` and the `linkedPullRequests` it found. An approval with neither line was still rejected; since `app-2025-require-reviewed-sha-only-with-linked-pr.md` the server waives `Reviewed-SHA` on its own when the issue has no linked pull request, so the attestation is optional. The recorded decision has no reviewed SHA, so it can never satisfy a PR merge gate that compares the reviewed SHA with the PR head. No schema change.

## Footprint (`keep-minimal`)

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
