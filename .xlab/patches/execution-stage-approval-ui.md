# Issue page banner linking to the Board approval card, and Inbox approvals surfacing for pending human execution-policy stages (`ExecutionStageApprovalBanner`)

- Branch: `fix/execution-stage-approval-ui`, `APP-1355-…` ([#179](https://github.com/applyinnovations/paperclip/pull/179))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic; at checkpoint f91e05406d0c it was re-applied on upstream's rewritten sidebars, Coordinator cards and issue composer

Issues waiting on a human user in an `executionPolicy` `approval` or `review` stage need a decision recorded with a non-empty comment, but the Issue Detail UI had no way to make one (setting Status to `done` failed with HTTP 422). The issue page now shows a compact `ExecutionStageApprovalBanner` linking to `/approvals/issue-stage:<issueId>:<stageId>`, so Board decisions happen only on the Approvals card (the earlier inline `ExecutionStageDecisionCard` is removed, APP-1355). Issues awaiting human execution-stage approval/review are included in the Inbox `"approvals"` category filter. No schema change
