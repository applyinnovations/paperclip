# Reject reviews that can never complete: executor is the only participant of a later stage (APP-428)

- Branch: `APP-428-execution-policy-a-review-whose-executor-is-also-the-only-approver-deadlocks-after-the-reviewer-approves` ([#169](https://github.com/applyinnovations/paperclip/pull/169))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic deadlock fix

A review whose `returnAssignee` (the executor) is the only participant of a later stage deadlocked after the reviewer approved: every approval failed with `No eligible approval participant`, agents re-pended the same state, and recovery blamed the reviewer runtime. Starting a review (`in_review` / `done`) and every caller-triggered re-pend (drift repair, membership repair, board assignee override) now reject up front with HTTP 422 `execution_stage_unreachable`, naming the stage, reason and fix; the older "No eligible … participant" 422s carry the same cause; the stranded-review recovery notice says "Review can never complete" and names the stage. Separation of duties and self-review auto-skip on `done` are unchanged; board status overrides that dissolve the review still work. No schema change
