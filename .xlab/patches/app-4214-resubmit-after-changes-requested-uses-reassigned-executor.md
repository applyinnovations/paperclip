# Resubmit after changes_requested uses the reassigned executor (APP-4214)

- Branch: `APP-4214-paperclip-reassigning-after-changes_requested-keeps-stale-returnassignee-so-resubmit-hits-execution_stage_unrea` ([#322](https://github.com/applyinnovations/paperclip/pull/322))
- Upstream status: Not yet offered; generic bug fix, upstream candidate. Offer the two `returnAssignee` changes upstream as is (drop the APP-3503 comment reference).
- Disposition: keep-minimal

When an issue was reassigned after `changes_requested`, the stored
`executionState.returnAssignee` still named the previous executor. The resubmit
to `in_review` in `applyIssueExecutionStageTransition` resolved the executor as
`existingState.returnAssignee ?? currentAssignee ?? actor`, so the new assignee
never became the executor. When the previous executor was also the only
participant of a later stage (a Board user who submitted their own issue and is
also the Board approver), every resubmit failed with
`execution_stage_unreachable`, and only a Board policy edit could clear it
(APP-4210).

Now, when the stored state is `changes_requested` and the current assignee
differs from the stored `returnAssignee`, the current assignee becomes the
executor for participant exclusion, the reachability check and the saved
state. `buildStateWithCompletedStages` and `buildSkippedStageCompletedState`
prefer the resolved `returnAssignee` over `previous.returnAssignee`; every
existing caller passes the same value, so they behave as before. An executor
still cannot approve their own work. No schema or API change.

## Footprint (`keep-minimal`)

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/issue-execution-policy.ts` | upstream | The executor is a local inside the private `applyIssueExecutionStageTransition` and the two private state builders; no seam can change it without duplicating the start path |
| `server/src/__tests__/issue-execution-policy.test.ts` | upstream test file | Two regressions (reassigned resubmit reaches the Board stage; unreassigned Board executor still rejected), kept next to the upstream tests they extend so the change can be offered upstream with its tests |

Drop this patch when upstream resolves the executor from the current assignee
on resubmit after changes were requested.
