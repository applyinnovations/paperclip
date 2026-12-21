# Bound `workspace_lock_lease_lost:hold_deadline` finalization retries and release concurrency slot (APP-7331)

- Branch: `APP-7331-build-bound-workspace_lock_lease_lost-hold_deadline-finalization-retries-and-release-agent-slot-after-maxattemp`
- Upstream status: Not yet offered; generic upstream recovery bug fix, to be offered upstream after merge
- Disposition: upstream-pr
- Review-by: 2027-03-15
- Why-not-Layer-0: Workspace finalization lock lease ownership, retry exhaustion accounting, and live-heartbeat deferral live in core Paperclip server finalization services and cannot be overridden from a plugin or deployment config.

When post-turn native workspace finalization (`workspace_finalize`) exceeds the 300s `workspace_lock_lease_lost:hold_deadline` hold cap (`withBoundedLockLease` in `server/src/services/native-runtime/native-workspace-lock-keepalive.ts`), `withNativeWorkspaceFinalizationOwnership` closed the dedicated lock connection and threw `NativeWorkspaceFinalizationOwnershipLostError` / `WorkspaceLockLeaseLost`. Previously:

- `attemptNativeWorkspaceFinalization` (`server/src/services/native-runtime/native-workspace-finalizer.ts`) and `nativeWorkspaceFinalizationWork` (`server/src/services/native-runtime/native-workspace-finalization-work.ts`) did not catch `hold_deadline` lease losses, so `recordNativeWorkspaceFinalizationFailure` was never called; `scoped-deadline-work.ts` looped indefinitely in memory while `workspaceFinalizeAttempt` and `issue_recovery_actions.attemptCount` stayed at `1/3`, `heartbeat_runs.status` stayed `running`, and the agent's `maxConcurrentRuns` slot remained starved for hours.
- On the live-heartbeat path (`server/src/services/heartbeat/runtime-execution.ts` and `server/src/services/heartbeat.ts`), `NativeWorkspaceFinalizationOwnershipLostError` caused by `hold_deadline` took the same retry-exempt deferral branch as foreign-owner replacement.

Fix:
- Normalized `withBoundedLockLease` lease-loss handling in `server/src/services/native-runtime/native-workspace-finalization-ownership.ts` so `NativeWorkspaceFinalizationOwnershipLostError` always preserves `cause: leaseLost` (`WorkspaceLockLeaseLost`) even when closing the dedicated lock socket causes a rollback error, exported `workspaceLockLeaseLostReason` / `isWorkspaceFinalizationHoldDeadlineError`, and made the hold cap configurable via `PAPERCLIP_WORKSPACE_FINALIZATION_LOCK_MAX_HOLD_MS` (default 5 minutes).
- Converted `hold_deadline` lease loss in `attemptNativeWorkspaceFinalization` and `nativeWorkspaceFinalizationWork` into a durable failed finalization outcome (`holdDeadlineWorkspaceFinalizationFailure`) so every `hold_deadline` attempt increments `workspaceFinalizeAttempt` and `issue_recovery_actions.attemptCount` against `maxAttempts: 3`, transitions to `terminal_failure` (`native_workspace_sync_out_retry_exhausted`), projects `heartbeat_runs.status = 'failed'`, notifies `queuedRunDispatch`, calls `onWorkspaceSettled`, and frees the agent's `maxConcurrentRuns` slot while preserving the accepted result and blocking only the affected issue.
- Preserved `"workspace_lock_lease_lost:hold_deadline"` in `readWorkspaceFailureCause` (`server/src/services/native-runtime/native-run-finalizer.ts`).
- Routed live-heartbeat `hold_deadline` errors in `server/src/services/heartbeat/runtime-execution.ts` and `server/src/services/heartbeat.ts` through `recordNativeFinalizationFailure` / `NativeWorkspaceFinalizeScheduledError` while keeping foreign-owner and `connection_lost` deferral unchanged.
- Extended Postgres regression tests in `server/src/services/native-runtime/native-workspace-finalizer.test.ts` and `server/src/services/heartbeat/runtime-execution.test.ts`.

Follow-up for >300s workspace copyback duration: `saveRemoteWorkspace` currently runs a 4-pass archive capture (`remote-workspace-snapshot-archive.ts`, excluding only `node_modules` beside `package.json`, `pyvenv.cfg` venvs, and `.paperclip-runtime`, with its own 300s command timeout) plus `syncOut` download and S3 upload inside one 300s finalization lock; broadening archive exclusions (e.g., `.terraform`, `target/`, `.turbo`, `.next`, `dist/`) requires a versioned capture-policy change and is tracked separately.

No schema migration.
