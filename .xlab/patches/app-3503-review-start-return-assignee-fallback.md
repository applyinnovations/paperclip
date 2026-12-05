# Review started on an unassigned issue records the submitter as return assignee (APP-3503)

- Branch: `APP-3503-build-review-start-with-no-assignee-leaves-returnassignee-null-so-changes-can-t-be-requested` ([#297](https://github.com/applyinnovations/paperclip/pull/297))
- Upstream status: Not yet offered; generic bug fix, upstream candidate. Offer the start-path fallback upstream as is.
- Disposition: keep-minimal

The workflow-start path in `applyIssueExecutionStageTransition`
(`server/src/services/issue-execution-policy.ts`) computed
`returnAssignee = existingState?.returnAssignee ?? currentAssignee`. It had no
`?? actor` fallback, unlike every other pending-state path. When an unassigned
issue moved to `in_review` (a board user submitting their own PR issue), the
stage stored `returnAssignee: null`. The reviewer's request for changes then
failed with 422 `This execution stage has no return assignee` until a board
override (APP-3472 / #290, repaired by APP-3495). The start path now falls back
to the submitting actor. Upstream code already passes that same
`returnAssignee` to participant exclusion, `canAutoSkipPendingStage` and
`assertLaterStagesReachable`, so they use the submitter too.

Repair for stages already stuck with a null return assignee: a reviewer's
`request_changes` falls back to the issue creator (`createdByUserId`, then
`createdByAgentId`) and saves it as the return assignee. It still returns 422
when the issue has no creator. No schema or API change.

## Where it lives

- `server/src/services/issue-execution-return-assignee.ts` (new file): the
  creator fallback (`issueCreatorPrincipal`) and the state repair
  (`withChangesReturnAssignee`).
- `server/src/__tests__/issue-execution-return-assignee.test.ts` (new file):
  all APP-3503 tests. The upstream `issue-execution-policy.test.ts` is not
  changed.
- `server/src/services/issue-execution-policy.ts`: one import; `?? actor`
  appended to the start-path `returnAssignee` line; in the request-changes
  branch, one call to `withChangesReturnAssignee` replaces the null check,
  and the five following reads use its result instead of `existingState`.

## Why keep-minimal and not a seam

Both fixes change local values inside `applyIssueExecutionStageTransition`, a
private function with no hook or extension point:

- Start path: `returnAssignee` is a local that the same function then passes
  to participant selection, auto-skip, `assertLaterStagesReachable` and
  `buildPendingStagePatch`. A wrapper outside the function cannot change it
  without duplicating the whole start path. `?? actor` on the existing line is
  the smallest edit.
- Request-changes path: the 422 check and the five reads that follow
  (round count, escalation state, escalation return assignee, the
  `in_progress` assignee and the changes-requested state) all use
  `existingState` in one branch of the same function. Repairing the state
  before the function runs would also change approve, monitor and comment
  paths, and would persist a return assignee on transitions that never need
  one. So the branch calls the seam once and uses its result. The logic
  itself lives in the new file.
- Tests: the new tests call only the exported
  `applyIssueExecutionPolicyTransition` and the seam helpers, so they live in
  a new fork-owned test file, not in upstream's test file.

Drop the start-path line when upstream adds an actor fallback on workflow
start. Drop the request-changes repair and the seam file when no stored stage
can still have a null return assignee (all stages started before this release
have finished), or when upstream ships its own repair.
