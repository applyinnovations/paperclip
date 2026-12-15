# Governed cancelled disposition on paperclip_finish

- Branch: `APP-7154-build-add-governed-cancelled-disposition-to-paperclip_finish-paperclip`
- Upstream status: Not yet offered
- Disposition: upstream-pr
- Review-by: 2027-03-15
- Why-not-Layer-0: The finish tool's disposition enum, the runner's terminal validation, and native status arbitration live in the runner package and the server's native runtime; a plugin or config cannot add a status outcome or the locked guardrail re-check to the status committer.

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
