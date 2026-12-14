# Board approval cards lead with the PR the review approved and link the Reviewed-SHA to that PR's commit

- Branch: `APP-2124-approvals-card-always-link-the-actual-target-pr-comments-shorthand-refs-reviewed-sha-and-make-commit-sha-clicka` ([#222](https://github.com/applyinnovations/paperclip/pull/222))
- Upstream status: Not yet offered; depends on `unified-board-approvals.md` (the stage-approval projection and card are fork code)
- Disposition: keep-minimal

Extends `unified-board-approvals.md`. On APP-1974 the card showed only background PRs from the issue description and left out the PR the Code Reviewer approved (`infrastructure#291`, cited in shorthand in the review and posted in a comment); the Reviewed-SHA was plain text. The pending-approval projection now orders `pullRequests` with the target first: the PR whose live head SHA matches the Reviewed-SHA, then PRs cited in the latest review (full URLs, `owner/repo#N`, and `repo#N` resolved against repos already known for the issue or the project's single GitHub owner; ambiguous names are skipped), then `pull_request` work products, then PR URLs in issue comments (newest first, at most 50 comments), and description PRs last. The UI picks `prs[0]` as the target unless a review-wrapper title or a head-SHA match says otherwise, renders the Reviewed-SHA as a new-tab link to `<pr>/commits/<sha>` (falling back to `https://github.com/<repo>/commit/<sha>`), and opens `Open issue` in a new tab. No schema or API contract change.

## Where it lives

- `server/src/services/execution-stage-approvals.ts`: `buildApprovalPullRequests`, `extractPullRequestRefsFromText` and the comment query, called from the existing projection in place of the description/review-only URL scan.
- `ui/src/lib/approval-board.ts`: `selectTargetPullRequest` ordering and new `reviewedCommitUrl`.
- `ui/src/components/ExecutionStageApprovalCard.tsx`: the Reviewed-SHA badge and `Open issue` link.
- Tests: new `server/src/__tests__/execution-stage-approval-pull-requests.test.ts`; one appended Postgres test in `execution-stage-approvals.test.ts` (needs that file's private seeding helpers); additions to `approval-board.test.ts` and `Approvals.test.tsx`.

## Why `keep-minimal`

Every line it changes is in the fork's own Board approval card and projection (`unified-board-approvals.md`), not in upstream code: the PR ordering has to sit in the projection that builds `pullRequests`, and the link in the card that renders it. There is no upstream function to keep a seam away from, and it cannot go upstream without that card.

Drop this record together with `unified-board-approvals.md` if upstream ships an equivalent Board approval card.
