# Inbox unread and Mine skip closed issues and routine agent comments; sidebar badges count a pending approval once

- Branch: `APP-1796-build-inbox-auto-clear-unread-mine-on-terminal-agent-owned-issues-dedupe-approvals-from-sidebar-unreadissueids` ([#268](https://github.com/applyinnovations/paperclip/pull/268))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

On 2026-12-02 a cross-company inbox triage found more than 190 unread Inbox items that were noise (APP-1789). Done issues stayed unread and in Inbox → Mine because the user had touched them. Routine agent comments on agent-owned issues marked them unread again on each update. Each pending `issue_execution_stage` approval counted twice in `sidebar-badges.inbox`: once in `approvals` and once in `unreadIssueIds`.

- A `done` or `cancelled` issue is not unread and is not in Mine, unless a pending interaction addressed to the user or an actionable linked approval remains (`inboxActiveForUserCondition`).
- On an issue that an agent holds (no human assignee, not a chat, not waiting on this user's execution stage), agent and system comments do not make it unread. Human replies and direct `user://` mentions still do (`agentOwnedIssueForUserCondition`, `humanAuthoredCommentCondition`, `commentMentionsUserCondition`).
- Cancelled candidates are admitted to Mine (`INBOX_MINE_ACTIVE_ISSUE_STATUS_FILTER` in `packages/shared/src/constants.ts`, used by the Mine route, the agent Mine default and the UI Mine/unread lists) and to `unreadInboxIssueIds`, so a cancelled issue with an open action can show; the active rule drops the rest.
- Sidebar badges drop the issue ids already counted in `approvals` from `unreadIssueIds` before they compute `inbox`.

Everything is derived at query time, so existing noise clears without a migration or backfill, and a reopened issue comes back. No schema change.

## Where it lives

- New helpers in `server/src/services/issue-participation.ts` (an upstream file). `pendingUserRequestRowCondition` no longer excludes `done`/`cancelled`: an open request addressed to the user counts as participation and unread on any status, and `inboxActiveForUserCondition` decides which closed issues stay.
- `server/src/services/issues.ts`: `unreadForUserCondition` calls the helpers, including on its batch "facts" path, where the agent-owned rule rechecks the comment rows. That one condition drives `isUnreadForMe`, `unreadForUserId`, `countUnreadTouchedByUser`, `unreadInboxIssueIds` and navigation `isUnreadForMe`. The Mine filters (`inboxArchivedByUserId`, `unreadInboxIssueIds`) add `inboxActiveForUserCondition` beside `inboxVisibleForUserCondition`. That condition stays archive-only, so a closed issue is not reported as archived.
- `server/src/services/issue-summaries.ts`: `navigation_facts` also carries `assignee_agent_id` and `execution_state` for the agent-owned rule.
- `server/src/services/execution-stage-approvals.ts`: `listPendingExecutionStageApprovalIssueIds` returns the ids that `countPendingExecutionStageApprovals` counts.
- `server/src/services/sidebar-badges.ts` and `server/src/routes/sidebar-badges.ts`: the service takes `unreadIssueIds`, removes the approval ids and returns the result.
- Tests: `server/src/__tests__/issues-unread-inbox.test.ts`, `server/src/__tests__/issues-assignee-unread.test.ts` and `server/src/__tests__/inbox-mine-routes.test.ts` (Mine route, agent Mine and badges for closed issues with an open request or approval). Fixtures that assumed a done issue stays in Mine or unread were updated: `inbox-mine-candidates.test.ts` ("done by me" now excluded; "done with pending request" included) and `issues-service.test.ts` (recovery-audit issues made active).

## Why `keep-minimal`

The changes are inside the predicates that upstream's unread and badge functions own. Those functions have no hook or policy parameter, so a plugin or wrapper cannot change them. The fix is generic. Offer it upstream after it has run in production, and switch to `upstream-pr` with the PR link. Drop this record (`drop-on-upstream`) if upstream ships equivalent rules.

## APP-6456 sidebar polling

The badge route shares in-flight reads and keeps results for three seconds in a process-wide LRU of 256 entries. Each router, company and actor has a separate key. Company activity, run queue/status changes and agent status changes invalidate pending and completed entries. Writes outside the local event bus rely on expiry. The route still checks company access on every request. Express revalidates the private response against the sorted, deduplicated unread IDs.

The unread query applies the shared predicate to the 100 highest-ranked visible Mine issues in one statement. The badge service sorts the remaining IDs after removing approval issues. Server-Timing reports access, joins, dismissals, unread, approvals and runs. The cache description distinguishes miss, shared and hit. Skipped phases report zero.

The optimized Mine participation query uses the same terminal-task eligibility rule as the badge and the regular list. Pending requests can supply participation even on a closed issue. Archive timing tests keep terminal examples eligible with an open approval, and cutoff tests seed active tasks to retain their intended page sizes.
