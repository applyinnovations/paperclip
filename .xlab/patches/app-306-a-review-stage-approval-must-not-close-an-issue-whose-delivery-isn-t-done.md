# A final review approval closes an issue only after an explicit executor completion

- Branch: `APP-306-a-review-stage-approval-must-not-close-an-issue-whose-delivery-isn-t-done`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic review-stage correctness fix

Approving the last review stage set the issue `done` (assigned to the reviewer) even when the executor had only asked for review with merge, rollout and verification still to do (APP-301), and with APP-107 putting a review stage on every issue, every multi-step issue would close at review. `executionState.completionRequested` now records whether the executor handed off with `done` or `in_review`; final approval of an `in_review` hand-off returns the issue to its executor in `in_progress` and wakes them. Upstream's `issue-stalled-review-decision-routes.test.ts` seeds an execution-policy signoff without `completionRequested`; it sets `completionRequested: true` so its `done` sign-off still closes the issue (APP-1240). No schema change
