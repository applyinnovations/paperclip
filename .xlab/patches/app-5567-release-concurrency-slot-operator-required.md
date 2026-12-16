# Release `maxConcurrentRuns` slot during `operator_required` workspace-owner recovery (APP-5567)

- Branch: `APP-5567-build-release-maxconcurrentruns-slot-when-a-run-enters-operator_required-recovery`
- Upstream status: Not yet offered; generic upstream concurrency bug fix, to be offered upstream after merge
- Disposition: upstream-pr
- Review-by: 2027-03-15
- Why-not-Layer-0: Concurrency-slot admission, queue-line projection, liveness redrive, and workspace-owner recovery notification live in core Paperclip server SQL predicates and cannot be overridden from a plugin or deployment config.

When a native run enters `native_workspace_finalization_owner_unverified` (`workspaceOwnerRecovery.state = 'operator_required'`, `workspaceOwnerStop IS NULL`), its `heartbeat_runs` row remains `status = 'running'` to keep the held issue fenced against duplicate turns. Previously, all concurrency-slot counters treated that waiting row as occupying one of the agent's `maxConcurrentRuns` slots, freezing unrelated queued issues for that agent until an operator confirmed the stop.

Fix:
- Added a shared SQL predicate `runOccupiesConcurrencySlotSql()` in `server/src/services/heartbeat/run-slot-admission.ts` that excludes `heartbeat_runs` rows with an active/escalated (`resolved_at IS NULL`, `status IN ('active', 'escalated')`) `issue_recovery_actions` row matching the run with `workspaceOwnerRecovery.state = 'operator_required'` and `workspaceOwnerStop IS NULL`.
- Wired `runOccupiesConcurrencySlotSql()` into `assertAgentRunSlotFree`, `countRunningRunsForAgent` (`server/src/services/heartbeat/queue.ts`), `agentQueueLinesForRuns` (`server/src/services/heartbeat/queued-run-line.ts`), preloaded `executionProjectionsForRuns` (`server/src/services/execution-projection.ts`), and `undispatchedQueuedRunPageQuery` (`server/src/services/queued-run-dispatch-liveness.ts`).
- Updated `requireStopVerification` in `server/src/services/native-runtime/native-workspace-finalization-ownership.ts` to register `notifyQueuedRunDispatch` inside the transaction whenever creating a new `operator_required` recovery action or transitioning an existing action back to `operator_required` (staying quiet on idempotent rechecks).
- Extended Postgres integration tests in `server/src/services/heartbeat/queue.test.ts`, `server/src/services/execution-projection-agent-queue.test.ts`, and `server/src/services/native-runtime/native-workspace-finalizer.test.ts`.
