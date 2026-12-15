# Prune obsolete queued blocker-stall runs and dispatch active blocker-stall wakes as ready

- Branch: `APP-7365-build-prune-obsolete-queued-blocker-stall-runs-and-fix-readinessrank-3-starvation-for-active-blocker-stall-wake`
- Upstream status: Not yet offered; generic bug fix, upstream candidate
- Disposition: upstream-pr

Queued `issue_blocker_stalled` and `issue_blocker_cancelled` runs piled up behind
ready runs indefinitely and never drained:

1. `queuedRunDispatchFacts` (`server/src/services/heartbeat/queued-run-line.ts`)
   assigned `readinessRank = 3` (`NOT_READY_RANK`) to every dependency-blocked
   issue regardless of wake reason, even though `claimQueuedRun` explicitly
   admits `issue_blocker_stalled` and `issue_blocker_cancelled` wakes on
   dependency-blocked issues. Because `readinessRank === 3` is treated as not
   ready, active blocker-stall wakes were pushed behind all ready runs (even low
   priority) and excluded from aging turns.
2. Staleness checks only ran inside `claimQueuedRun` when a run reached the head
   of the queue, so queued `issue_blocker_stalled` / `issue_blocker_cancelled`
   runs whose stall resolved or whose waiter closed, moved to backlog, or was
   reassigned stayed `status = "queued"` indefinitely.

Changes:

- `server/src/services/recovery/blocker-stall-run-pruning.ts` (fork-owned):
  bounded per-company sweep (`pruneObsoleteQueuedBlockerExceptionRuns`) that
  cancels obsolete queued `issue_blocker_stalled` / `issue_blocker_cancelled`
  runs and marks their wakeup requests `skipped` (preserving runs that carry an
  undelivered user comment), with clear error codes
  (`blocker_stall_no_longer_active`, `issue_closed_before_start`,
  `issue_reassigned`), plus `listCompaniesWithQueuedBlockerExceptionRuns` so the
  recovery worker still runs after a company's last open recovery action
  resolves.
- `server/src/services/recovery/blocker-stall-wakeups.ts`: calls the prune pass
  at the start of `wakeWaitersOfStalledIssues` and exports
  `pruneObsoleteQueuedBlockerStallRuns`.
- `server/src/services/recovery/work.ts`: includes companies with queued
  blocker-stall/blocker-cancelled runs in the `activeRecoveryActions` company
  loader so obsolete runs are still swept when no open recovery actions remain.
- `server/src/services/heartbeat/queued-run-line.ts`: classifies
  `issue_blocker_stalled` and `issue_blocker_cancelled` wakes on
  dependency-blocked issues at `readinessRank = 2` (dispatch-ready, behind ready
  `in_progress` [0] and `todo` [1] work of the same priority) while ordinary
  dependency-blocked wakes remain at `readinessRank = 3`.
- `server/src/services/task-retry-eligibility.ts`: includes
  `blocker_stall_no_longer_active` in unstarted superseded run codes so pruned
  unstarted exception wakes do not shadow prior task attempts.
- Regression tests in `server/src/__tests__/stall-wake-setup-failure.test.ts`
  and `server/src/services/execution-projection-agent-queue.test.ts`.

No schema or migration change.
