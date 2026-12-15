# Withdraw queued runs when their issue moves to backlog, done or cancelled

- Branch: `APP-3566-queued-runs-survive-when-their-issue-moves-to-backlog-done-or-cancelled-so-they-hold-the-engineer-s-2-slots` ([APP-7075](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-7075-native-run-whose-task-is-closed-during-startup-ends-failed-native_restart_recovery_blocked-instead-of-cancelled))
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
  an error naming the transition. The update leaves active runs to their controllers.
- The run-dispatch queued-run policy (`decideQueuedRunStaleness`) cancels a run
  queued before its issue entered `backlog`/`done`/`cancelled`
  (`issue_deferred` / `issue_terminal_status`). The entry time is
  `completedAt`/`cancelledAt`, or for backlog the latest `issue.updated`
  activity that moved it there. The native queue also checks wakes that
  arrive after the transition. The queue retains its delivery check for
  unread user messages.
- `shouldWakeAssigneeForIssueComment`: the comment carried by a PATCH that
  moves a task into backlog does not wake its assignee (as done/cancelled
  already do). Later comments on a backlog task still do.

No migration.

APP-7075 extends withdrawal through native startup. The queue checks closed
tasks even for plugin comments posted after closure. The heartbeat checks the
execution owner after environment acquisition. The session checks again at
admission, binding and first-turn submission. A bind denial ends the attempt
without a transport retry. The control plane records cancellation and keeps
the normal lease cleanup path. Closed tasks pause workspace stop verification
and hide that hold until reopened. Saved evidence stays intact. The GitHub
plugin cannot enforce these checks inside the heartbeat or session executor.
