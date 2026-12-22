# Keep native completion on the configured review stage, and let a run cancel its own superseded task

- Branch: `APP-6710-build-stage-aware-native-finish-rejection-and-http-409-guidance-for-configured-review-stages-paperclip`; `APP-7154-build-add-governed-cancelled-disposition-to-paperclip_finish-paperclip`
- Upstream status: Not yet offered
- Disposition: upstream-pr

An agent that counts PR review and merge as unfinished work can request a
separate confirmation and miss the configured reviewer. Native finish now
rejects that report with the same instructions as the execution-lock HTTP
409. A corrected done report still enters the existing stage. The reviewer
and any required commit SHA stay under the execution policy.

The generic fix covers stage participants and pull request deliverables.
The fork also checks the flag introduced by `app-712-require-reviewed-sha.md`.
Drop this patch when upstream covers both entry points and retain the flag
check only while the fork needs it.

## Governed cancelled disposition (APP-7154)

The same native finish path and execution-lock 409 now also cover a run
that should stop its task rather than complete it. It is folded here rather
than carried as its own record because the carried patch count is above its
ceiling.

A native run can stop its own task with `paperclip_finish`
`reportedWorkDisposition: "cancelled"` and `cancellation: { reason, evidence }`
instead of patching `status: "cancelled"` (which the server refuses for an
executing run). `native-cancel-guardrails.ts` refuses the cancellation, with a
stable `[<code>] <guidance>`, while the task has an open pull request, a live
approval or governed confirmation, open blocked dependents or children, an
active pause, or is not the run's own active task. The guardrails run in
completion feedback and again under the issue lock in the status committer.
A committed cancellation clears `executionState` and the monitor, keeps the
execution policy, withdraws approvals for closed or merged pull requests, and
writes one attributed audit comment and an activity entry. The change is
generic and suitable to offer upstream.
