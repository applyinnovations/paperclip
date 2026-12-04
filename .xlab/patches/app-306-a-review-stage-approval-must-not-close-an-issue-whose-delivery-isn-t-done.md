# A final review approval closes an issue only after an explicit executor completion

- Branch: `APP-306-a-review-stage-approval-must-not-close-an-issue-whose-delivery-isn-t-done`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic review-stage correctness fix

Approving the last review stage set the issue `done` (assigned to the reviewer) even when the executor had only asked for review with merge, rollout and verification still to do (APP-301), and with APP-107 putting a review stage on every issue, every multi-step issue would close at review. `executionState.completionRequested` now records whether the executor handed off with `done` or `in_review`; final approval of an `in_review` hand-off returns the issue to its executor in `in_progress` and wakes them. Upstream's `issue-stalled-review-decision-routes.test.ts` seeds an execution-policy signoff without `completionRequested`; it sets `completionRequested: true` so its `done` sign-off still closes the issue (APP-1240). No schema change

## Checkpoint `f91e05406d0c` (APP-1766)

Upstream added a guard so a native run that holds its task's execution cannot change the task status through PATCH. Its one exception, the active reviewer's final approval, records the decision and defers the `done` status to the run's `paperclip_finish` report. The exception assumes approval closes the task. With this patch it does so only when the executor asked for completion (`completionRequested: true`). Otherwise the approval hands the task back to the executor, which moves it away from the reviewer's run. That case gets the same refusal (`native_run_status_reported_by_finish`) as upstream's intermediate-stage approvals. Upstream's `issue-agent-mutation-ownership-routes.test.ts` review fixture sets `completionRequested: true`, and a fork case pins the hand-back refusal. A native-runtime reviewer therefore can't approve a review-only hand-off yet. That gap is tracked in APP-2925.
