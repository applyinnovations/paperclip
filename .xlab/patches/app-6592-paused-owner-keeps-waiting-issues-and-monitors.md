# A paused owner's waiting tasks and monitors survive the pause, and wake on resume or reassignment (`recovery/service.ts`, `heartbeat/issue-monitor-deferral.ts`)

- Branch: `APP-6592-build-preserve-paused-agent-waiting-issues-and-external-monitors-across-pause-resume-paperclip`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

Pausing an agent is not a failure, but three paths treated it as one:

1. `reconcileStrandedAssignedIssues` escalated every `todo`/`in_progress` task of a paused agent that could not be invoked: it moved the task to `blocked` and opened a Board-owned `stranded_assigned_issue` action. Its exemptions only covered a native passive wait, an `agent_paused`/operator cancel, a held routine run, and a person's pause of a task that had *never* run. A task with a saved monitor, a pending review, approval or wake interaction, or simply an earlier finished run, was blocked; moving it back `blocked -> todo` then cleared the monitor (`clearReason: invalid_status`). Now, before that escalation, a paused owner's non-review task is left as it is when a person paused the owner (`lifecycleHolds` contains `manual`; migration 0320 backfilled legacy `pause_reason` rows into it), or when the task has a persisted wait path (`monitorNextCheckAt`, `hasIssueLevelWait`, `hasPendingWakeInteraction`). A budget-only pause of a task with no wait path still escalates as before, and so does a terminated owner.
2. A monitor that comes due while its owner is paused is kept, with a `monitorDeferral` (`reason: agent_not_invokable`) whose backoff grows to 60 minutes. Resuming the agent did not touch that deferral, so an overdue monitor could wait up to an hour after resume. `readmitAgentIssueMonitors` (in `heartbeat/issue-monitor-deferral.ts`) drops `agent_not_invokable` deferrals on the agent's monitored tasks and notifies the issue-monitor queue; `agent-lifecycle.ts` calls it next to `readmitAgentContinuations` when the agent becomes invokable again. The schedule itself (`monitorNextCheckAt`) is untouched, so a future monitor still fires on time.
3. Reassigning such a task carried the old owner's `agent_not_invokable` deferral to the new assignee. `applyMonitorTransition` now drops that deferral when the assignee agent changes; deferrals for any other reason (such as a recovery hold) are kept as before.

No schema change. Assigned-work sweep (`assigned-work-sweep.ts`) already excludes paused assignees and names them `agent_paused`, so it needed no change.

## Where it lives

- Inline in `server/src/services/recovery/service.ts` (`reconcileStrandedAssignedIssues`): the existing manual-pause exemption no longer requires `!latestRun`, and gains the paused-owner wait-path checks.
- `server/src/services/heartbeat/issue-monitor-deferral.ts`: new `readmitAgentIssueMonitors`; one call in `server/src/services/agent-lifecycle.ts`.
- `server/src/services/issue-execution-policy.ts`: `ISSUE_MONITOR_AGENT_HOLD_DEFERRAL_REASON` and the reassignment branch in `applyMonitorTransition`; `heartbeat/scheduling.ts` uses the constant for the reason it already wrote.
- Tests: `server/src/__tests__/issue-monitor-agent-hold.test.ts` (fork-owned; manual and budget pause with a monitor across repeated sweeps, pause/resume cycles with an immediate wake on resume, replacement assignee, terminated owner still escalates once), `server/src/__tests__/heartbeat-paused-assignee-new-task.test.ts` (manual pause after a finished run, no monitor) and `server/src/services/heartbeat/issue-monitor-deferral.test.ts` (reassignment transition).
- Upstream test adjusted (APP-6839): `server/src/__tests__/live-recovery-work.test.ts` "revalidates parked native session work on ordinary agent eligibility" expected the stranded sweep to block a manually paused owner's task while it waited, leaving its native finalization `retryable_failure`. With this patch the task stays `in_progress` while paused. On resume, revalidation settles the parked finalization as `terminal_failure` for the board, the same as the hold gate. The test now asserts that for both gates. Restore upstream's expectation if this record is dropped.

## Paused recovery and stale replies

The paused-owner check uses `hasCurrentNativePassiveWait` for a reply and
`hasIssueLevelWait` for pending reviews, approvals and blockers. The wider
`hasPersistedDurableWaitPath` predicate used for ordinary recovery also accepts
an active chat thread or an earlier Board response. Those alone cannot keep a
paused issue waiting after reassignment, a changed request or loss of access.
Manual pauses, monitors and interactions that wake the assignee still hold
the issue independently. The fourth process recovery suite checks these
cases, including what happens after a pending decision resolves.

## Why `keep-minimal`

Each change is a decision inside an upstream function (the stranded-work escalation order, the monitor transition, the agent-resume effects) with no hook to change it from outside. The new helper lives in its own function, and the recovery edit only extends an existing exemption. The fix is generic; offer it upstream after it has run in production and switch to `upstream-pr` with the PR link. Drop this record (`drop-on-upstream`) if upstream stops escalating paused owners' waiting tasks and readmits deferred monitors on resume.
