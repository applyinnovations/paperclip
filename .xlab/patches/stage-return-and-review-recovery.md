# Restore agent assignee on stage return and fix review-stage reconciliation deadlocks (APP-4274)

- Branch: `fix/APP-4274-stage-return-and-review-recovery`; `APP-7161-build-restore-in_review-when-retry-recovery-admits-a-pending-review-stage-run-paperclip`; APP-7475 follow-up ([#456](https://github.com/applyinnovations/paperclip/pull/456))
- Upstream status: Not yet offered; generic bug fixes, upstream candidate.
- Disposition: upstream-pr

Fixes two classes of execution liveness deadlocks in the server:

1. **Atomic assignee restoration when leaving a human approval stage back to `in_progress` / `todo`:**
   When a board user or board delegate moved an issue out of a pending human `approval` stage (or a completed/replaced stage carrying an agent `executionState.returnAssignee`) back to `in_progress` or `todo` via `PATCH /api/issues/:id`, `applyIssueExecutionPolicyTransition` cleared `executionState` without restoring `assigneeAgentId` or clearing `assigneeUserId`, stranding the issue on the human approver so no agent ever woke. `restoreAgentReturnAssigneePatch` in `issue-execution-return-assignee.ts` now atomically restores `assigneeAgentId` and clears `assigneeUserId` from `returnAssignee` (or the agent creator fallback when leaving a stage) unless the caller explicitly assigns a new agent, reassigns to a different user, or explicitly unassigns the issue.

2. **Review-stage and legacy reconciliation deadlocks:**
   - Active agent `review` stages (`status === "in_review"` with `executionState.status === "pending"`, `currentStageType === "review"`, and an agent `currentParticipant`) are no longer misclassified as `person_owned: "in_review"` in `fresh-continuation-fallback.ts` or invalidated on delivery in `heartbeat/queue.ts`, and blocked review stages with `previousStatus === "in_review"` restore back to `in_review`.
   - Explicit wake signals (agent comments, assignments, stage entries, and status changes) arriving on an issue held by `legacy_execution_requires_reconciliation` or a retryable failed run now invoke `continueFreshInTransaction(..., { explicitWake: true })` instead of being silently deferred, while continuing to respect human gates, workspace restore holds, hard person-owned failures (auth/billing/budget/config/permissions), unverified side-effecting writes, and the per-task hourly continuation cap.
   - Terminal `legacy` conversation-adapter runs without a local OS PID and with an expired controller lease no longer deadlock on `process_identity_missing` in `explicit-native-continuation.ts`, and `confirmUnidentifiedLocalRunnerStopped` accepts finished legacy runs without a recorded PID.
   - `POST /api/issues/:id/recovery-actions/resolve`, `validateExecutionReconciliation`, and `requestTaskRetry` now allow preserving a pending `in_review` governed stage (including when the blocked legacy run belonged to the prior implementer agent) instead of deadlocking between `sourceIssueStatus !== "todo"` and `recovery_governed_stage_pending`.

3. **Recovery retry restores a stalled pending review stage to `in_review` (APP-7161):**
   Stalled-review recovery (`execution_review_participant_recovery`) parks an issue `blocked` while its agent `review`/`approval` stage stays pending. A Board Retry (`resumeTaskRetry`) queued the reviewer's run but left the issue `blocked` (and `liftInterruptionBlock` hardcoded `todo`), so the reviewer's decision `PATCH` hit `409 native_run_status_reported_by_finish`, which only accepts a stage decision from `in_review`. `hasPendingAgentExecutionStage` (status-independent sibling of `isActiveAgentReviewStage`) identifies the pending agent stage participant; `restoreBlockedPendingStageForAdmittedRun` restores `in_review` under the issue lock when `enqueueWakeup` admits a retry/recovery run, with an idempotent backstop when `claimQueuedRun` claims a queued retry run. It fails closed on a declared `unblockDescriptor`, an open `blocks` dependency, a subtree pause, an execution blocker hold, a person-made block, or any non-participant/human stage; it resolves only stalled-review holds and logs `issue.updated` with `reasonCode: "review_stage_recovery_retry_restored"`. `liftInterruptionBlock`, fresh continuation, workspace-recovery fallback and the assigned-work sweep's live-run lift restore `in_review` instead of `todo`/`in_progress` for the same pending stage. The route guards (`409`, `422 reviewed_sha_required`, `403 execution_stage_removal_locked`) are unchanged.

4. **A former executor's fresh continuation swallowed the review-stage wake (APP-7475):**
   - `hasPendingFreshContinuation` coalesced every system wake on the task into any pending fresh continuation. After a worker's Done entered an agent review stage, a continuation still pending for the former executor skipped the reviewer's `execution_review_requested` wake, the stranded-issue sweep's re-dispatch and the continuation worker's own stage wake as `issue_continuation_pending`. The review sat until someone commented (APP-5800, APP-5801). In `heartbeat/queue.ts` a wake for the task's current agent execution-stage participant (`isActiveAgentExecutionStageParticipant`, review or approval) now coalesces only into a continuation returned to that same participant.
   - `issue-review-attention.ts` no longer reports an agent stage participant with no active run and no queued wake as `covered` once a 2-minute hand-off grace has passed. The review is `stalled` and still lists the participant. `review-path-recovery.ts` leaves that case to the execution review sweep instead of sending a path-lost wake.

## Footprint (`upstream-pr`)

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/issue-execution-return-assignee.ts` | fork seam | Holds `restoreAgentReturnAssigneePatch` so `issue-execution-policy.ts` changes stay minimal |
| `server/src/services/issue-execution-policy.ts` | upstream | Wires atomic agent `returnAssignee` restoration on stage exit/reopen and exports `isActiveAgentReviewStage`, `hasPendingAgentExecutionStage` and `isActiveAgentExecutionStageParticipant` |
| `server/src/services/interruption-block-release.ts` | upstream | `restoreBlockedPendingStageForAdmittedRun`, and `liftInterruptionBlock` restores `in_review` for a pending agent stage |
| `server/src/services/workspace-recovery-fallback.ts` | upstream | Releases an owned recovery block to `in_review` for a pending agent stage |
| `server/src/services/recovery/assigned-work-sweep.ts` | upstream | Lifts a block behind a live run to `in_review` for a pending agent stage |
| `server/src/services/fresh-continuation-fallback.ts` | upstream | Allows active agent review stages and explicit wake signals to settle retryable / read-only legacy holds; scopes `hasPendingFreshContinuation` to an owner |
| `server/src/services/heartbeat/queue.ts` | upstream | Preserves delivery for active agent review stages, routes explicit comment/assignment/stage wakes through fresh continuation, restores a recovery-blocked pending stage when a retry/recovery run is admitted or claimed, and keeps a former executor's continuation from coalescing the stage participant's wakes |
| `server/src/services/issue-review-attention.ts` | upstream | An idle agent stage participant past the hand-off grace is `stalled`, not `covered` |
| `server/src/services/recovery/review-path-recovery.ts` | upstream | Leaves an idle stage participant to the execution review sweep |
| `server/src/modules/wake-queue/adapters/postgres.ts` | upstream | Includes `executionState` on `issueAdmissionFields` so wake admission can detect active agent review stages |
| `server/src/services/explicit-native-continuation.ts` | upstream | Avoids `process_identity_missing` deadlock on terminal legacy runs without local PID and allows cross-agent legacy runs on active review stages |
| `server/src/services/native-local-process-stop.ts` | upstream | Allows board stop confirmation for terminal legacy runs without local PID |
| `server/src/services/execution-recovery-resolution.ts` | upstream | Allows `validateExecutionReconciliation` when the current assignee is the active pending stage participant |
| `server/src/services/task-retry.ts` | upstream | Allows `POST /retry` on active agent review stages blocked by a prior implementer's terminal legacy run |
| `server/src/routes/issues.ts` | upstream | Allows `POST /recovery-actions/resolve` to preserve `sourceIssueStatus: "in_review"` for pending governed stages |
| `server/src/__tests__/issue-execution-return-assignee.test.ts` | fork test file | Unit tests for atomic agent `returnAssignee` restoration and caller override preservation |
| `server/src/__tests__/stage-return-and-review-recovery.test.ts` | fork test file | Integration tests for review-stage continuation, explicit wake recovery, all five legacy reconciliation deadlocks, and retry/claim restoration of stalled review stages |
| `server/src/__tests__/issue-agent-mutation-ownership-routes.test.ts` | upstream test | Pins that a reviewer's stage decision is still refused while the task is `blocked` |
| `server/src/__tests__/execution-stage-review-wake-handoff.test.ts` | fork test file | Integration tests for the reviewer's stage wake and the sweep's re-dispatch past a former executor's pending continuation (APP-7475) |
