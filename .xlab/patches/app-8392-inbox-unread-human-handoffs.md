# Show an issue as unread when someone else assigns it to a human (APP-8392)

- Branch: `APP-8392-build-inbox-unread-for-issues-assigned-to-a-human-by-someone-else-supersedes-app-3889-433-paperclip` (supersedes applyinnovations/paperclip#433 / APP-3889; part of APP-3845) ([#506](https://github.com/applyinnovations/paperclip/pull/506))
- Upstream status: Not yet offered; generic fix to inbox unread semantics, to be offered upstream after merge
- Disposition: upstream-pr
- Review-by: 2027-03-15
- Why-not-Layer-0: The unread predicate (`unreadForUserCondition`, `myLastTouchAtExpr`, `deriveIssueUserContext`, `listIssueNavigationState`), inbox archive reactivation (`inboxArchiveReactivatedCondition`), and transactional `issueService.create`/`update` writers live in core server SQL and service code. Neither a plugin, config flag, nor deployment manifest can alter these SQL queries or participate atomically in the issue write transaction.

Until now, being the human assignee counted as the user's own touch at the
issue's creation time, and unread came only from a later external comment or a
pending interaction. So an agent handoff with no comments could never show as
unread in Inbox or in the sidebar badge.

To keep the fork free of schema migrations (APP-4168 Option B), handoff
metadata is stored as a dedicated `issue.user_handoff` row in `activity_log`
instead of new columns on `issues`:

- **Single transactional writer:** `issueService.create` and
  `issueService.update` insert an `issue.user_handoff` row in the same
  transaction whenever `assigneeUserId` changes to a different non-null user,
  with `details: { assigneeUserId, assignedByUserId }` (`assignedByUserId` is
  `null` for an agent or the system). Clearing the assignee or reassigning the
  same user writes nothing.
- **Shared effective-handoff expression:** `latestIssueUserHandoffLateralSql`
  in `server/src/services/issue-participation.ts` reads the latest
  `issue.user_handoff` row matching the current `assignee_user_id` via
  `activity_log_company_entity_created_idx` (backward index scan, skipped when
  `assignee_user_id IS NULL`), falling back to `created_at` and
  `created_by_user_id` (`NULL` when agent-created) if no handoff row exists.
- **Unread & archive resurfacing:** reused across `unreadForUserCondition`,
  `myLastTouchAtExpr`, `readUserCommentStatsForIssues`,
  `listIssueNavigationState`, `inboxVisibleForUserCondition`, and
  `selectParticipationCandidates`, plus mirrored in `deriveIssueUserContext`
  using the row loader's handoff fields.
- **Activity feed hygiene:** `activityService.list`, `activityService.forIssue`,
  and `agentActionAuditService.list` exclude `issue.user_handoff` so user-facing
  activity feeds do not show an unknown or duplicate row beside `issue.created`
  or `issue.updated`.

Checkpoint `1aadbd1962a8` (APP-8149). Carry assignment timestamps and creator fields through the upstream issue-participation-cutoff.ts seed queries and assembleIssueListRows so the archive and unread predicates share the same facts.
