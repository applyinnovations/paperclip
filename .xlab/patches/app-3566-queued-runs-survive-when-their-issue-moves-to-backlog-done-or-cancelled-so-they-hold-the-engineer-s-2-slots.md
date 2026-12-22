# Withdraw queued runs when their issue moves to backlog, done or cancelled

- Branch: `APP-3566-queued-runs-survive-when-their-issue-moves-to-backlog-done-or-cancelled-so-they-hold-the-engineer-s-2-slots`; [APP-6376](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-6376-routines-cancel-pending-routine-execution-issues-and-suppress-dispatch-when-a-routine-is-archived-or-disabled)
- Upstream status: Not yet offered; generic bug fix, upstream candidate
- Disposition: upstream-pr

Deferring or closing a task did not withdraw the runs already queued for it.
On 2026-12-05 the Engineer, with two run slots, had 77 queued runs and 31 of
them were for issues in `backlog` (22), `done` (7) or `cancelled` (2). The
dequeue gate cancelled `done`/`cancelled` runs only when they were not comment
wakes, and never looked at `backlog`. A stale run on a backlog issue would
also check the issue out and move it back to `in_progress`. Three small
changes, all in existing seams:

- `issues.update` (the block that already cancels queued runs on reassignment)
  also cancels never-started queued runs when the status moves into
  `backlog`, `done` or `cancelled`, with `errorCode: issue_status_changed` and
  an error naming the transition. Running runs are untouched.
- The run-dispatch queued-run policy (`decideQueuedRunStaleness`) cancels a run
  queued before its issue entered `backlog`/`done`/`cancelled`
  (`issue_deferred` / `issue_terminal_status`). The entry time is
  `completedAt`/`cancelledAt`, or for backlog the latest `issue.updated`
  activity that moved it there. Wakes queued after the move (a mention on a
  closed task, an explicit resume) keep their existing exceptions. This
  also drains runs queued before the fix.
- `shouldWakeAssigneeForIssueComment`: the comment carried by a PATCH that
  moves a task into backlog does not wake its assignee (as done/cancelled
  already do). Later comments on a backlog task still do.

No migration.

## Routine archive and pause (APP-6376)

The same withdrawal policy now covers pending work when a routine is archived.
A server transaction locks eligible tasks, cancels queued runs and wake receipts,
and records system comments and an archive activity. The optional
`preserveIssueIds` keeps leads open. At claim, the queue checks the routine
before charging an attempt and again under a shared lock. This protects old
queues, including deleted routines. Pause cancels the wake and leaves the task
open. Reassigned work belongs to its new owner.

The routine update and heartbeat claim transactions own these locks, so a
plugin observing the archive after commit cannot close the dispatch race.
The policy lives in `routine-execution-cancellation.ts`. Remove it when
upstream provides equivalent archive and claim behavior.
