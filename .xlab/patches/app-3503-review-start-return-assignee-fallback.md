# Review started on an unassigned issue records the submitter as return assignee (APP-3503)

- Branch: `APP-3503-build-review-start-with-no-assignee-leaves-returnassignee-null-so-changes-can-t-be-requested` ([#297](https://github.com/applyinnovations/paperclip/pull/297))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

The workflow-start path in `applyIssueExecutionPolicyTransition`
(`server/src/services/issue-execution-policy.ts`) computed
`returnAssignee = existingState?.returnAssignee ?? currentAssignee`, with no
`?? actor` fallback unlike every other pending-state path. Moving an
unassigned issue to `in_review` (a board user submitting their own PR issue)
therefore stored `returnAssignee: null`, and the reviewer's request for
changes failed with 422 `This execution stage has no return assignee` until
a board override (APP-3472 / #290, repaired by APP-3495). The start path now
falls back to the submitting actor. That actor is also excluded from
participant selection, used by `canAutoSkipPendingStage` and checked by
`assertLaterStagesReachable`.

Repair for stages already stuck with a null return assignee: a reviewer's
`request_changes` falls back to the issue creator (`createdByUserId`, then
`createdByAgentId`) and saves it as the return assignee. It still returns
422 when the issue has no creator. Both changes are one-line fallbacks in
the existing functions, with no seam, because they fix a bug rather than add
behaviour. No schema change.
