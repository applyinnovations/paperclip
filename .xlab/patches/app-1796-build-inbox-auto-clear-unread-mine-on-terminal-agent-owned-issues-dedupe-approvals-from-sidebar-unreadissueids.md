# Inbox unread and Mine skip closed issues and routine agent comments; sidebar badges count a pending approval once

- Branch: `APP-1796-build-inbox-auto-clear-unread-mine-on-terminal-agent-owned-issues-dedupe-approvals-from-sidebar-unreadissueids` ([#268](https://github.com/applyinnovations/paperclip/pull/268))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

On 2026-12-02 a cross-company inbox triage found more than 190 unread Inbox items that were noise (APP-1789). Done issues stayed unread and in Inbox → Mine because the user had touched them. Routine agent comments on agent-owned issues marked them unread again on each update. Each pending `issue_execution_stage` approval counted twice in `sidebar-badges.inbox`: once in `approvals` and once in `unreadIssueIds`.

- A `done` or `cancelled` issue is not unread and is not in Mine, unless a pending interaction addressed to the user or an actionable linked approval remains (`inboxActiveForUserCondition`).
- On an issue that an agent holds (no human assignee, not a chat, not waiting on this user's execution stage), agent and system comments do not make it unread. Human replies and direct `user://` mentions still do (`agentOwnedIssueForUserCondition`, `humanAuthoredCommentCondition`, `commentMentionsUserCondition`).
- Sidebar badges drop the issue ids already counted in `approvals` from `unreadIssueIds` before they compute `inbox`.

Everything is derived at query time, so existing noise clears without a migration or backfill, and a reopened issue comes back. No schema change.

## Where it lives

- New helpers in `server/src/services/issue-participation.ts` (an upstream file; added functions only, and `pendingUserRequestRowCondition` split so its audience part is reusable).
- Two lines in `server/src/services/issues.ts`: `unreadForUserCondition` and `inboxVisibleForUserCondition` call the helpers. That one condition drives `isUnreadForMe`, `unreadForUserId`, `countUnreadTouchedByUser` and `unreadInboxIssueIds`.
- `server/src/services/execution-stage-approvals.ts`: `listPendingExecutionStageApprovalIssueIds` returns the ids that `countPendingExecutionStageApprovals` counts.
- `server/src/services/sidebar-badges.ts` and `server/src/routes/sidebar-badges.ts`: the service takes `unreadIssueIds`, removes the approval ids and returns the result.
- Tests: `server/src/__tests__/issues-unread-inbox.test.ts` and `server/src/__tests__/issues-assignee-unread.test.ts`.

## Why `keep-minimal`

The changes are inside the predicates that upstream's unread and badge functions own. Those functions have no hook or policy parameter, so a plugin or wrapper cannot change them. The fix is generic. Offer it upstream after it has run in production, and switch to `upstream-pr` with the PR link. Drop this record (`drop-on-upstream`) if upstream ships equivalent rules.
