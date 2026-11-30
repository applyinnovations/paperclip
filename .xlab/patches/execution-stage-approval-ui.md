# Issue UI decision card and Inbox approvals surfacing for pending human execution-policy stages (`ExecutionStageDecisionCard`)

- Branch: `fix/execution-stage-approval-ui`
- Upstream status: Not yet offered; generic, upstream candidate

Issues waiting on a human user in an `executionPolicy` `approval` or `review` stage require a single `PATCH /api/issues/:id` carrying both `status` and a non-empty `comment`, but the Issue Detail UI had no Approve / Request changes controls (setting Status to `done` failed with HTTP 422, and commenting alone did not advance the stage). Adds `ExecutionStageDecisionCard` above the thread composer (in both chat and classic views) when the current user is the pending stage participant, and includes issues awaiting human execution-stage approval/review in the Inbox `"approvals"` category filter. No schema change
