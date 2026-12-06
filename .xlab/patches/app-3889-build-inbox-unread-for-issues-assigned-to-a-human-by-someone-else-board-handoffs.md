# Show an issue as unread when someone else assigns it to a human (APP-3889)

- Branch: `APP-3889-build-inbox-unread-for-issues-assigned-to-a-human-by-someone-else-board-handoffs`
- Upstream status: Not yet offered; generic, to be offered upstream after merge
- Disposition: upstream-pr

Lifecycle and placement: a generic fix to upstream's inbox unread rule. Nothing
in it is xlab-specific. In any Paperclip install, an agent that hands an issue
to a person with no comment leaves it read in that person's inbox. Upstream
`master` has no equivalent. The change lives in the issues service because
the unread rule (`unreadForUserCondition`, `deriveIssueUserContext`), the
archive visibility rule (`inboxVisibleForUserCondition`) and the single
create/update write path already live there. A plugin cannot change how the
inbox query computes unread. The fix adds no config flag.

Until now, being the assignee counted as the user's own touch at the issue's
creation time, and unread came only from a later comment by someone else or a
pending request. So a handoff with no comment could never be unread.

- Migration `0514` adds two nullable columns to `issues`:
  `assignee_user_assigned_at` and `assignee_user_assigned_by_user_id`. The
  second holds the person who made the assignment, or NULL when an agent or
  the system did. The backfill takes the latest `issue.updated` audit row that
  set the current human assignee. Without one, it falls back to `created_at`
  and the human creator.
- `issueService.create` and `issueService.update` set the two columns when the
  human assignee changes to someone new. Clearing the assignee clears them.
  Assigning the same person again leaves them unchanged.
- An issue is unread for its assignee when someone else made the assignment,
  the issue is open, and the assignment is newer than the assignee's last read
  and last comment. The SQL condition and the TS fallback apply the same rule.
  An assignment made by someone else no longer counts as the assignee's touch.
  A newer handoff also brings back an issue that the user had archived from
  the inbox.
