# Remove a routine run's issue when the dispatch transaction rolls back after create

- Branch: `APP-3841-routine-webhook-fire-orphaned-issue-500`
- Upstream status: Not yet offered; generic bug fix, upstream candidate (upstream `runRoutine` creates the issue on the pool inside the same open dispatch transaction)
- Disposition: keep-minimal

`runRoutine` inserts the `routine_runs` row inside its dispatch transaction, but `issueSvc.create(...)` commits the run's issue on a different pool connection. If a Postgres error then hits the dispatch transaction (a timeout, a failing `finalizeRun`, or a broken query in the wakeup path), the transaction is aborted. The in-transaction cleanup in the catch block (`notify…` and `delete from issues`) cannot run on an aborted transaction, and anything it did would roll back anyway. The run row disappears, the issue stays, and the caller gets a 500. A webhook sender such as Alertmanager retries that 500 and the retry creates a second issue for the same delivery. The orphan has no run row, so live-execution coalescing cannot find it (production, 2026-12-06: Alertmanager `paperclip-interim` retries produced APP-3824 … APP-3837 while the APP-3747 deadlock made every dispatch time out).

After the rollback, `runRoutine` now removes the issue that create committed, in its own transaction on the pool. It runs the same notifications as the in-transaction cleanup, then rethrows the original error. A delivery that returns an error therefore leaves nothing behind, and a retry creates exactly one issue. The outcome report after commit (`reportRoutineDispatchOutcome`) is also best-effort now, like the existing `routine.run_triggered` activity log. A committed run is no longer reported as a failed trigger.

## Where it lives

- `server/src/services/routines.ts` (`dispatchRoutineRun`): `issueCommittedOutsideDispatch` records the issue created during the dispatch. A `.catch` on the dispatch transaction removes it after a rollback. `reportRoutineDispatchOutcome` is wrapped in try/catch with a warning.
- `server/src/__tests__/routines-service.test.ts`: a regression against embedded Postgres. A one-shot `BEFORE UPDATE` trigger on `routine_runs` fails the `issue_created` finalize inside the dispatch transaction. The webhook fire rejects and leaves no routine issue. A retried fire then creates exactly one issue.

## Why keep-minimal

The structural fix is to stop committing the issue outside the dispatch transaction. APP-3747 explains why that is out of reach without changing how the heartbeat wakeup sees the new issue (`app-3747-routine-dispatch-parent-lock-self-deadlock.md`). This compensation is local to `dispatchRoutineRun`. Offer it upstream as is. Drop this record when upstream creates the run issue in the dispatch transaction, or when it compensates for rollback itself.
