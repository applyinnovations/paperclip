# Withdraw queued runs when their issue moves to backlog, done or cancelled

- Branch: `APP-3566-queued-runs-survive-when-their-issue-moves-to-backlog-done-or-cancelled-so-they-hold-the-engineer-s-2-slots`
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
