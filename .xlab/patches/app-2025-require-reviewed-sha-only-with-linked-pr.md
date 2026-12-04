# A `requireReviewedSha` review stage waives `Reviewed-SHA` when the issue has no linked pull request

- Branch: `APP-2025-paperclip-enforce-requirereviewedsha-only-when-an-issue-has-a-linked-pr-auto-skip-for-non-pr-doc-design-ops-iss`
- Upstream status: Not offered; depends on `app-712-require-reviewed-sha.md` and `app-1750-…-without-reviewed-sha-requir.md`, which are not upstream
- Disposition: keep-minimal

Extends `app-1750-build-paperclip-allow-non-pr-issues-rfcs-diagnoses-operational-tasks-to-pass-review-without-reviewed-sha-requir.md`. Project defaults put a `requireReviewedSha` review stage on every issue in a code project, so RFCs, design documents and operational tasks with no pull request still failed approval with 422 `reviewed_sha_required` unless the reviewer typed `Reviewed-Target: no-pr`. Reviewers missed it and looped on `changes_requested`, and the Board's Approve button in the Approvals queue had no way to add it (APP-1574).

The server now runs the APP-1750 linked-PR lookup for every approval of such an issue that has no valid `Reviewed-SHA`, and waives the line when the lookup finds nothing. `Reviewed-Target: no-pr` is still accepted, and is still rejected with `reason: "reviewed_target_no_pr_has_pull_request"` on an issue with a PR. The lookup stays fail-closed and now also counts the issue title, `pull_request` external object mentions, and issue-scoped plugin entities that look like pull requests (`paperclip-plugin-github` link records). If the PR list was never checked, the stage still requires the SHA. A PR-linked issue still needs a valid `Reviewed-SHA` exactly as before. The waived decision records no reviewed SHA, so it can never satisfy a PR merge gate. No schema change.

Applies to `PATCH /api/issues/:id` (decision or status `done`), the approving review comment, stage resolution on recovery, and `POST /api/approvals/:id/approve` (Board Approvals queue, which previously never ran the lookup). The UI has no client-side `Reviewed-SHA` gate; it only showed the server's 422, so no UI change was needed.

APP-2388 added regressions for the production report (an issue that named other PRs only as short `owner/repo#N` refs, with GitHub issue mentions and plugin entities, got 422 on `status: done`). The lookup already ignored those; production was running an image built before this patch merged. No code change.

## Footprint (`keep-minimal`)

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/reviewed-target-no-pr.ts` | fork-only (APP-1750) | `waivesReviewedShaWithoutPullRequest` replaces `acceptsReviewedTargetNoPr`; message hint updated |
| `server/src/services/issue-linked-pull-requests.ts` | fork-only (APP-1750) | Lookup runs for any SHA-less approval on a flagged policy; adds title, mentions and plugin entities |
| `server/src/services/execution-stage-approvals.ts` | fork-only (`unified-board-approvals.md`) | One `linkedPullRequests:` argument on the Board approve transition and one import |
| `server/src/services/issue-execution-policy.ts` | upstream | Renamed helper on APP-1750's existing fork import and condition; doc comment on the existing fork field |
| `server/src/routes/issues.ts` | upstream | Renamed helper on APP-1750's existing import and three call lines |
| `server/src/__tests__/reviewed-target-no-pr.test.ts`, `issue-execution-decision-events.test.ts`, `execution-stage-approvals.test.ts` | fork-only test files | Unit, route and Board-approval regressions |
