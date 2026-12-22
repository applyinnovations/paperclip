# Show human-assigned board handoffs in Inbox Needs you (APP-4131)

- Branch: `APP-4131-build-inbox-needs-you-card-for-issues-handed-to-a-human-board-handoffs` (part of APP-3883) ([#506](https://github.com/applyinnovations/paperclip/pull/506))
- Upstream status: Not yet offered; generic Inbox Needs you attention source for human-assigned handoffs, to be offered upstream after merge
- Disposition: upstream-pr
- Review-by: 2027-03-22
- Why-not-Layer-0: The attention feed (`server/src/services/attention.ts`, `attention-source-lanes.ts`), shared `AttentionSourceKind` / `AttentionCardType` contracts (`packages/shared`), decision queue/retention resolvers, and Inbox UI source/card label maps (`ui/src/lib/attention.ts`, `NeedsYouCardKit.tsx`) live in core application code. No plugin, config flag, or deployment manifest can register a first-class SQL-backed attention source or participate in `viewCounts.mine` / `deskBadgeCount` and per-issue audience deduplication.

Until now, none of `ATTENTION_SOURCE_KINDS` covered an open `todo` or
`in_progress` issue handed to a human by someone else, so board handoffs never
appeared in **Inbox → Needs you** and were omitted from `viewCounts.mine` and
the sidebar Inbox badge (`deskBadgeCount`).

Building directly on APP-8392's zero-migration Option B handoff helper
(`issue.user_handoff` activity rows + `latestIssueUserHandoffLateralSql` in
`server/src/services/issue-participation.ts`):

- **Shared handoff helper:** `latestIssueUserHandoffLateralSql` is extended
  in-place to also select `assigned_by_agent_id` (`CASE WHEN handoff.has_row
  THEN handoff.assigned_by_agent_id ELSE created_by_agent_id END`) so
  `assigned_issue` resolves the handing-over agent or user with zero extra
  handoff queries.
- **New `assigned_issue` attention source:** `loadAssignedIssueLane` queries
  company issues with `status IN ('todo', 'in_progress')`,
  `assignee_user_id IS NOT NULL`, existing visibility/read predicates, and a
  `LATERAL` join on `latestIssueUserHandoffLateralSql` filtered by
  `assigned_at IS NOT NULL AND assigned_by_user_id IS DISTINCT FROM issues.assignee_user_id`
  (excluding self-assigned issues and legacy retired `issue_productivity_review`
  / `responsibility_dashboard` origins, while automatically surfacing pre-rollout
  agent-created handoffs via the fallback).
- **Card, deduplication, and counts:** emits `dedupKey: assigned:${issue.id}`
  with `ownerUserId: issue.assigneeUserId` (audience `{ kind: "user", reason: "assignee" }`),
  priority-mapped severity (`critical`/`high`/`medium`/`low`), change basis
  keyed on `assignedAt` (so dismiss/snooze persist across reads/comments and
  reappear on later reassignment), and a post-audience `dropShadowedAssignedIssues`
  pass so an issue with another surviving card for the same user (pending
  interaction, approval, decision, etc.) shows one card, not two. Counts flow
  through the existing `viewCounts.mine` and `deskBadgeCount` paths on feed,
  summary, and task-index endpoints.
- **UI & shared contracts:** registers `assigned_issue` in
  `ATTENTION_SOURCE_KINDS`, `SOURCE_RANK` (after `review`, before
  `productivity_review`), OpenAPI, `decision-queues`, `decision-retention`,
  `AttentionCardType` (`assigned_task`), `ui/src/lib/attention.ts`, and
  `NeedsYouCardKit.tsx` / `CoordinatorNeedsYou.tsx`.

Checkpoint `1aadbd1962a8` (APP-8149). Upstream split presentation and ranking out of attention.ts. The assigned card rank now lives in attention-item-model.ts and page-scoped assigner lookup in attention-post-hydration.ts. Updated the attention-summary-cache and useChatInitialLoadSettled fixtures.
