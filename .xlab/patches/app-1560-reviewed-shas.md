# Every `Reviewed-SHA` line of a decision (`reviewedShas`)

- Branch: `APP-1560-approval-gate-one-decision-approves-only-one-pr-when-an-issue-has-prs-in-several-repos` ([#186](https://github.com/applyinnovations/paperclip/pull/186))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

One issue can have a PR in each of several repositories, and a reviewer approves them in one decision with one `Reviewed-SHA:` line per PR. Decisions reported only the last line (`reviewedSha`), so the GitHub approval gate approved one PR and every other PR needed its own full review and board cycle (APP-879). Decision events and `ctx.issues.listExecutionDecisions` now also carry `reviewedShas`: every valid line in order, without duplicates and ending with `reviewedSha` (`parseReviewedShas` in `@paperclipai/shared`); the one attested SHA; or `[]`. `reviewedSha` and `reviewed_sha_required` are unchanged. Extends `app-43-execution-decision-event.md` and `app-808-build-audited-reviewed-sha-attestation-for-completed-review-decisions-require-sha-on-review-approvals.md`. No schema change
