# A final review approval closes an issue only after an explicit executor completion

- Branch: `APP-306-a-review-stage-approval-must-not-close-an-issue-whose-delivery-isn-t-done`
- Upstream status: Not yet offered; generic, upstream candidate

Approving the last review stage set the issue `done` (assigned to the reviewer) even when the executor had only asked for review with merge, rollout and verification still to do (APP-301), and with APP-107 putting a review stage on every issue, every multi-step issue would close at review. `executionState.completionRequested` now records whether the executor handed off with `done` or `in_review`; final approval of an `in_review` hand-off returns the issue to its executor in `in_progress` and wakes them. No schema change
