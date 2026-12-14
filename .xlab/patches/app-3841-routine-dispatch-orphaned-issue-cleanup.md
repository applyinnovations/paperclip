# Remove a routine run's issue when the dispatch transaction rolls back after create

- Branch: `APP-3841-routine-webhook-fire-orphaned-issue-500`; `APP-3747-fix-routines-ts-cross-connection-self-deadlock-hanging-companies-lock-after-d2d37532` ([#309](https://github.com/applyinnovations/paperclip/pull/309))
- Upstream status: Not yet offered; generic bug fix, upstream candidate (upstream `runRoutine` creates the issue on the pool inside the same open dispatch transaction)
- Disposition: keep-minimal — both changes exist because `runRoutine` creates the run's issue on a pool connection outside its dispatch transaction: the rollback cleanup, and the binding agent-interaction check under the parent lock (`interactionActor`). Upstream superseded the lock half at 83655e086ff5 (`lock: false`), so the dead `lockTasks` option is removed (APP-6890). `interactionActor` is an authorization binding check: any drop needs Security Watch and CTO sign-off. Offer both upstream as one PR
- Review-by: 2027-03-14

`runRoutine` inserts the `routine_runs` row inside its dispatch transaction, but `issueSvc.create(...)` commits the run's issue on a different pool connection. If a Postgres error then hits the dispatch transaction (a timeout, a failing `finalizeRun`, or a broken query in the wakeup path), the transaction is aborted. The in-transaction cleanup in the catch block (`notify…` and `delete from issues`) cannot run on an aborted transaction, and anything it did would roll back anyway. The run row disappears, the issue stays, and the caller gets a 500. A webhook sender such as Alertmanager retries that 500 and the retry creates a second issue for the same delivery. The orphan has no run row, so live-execution coalescing cannot find it (production, 2026-12-06: Alertmanager `paperclip-interim` retries produced APP-3824 … APP-3837 while the APP-3747 deadlock made every dispatch time out).

After the rollback, `runRoutine` now removes the issue that create committed, in its own transaction on the pool. It runs the same notifications as the in-transaction cleanup, then rethrows the original error. A delivery that returns an error therefore leaves nothing behind, and a retry creates exactly one issue. The outcome report after commit (`reportRoutineDispatchOutcome`) is also best-effort now, like the existing `routine.run_triggered` activity log. A committed run is no longer reported as a failed trigger.

## Where it lives

- `server/src/services/routines.ts` (`dispatchRoutineRun`): `issueCommittedOutsideDispatch` records the issue created during the dispatch. A `.catch` on the dispatch transaction removes it after a rollback. `reportRoutineDispatchOutcome` is wrapped in try/catch with a warning.
- `server/src/__tests__/routines-service.test.ts`: a regression against embedded Postgres. A one-shot `BEFORE UPDATE` trigger on `routine_runs` fails the `issue_created` finalize inside the dispatch transaction. The webhook fire rejects and leaves no routine issue. A retried fire then creates exactly one issue.

## Why keep-minimal

The structural fix is to stop committing the issue outside the dispatch transaction. APP-3747 explains why that is out of reach without changing how the heartbeat wakeup sees the new issue (`app-3747-routine-dispatch-parent-lock-self-deadlock.md`). This compensation is local to `dispatchRoutineRun`. Offer it upstream as is. Drop this record when upstream creates the run issue in the dispatch transaction, or when it compensates for rollback itself.

## Folded follow-up records

These records extended this change's own carried code and could not ship or drop without it, so they are one logical carried change (APP-6890). Their text is kept as it was; their branches and PRs are on the `Branch:` line above.

### Don't row-lock the parent task in the routine dispatch transaction (`lockTasks: false`)

Folded from `app-3747-routine-dispatch-parent-lock-self-deadlock.md` (APP-6890). Former upstream status: Superseded in `routines.ts` at checkpoint `83655e086ff5` (upstream switched `runRoutine` to `lock: false`); `interactionActor` check in `issues.ts` + regression tests remain carried Former disposition: `drop-on-upstream`.

`runRoutine` opens a dispatch transaction, locks the routine, and checks the agent interaction policy with `assertAgentInteraction(tx, { ..., parentIssueId, lock: true })`. That check took `FOR UPDATE` on the routine's parent task. While the transaction is still open, `issueSvc.create(...)` runs on a different pool connection. Inserting the child task needs `FOR KEY SHARE` on the parent (the `parent_id` foreign key), and when the creator is an agent, create's own locked policy recheck needs `FOR UPDATE` on it as well. Both waited on the dispatch transaction. The dispatch transaction was waiting on create's promise, so it sat `idle in transaction` with no end. PostgreSQL can't see a deadlock that spans two connections and the application, so every later company-scoped request queued behind it (production, 2026-12-05 after promoting `d2d37532`; the `Alert intake` routine). This only happened for routines with a parent task and an agent actor (the routine author, revision author, source run or manual runner). With no actor, the check returns before taking any lock.

The dispatch transaction still runs the full policy check and keeps its agent-row locks (`FOR SHARE`, which the child insert and create's recheck can share). Only the task rows are read without a lock, so that check is an early refusal, not the binding one. The binding check runs in `issueSvc.create`: `runRoutine` passes the effective routine actor as `interactionActor`, and create checks that actor against the current parent under the parent's `FOR UPDATE` lock, in the same transaction that inserts the child. A parent reassigned between the two checks to an agent that denies incoming task edits therefore fails the run with no child and no wakeup. `interactionActor` is used only for the policy check and is never persisted, so `createdByAgentId` (null for scheduled, webhook and API runs) and the audit trail are unchanged.

#### Where it lives

- `server/src/services/agent-interaction-policy.ts`: an optional `lockTasks?: boolean` on `AgentInteractionInput`. `false` leaves the task query unlocked when `lock` is set. Every existing caller keeps the default.
- `server/src/services/routines.ts` (`runRoutine`): the dispatch transaction's `assertAgentInteraction` call passes `lockTasks: false`, with a comment.
- `server/src/services/issues.ts` (`create`): an optional, non-persisted `interactionActor` on `IssueCreateInput`. When set, create's locked policy checks use it in place of `createdByAgentId`. `runRoutine` passes it on its `issueSvc.create` call.
- `server/src/__tests__/routines-service.test.ts`: two regression cases against embedded Postgres. In the first, an agent-authored routine with a parent task is dispatched via `api` and via a `manual` agent run. Before the fix the test hits its 10 s hang guard and terminates the stuck backend. After the fix each run creates a linked child task under the parent. A second case pauses `api` dispatch after its unlocked check (a test transaction holds the company row create locks first), reassigns the parent to an agent with `canReceiveTaskEditsFromAgents: false`, then resumes: the run fails, and no child or wakeup exists.

#### Why keep-minimal

This is a bug fix inside upstream's dispatch flow. The other options are bigger and change behaviour: creating the issue on the dispatch transaction would hide it from the heartbeat wakeup, which runs on the pool while the dispatch lock is held. Moving creation after commit would change how a failed or held wakeup is rolled back. Offer it upstream as is. Drop this record when upstream stops holding a parent-task row lock across `issueSvc.create`.
