# Don't row-lock the parent task in the routine dispatch transaction (`lockTasks: false`)

- Branch: `APP-3747-fix-routines-ts-cross-connection-self-deadlock-hanging-companies-lock-after-d2d37532` ([#309](https://github.com/applyinnovations/paperclip/pull/309))
- Upstream status: Not yet offered; generic bug fix, upstream candidate (upstream `runRoutine` has the same shape)
- Disposition: keep-minimal

`runRoutine` opens a dispatch transaction, locks the routine, and checks the agent interaction policy with `assertAgentInteraction(tx, { ..., parentIssueId, lock: true })`. That check took `FOR UPDATE` on the routine's parent task. While the transaction is still open, `issueSvc.create(...)` runs on a different pool connection. Inserting the child task needs `FOR KEY SHARE` on the parent (the `parent_id` foreign key), and when the creator is an agent, create's own locked policy recheck needs `FOR UPDATE` on it as well. Both waited on the dispatch transaction. The dispatch transaction was waiting on create's promise, so it sat `idle in transaction` with no end. PostgreSQL can't see a deadlock that spans two connections and the application, so every later company-scoped request queued behind it (production, 2026-12-05 after promoting `d2d37532`; the `Alert intake` routine). This only happened for routines with a parent task and an agent actor (the routine author, revision author, source run or manual runner). With no actor, the check returns before taking any lock.

The dispatch transaction still runs the full policy check and keeps its agent-row locks (`FOR SHARE`, which the child insert and create's recheck can share). Only the task rows are read without a lock. When the creator is an agent, `issueSvc.create` re-checks the parent under its own lock in its own transaction.

## Where it lives

- `server/src/services/agent-interaction-policy.ts`: an optional `lockTasks?: boolean` on `AgentInteractionInput`. `false` leaves the task query unlocked when `lock` is set. Every existing caller keeps the default.
- `server/src/services/routines.ts` (`runRoutine`): the dispatch transaction's `assertAgentInteraction` call passes `lockTasks: false`, with a comment.
- `server/src/__tests__/routines-service.test.ts`: one regression case against embedded Postgres. An agent-authored routine with a parent task is dispatched via `api` and via a `manual` agent run. Before the fix the test hits its 10 s hang guard and terminates the stuck backend. After the fix each run creates a linked child task under the parent.

## Why keep-minimal

This is a bug fix inside upstream's dispatch flow. The other options are bigger and change behaviour: creating the issue on the dispatch transaction would hide it from the heartbeat wakeup, which runs on the pool while the dispatch lock is held. Moving creation after commit would change how a failed or held wakeup is rolled back. Offer it upstream as is. Drop this record when upstream stops holding a parent-task row lock across `issueSvc.create`.
