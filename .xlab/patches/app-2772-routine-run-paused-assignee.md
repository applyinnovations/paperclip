# Keep a scheduled routine run when its assignee is briefly not invokable, and surface runs that still fail (`services/routine-dispatch-hold.ts`)

- Branch: `APP-2772-keep-a-scheduled-routine-run-when-its-assignee-is-briefly-not-invokable-and-surface-runs-that-still-fail` ([#277](https://github.com/applyinnovations/paperclip/pull/277))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

Routine dispatch deleted the run's task and failed the run whenever the assignment wake was refused. A firing while the assignee was paused, pending approval or budget-blocked was lost until the next cron tick, and nothing told anyone. On 2026-12-03 Security Watch's daily run was lost this way.

Now:

- **Paused.** The wake system saves the refused wake as a pause wake intent (`PersistedExecutionWaitRefusal`). Dispatch keeps the task and records the run as `issue_created`. Resuming the agent delivers the wake once.
- **Pending approval or budget block.** These use #252's classification, `issueMonitorAgentHoldCause` in `heartbeat/issue-monitor-agent-hold.ts`. Dispatch keeps the task, records the run as `issue_created`, and puts a `dispatchHold` record (cause, deadline) in the run's `triggerPayload`. The routine scheduler retries the wake every minute within the same firing. The retry runs before any due triggers fire, and the scheduler's next due time includes held runs. The hold ends at the next cron tick or after six hours, whichever comes first. When the hold lifts, the task gets one run. If the window ends first, the run fails and its task is removed, the same as a refused run before. Only an assignee refusal (an `HttpError`) can fail a held run. Once a retry has queued the wake, the task is kept even if the write that records the dispatch fails: the claim goes stale, and the next retry finds the queued wake and closes the hold as `superseded`. A database error during the wake keeps the run waiting. The cleanup at the end of the window checks again inside its transaction that the task has no queued wake or agent run before removing it.
- **Recovery.** Recovery leaves a task alone while a held run or a pause wake intent owns it.
- **Any other refusal.** The run still fails. An automatic run that fails, including a scheduled firing whose assignee fails `assertAssignableAgent` (for example, terminated) and a held run whose window ended, opens one `routine_dispatch_failure` issue per routine and cause for the routine's responsible user. Later failures with the same cause add a comment to that issue.
- **Logs.** `routine.run_deferred`, `routine.run_resumed` and `routine.run_dispatch_failed`.

No schema change.

## Where it lives

- Fork-owned:
  - `server/src/services/routine-dispatch-hold.ts`: refusal classification, the hold record, the retry sweep and its next due time, failure recording and surfacing, and the recovery ownership check.
  - Its tests, `server/src/__tests__/routine-dispatch-not-invokable.test.ts`: paused, budget-blocked and pending-approval runs are each delivered once in the same firing; a terminated assignee fails and opens one issue, and a repeat adds a comment; a hold whose window ends fails and is surfaced.
- Inline in `server/src/services/routines.ts`:
  - One import.
  - In `dispatchRoutineRun`, a `catch` around the existing `assertAssignableAgent` call, a seven-line branch at the top of the dispatch `catch`, and one call after the transaction.
  - One line at the start of `tickScheduledTriggers`.
  - Three lines in `nextScheduledTriggerAt`.
- Inline in `server/src/services/recovery/service.ts` (`reconcileStrandedAssignedIssues`): one import and a five-line skip branch.
- Shared: `ROUTINE_DISPATCH_FAILURE_ORIGIN_KIND` in `packages/shared/src/constants.ts` and its export from `packages/shared/src/index.ts`. Docs: at checkpoint f91e05406d0c upstream removed `doc/execution-semantics.md` (#21699, code and tests are the source of truth), so #277's paragraph there was dropped; this record and `routine-dispatch-not-invokable.test.ts` describe the behaviour. The recovery guard sits after upstream's new manual-hold pause skip in the stranded-issue sweep; both only skip.

## Why `keep-minimal`

The decision to keep or delete the task is made inside the dispatch transaction's `catch` in `routineService`, while the routine row lock is held. `routineService` has no hook or policy parameter there. The run row and the task have to be finalized in that same transaction, so a wrapper or plugin cannot change the outcome from outside.

The scheduler tick and its next due time are closures in `routineService`, and the server's scheduled-work loop only calls those two functions. The sweep therefore has to be called from inside them.

Recovery's skip sits in the per-issue decision of `reconcileStrandedAssignedIssues`, which also has no hook.

Everything that can move out has moved to the fork-owned module and test file. The inline lines only call into it.

The fix is generic. Offer it upstream after it has run in production, then switch to `upstream-pr` with the PR link. Drop this record (`drop-on-upstream`) if upstream stops deleting a routine run's task when the assignment wake is refused.
