# Route and debounce stranded runtime recovery away from Board Inbox; auto-clear on recovery

- Branch: `APP-2070-build-route-and-debounce-stranded_assigned_issue-recovery-away-from-board-inbox-auto-clear-on-recovery` ([APP-7666 PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-7666-fix-align-execution-permittedactions-with-tasks-retry-manager-authority-and-clear-non-reconciliation-recovery-o))
- Follow-up: `APP-8008-source-quarantine-recovery-lane` ([APP-8008 PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-8008-source-quarantine-recovery-lane))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: `keep-minimal` — cohesive seam module (`stranded-runtime-routing.ts`) with minimal wiring in stranded recovery and sweep; offer upstream once proven in production
- Review-by: 2027-03-15
- Why-not-Layer-0: Stranded recovery routing, burst debouncing on `issues_active_stranded_issue_recovery_uq`, and `reconcileActiveRecoveryActions` auto-clear are core server recovery lifecycle decisions in `server/src/services/recovery/` that cannot be intercepted from a plugin or deployment config.

Transient runtime/infrastructure outages (sandbox or workspace setup failures, disk full / `ENOSPC`, process lost on restart) caused `ensureSourceScopedStrandedRecoveryAction` to emit one board-owned `stranded_assigned_issue` recovery action per stranded agent task, flooding the Board Inbox (`/attention`), and none of those board-owned escalations auto-cleared once the runtime recovered.

## What this patch changes

- **`server/src/services/recovery/stranded-runtime-routing.ts`** (new helper module):
  - `classifyStrandedRuntimeFailure`: classifies agent-owned `stranded_assigned_issue` escalations caused by disk full (`disk_full`), sandbox/workspace setup failure (`runtime_setup`), or process lost / restart (`runtime_process_lost`), while leaving `provider_quota`, `configuration_incomplete`, `workspace_validation_failed`, unavailable-owner escalations, workspace-writer holds, and non-runtime causes untouched.
  - `resolveStrandedRuntimeRecoveryOwner`: routes to the assignee's reachable manager (`agents.reportsTo`), falling back to a reachable company Platform Reliability / SRE / DevOps agent (identified generically by role/title/name, never hardcoded IDs), and returning `null` (falling back to board) when no agent owner is reachable.
  - `ensureDebouncedRuntimeRecoveryIssue`: serializes per `(companyId, runtimeGroup)` with a transaction advisory lock and reuses the existing partial unique index `issues_active_stranded_issue_recovery_uq` so N tasks stranded by one outage collapse into a single open `stranded_issue_recovery` issue listing all affected tasks (redacting private task titles) without taking over source tasks.
  - `wakeStrandedRuntimeRecoveryOwner`: dispatches one idempotent wake per open runtime recovery issue targeting the recovery issue itself.
- **`server/src/services/recovery/service.ts`**, **`stranded-hold-continuation.ts`**, and **`assigned-work-sweep.ts`**:
  - Wires runtime routing and burst debouncing into `applyStrandedAssignedIssueEscalation` and `ensureSourceScopedStrandedRecoveryAction`, writing `ownerType: "agent"`, `ownerAgentId`, `recoveryIssueId`, `routingPolicy: "agent_runtime_recovery_no_takeover_v1"`, and `wakePolicy.type: "runtime_recovery_owner"`.
  - Allows agent-routed runtime recovery actions to remain eligible for automatic sweep continuation once the runtime recovers (`isStrandedHoldAutoContinuableOwner`).
  - Adds `strandedEscalationRecoveredNote` in `reconcileActiveRecoveryActions` so active `stranded_assigned_issue` escalations (both board-owned, including pre-deploy stale rows with legacy null `wakePolicy`, and agent-routed runtime recovery rows) auto-resolve when the source issue leaves `blocked` (`source_unblocked:<status>`) or a run started after the action is running or succeeded (`source_run_running:<id>` / `source_run_succeeded:<id>`), leaving `provider_quota`, `configuration_incomplete`, and `remote_workspace_restore_failed` unchanged.
  - Guards `buildNestedStrandedRecoveryLine` with `isUuidLike` for non-UUID `runtime_outage:*` `originId` values.
- **`server/src/__tests__/stranded-runtime-routing-and-auto-clear.test.ts`**, **`server/src/__tests__/issue-recovery-actions.test.ts`**, and **`server/src/__tests__/paused-owner-recovery-delegate.test.ts`**:
  - DB-backed regression tests covering N-to-1 manager routing and burst debouncing with 0 Board Inbox cards, Platform Reliability fallback, board fallback when no agent owner exists, private-title redaction, quota/config preservation, and auto-clear on succeeded run, running run, source unblocked, pre-deploy stale rows, and agent-routed recovery actions.

## APP-8008: transient workspace sources, grouping cycles, automatic resume

- **Transient source failures leave the board lane.** A `workspace_validation_failed`
  run whose every materialization failure is `workspace_source_quarantined`,
  `workspace_source_reentrant`, `workspace_source_busy` or `ENOSPC`
  (`workspace-source-transient.ts`, `readTransientWorkspaceSourceFailure`) is
  classified by `classifyStrandedRuntimeFailure` into the `workspace_source`
  (or `disk_full`) runtime group, so it joins the agent-owned debounced
  runtime recovery issue. With no reachable runtime owner (or when grouping is
  refused, below) it waits on the system lane
  (`routingPolicy: workspace_source_recovery_wait_v1`,
  `wakePolicy.type: workspace_source_recovery_wait`) instead of creating a
  board-owned repair card. Any real access or configuration failure in the
  same run keeps the board-owned `workspace_validation` hold.
- **Grouping cycle guard.** `ensureDebouncedRuntimeRecoveryIssue` returns
  `null` (warn log `recovery_group_cycle_prevented`, counter
  `paperclip_recovery_group_cycle_prevented_total{group}`) when the source task
  is the open recovery issue or transitively blocks it
  (`recoveryIssueBlockedBySource`, recursive `issue_relations` walk bounded at
  depth 64), so the task keeps its own non-grouped recovery path.
- **Automatic resume.** `continueTasksAfterWorkspaceSourceRecovered`
  (`workspace-source-resume.ts`, run from `reconcileActiveRecoveryActions`)
  settles transient-source holds, including legacy board-owned ones, when
  their grouped recovery issue is `done`/`cancelled`, when a run on another
  task in the same project succeeded after the hold was refreshed, or, with
  neither, as one probe per project after a quiet interval
  (`PAPERCLIP_WORKSPACE_SOURCE_PROBE_INTERVAL_MS`, default 30m). At most
  `PAPERCLIP_WORKSPACE_SOURCE_RESUME_BATCH` (default 20) tasks resume per pass,
  with the released-writer guards (latest run, block ownership, dependency
  readiness) and a pending wake delivered after commit
  (`deliverPendingRecoveryWakes` now takes the action kinds it serves).
  Counted as `paperclip_recovery_source_quarantine_auto_resumed_total{trigger}`.
- Tests: `server/src/__tests__/workspace-source-transient-recovery.test.ts`.
  No migrations.

APP-7666 adds caller-specific retry and resolution actions to the issue execution
response. The PATCH transaction now settles stranded cards on blocked → todo
and rejects reconciliation holds. A plugin cannot share the source row lock or
supply per-request actions on this core route. Keep the tests in
`issue-recovery-actions.test.ts` until upstream covers both paths.
