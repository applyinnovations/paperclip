# Review stages can require a `Reviewed-SHA` (`requireReviewedSha` stage flag)

- Branch: `fix/APP-712-require-reviewed-sha` ([#129](https://github.com/applyinnovations/paperclip/pull/129))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic review gate; upstream f91e05406d0c has no reviewed-SHA code, so nothing supersedes it

A Code Reviewer could approve a review stage without naming the commit, and the GitHub gate only noticed after the issue was done and board-approved (APP-660, deployments#512). A review stage with `requireReviewedSha: true` now rejects an approval whose comment has no valid `Reviewed-SHA: <40 hex>` line with HTTP 422 `reviewed_sha_required`, before anything is recorded. The flag survives project defaults, company import/export and the board UI editor, and agents cannot drop it from an unsatisfied stage. Extends `app-43-execution-decision-event.md`. No schema change
