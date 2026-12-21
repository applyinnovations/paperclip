# Fix permanent pending_finalize blocker traps and align assigned-work-sweep dependency readiness (APP-5932)

- Branch: `APP-5932-fix-permanent-pending_finalize-blocker-traps-and-align-assigned-work-sweep-dependency-readiness` · [APP-8128 PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-8128-fix-permanent-http-409-workspace-lock-in-haspendingtaskworkspacerecovery)
- Upstream status: Not yet offered; generic bug fix, upstream candidate
- Disposition: upstream-pr
- Review-by: 2027-03-21
- Why-not-Layer-0: Core PostgreSQL readiness predicates (`pendingFinalizeBlockerCondition`, `listUnfinalizedExecutionWorkspaceIds`), workspace archive recovery notifications, and `assigned-work-sweep.ts` live in core server orchestration; no Layer 0 plugin, config, or deployment setting can override these SQL predicates or sweep transaction error handling.

## Problem

Production `assigned-work-invariant` Delivery reconciliation logged sustained HTTP 422 errors (`AggregateError: assigned-work-invariant could not settle`, rising from ~12/h to 34/h) because:

1. `pendingFinalizeBlockerCondition()` in `server/src/services/issues.ts` required a `workspace_finalize` row with `status = 'succeeded'` forever, even when the blocker's execution workspace was already `archived`/`cleanup_failed`, when the latest operation was a non-mutating `workspace_config_freshness` check, or when the owning `heartbeat_run` had terminated with a `failed`/`skipped` finalize or without reaching `workspace_finalize` and no active `native_run_finalizations` or `workspace_recovery` obligation remained.
2. `assigned-work-sweep.ts` computed `openBlockers` in `loadFacts()` and `listSuspects()` using only `blocker.status <> 'done'`, ignoring `pending_finalize`. It classified blocked dependents waiting on `pending_finalize` as violations, attempted `issueService(tx).update(issue.id, { status: restoredTo }, tx)`, threw HTTP 422 `unresolvedBlockerIssueIds` (rolling back before recording any continuation attempt/backoff), and failed the entire sweep batch indefinitely.

## Changes

- `server/src/services/issues.ts`:
  - Updated `blockerWorkspaceFacts`, `pendingFinalizeBlockerCondition`, and `listUnfinalizedExecutionWorkspaceIds` (and exported `pendingFinalizeBlockerExistsCondition`) to preserve `pending_finalize` while a `done` blocker's owning `heartbeat_run` is non-terminal or an active `native_run_finalizations` / `workspace_recovery` obligation is open, while settling barriers that can never clear (closed `archived`/`cleanup_failed` workspaces, non-mutating `workspace_config_freshness` operations, or terminal/missing owning runs with no active finalization/recovery owed).
- `server/src/services/issue-recovery-notifications.ts`, `server/src/services/execution-workspaces.ts`, `server/src/services/git-workspace-expiration.ts`, `server/src/services/isolated-task-directory-retention.ts`, `server/src/services/workspace-operations.ts`, `server/src/services/recovery/service.ts`:
  - Notify issue-graph recovery before archiving execution workspaces bound to `done` issues (and on run-less `workspace_finalize`), and update `wasBlockedByAssigneeAgent` so self-blocks opened while a blocker was unfinalized wake once that barrier settles via terminal finalize or archival (without overriding self-blocks on workspaces that were already finalized before the block).
- `server/src/services/recovery/assigned-work-sweep.ts`:
  - Aligned `loadFacts()` with `listIssueDependencyReadinessMap()` and `listSuspects()` with `pendingFinalizeBlockerExistsCondition()` so legitimate `pending_finalize` blockers evaluate as waiting on `dependency`.
  - Defensively caught racy HTTP 422 `unresolvedBlockerIssueIds` outside `db.transaction` in `claimContinuation()` and `liftBlockBehindLiveRun()` so transactions roll back cleanly and return `{ kind: "changed" }` / `false` without throwing `AggregateError`.
- Tests in `server/src/__tests__/issues-service.test.ts`, `server/src/__tests__/assigned-work-invariant.test.ts`, and `server/src/__tests__/heartbeat-issue-liveness-escalation.test.ts`.

## Task workspace rebinding (APP-8128)

Apply the same recovery ownership check to task workspace changes. Live native runs,
finalizers and active workspace recovery actions still protect files. Once they
settle, check only the newest eligible run's lease and finalize operation. Ignore
missing release timestamps on terminal leases while preserving outstanding cleanup
and export checks for that run. The binding guard reads the existing records, so
older receipts need no data repair. The task workspace binding tests exercise
both PATCH and pending selection against PostgreSQL.
