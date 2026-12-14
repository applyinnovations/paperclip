# Severity-first heartbeat queue dispatch and pending Board approvals ordering

- Branch: `board/priority-dispatch-and-approvals`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

Fixes two priority-inversion gaps across task dispatch (`APP-5526`) and pending Board approvals (`APP-5527`):

1. **Heartbeat queue dispatch (`server/src/services/heartbeat/queued-run-dispatch-order.ts`)**: Orders ready queued runs strictly by issue severity (`priorityRank`: `critical` -> `high` -> `medium` -> `low` -> unlinked) ahead of dispatch class (`person` / `work` / `recovery` / `recovery_backlog`), `readinessRank` (`in_progress` vs `todo`), and `createdAt`, while keeping dependency-blocked runs last. Scopes `oldestShareCandidate`, `RECOVERY_DISPATCH_SHARE`, and `agedRecovery` to `highestReadyPriorityRank` so starvation protection operates within the highest ready priority band without allowing stale `medium`/`low` runs or recovery wakes to preempt `critical`/`high` work. Keeps `queuedRunDispatchLine` O(n log n) and identical to `orderQueuedRunsForDispatch`.
2. **Pending Board approvals (`packages/shared/src/types/approval.ts`, `server/src/services/approvals.ts`, `server/src/services/execution-stage-approvals.ts`, `server/src/routes/approvals.ts`, `ui/src/lib/approval-board.ts`)**: Attaches `linkedIssuePriority` (highest linked issue severity from `issue_approvals` joined with `issues`, falling back to `payload.priority`) on approvals and sorts unified pending approvals (`GET /api/companies/:companyId/approvals` and `listPendingExecutionStageApprovals`) severity-first (`critical` -> `high` -> `medium` -> `low` -> unlinked, oldest waiting first within a severity band) while keeping resolved history newest-first. Updates `approval-board.ts` to read `linkedIssuePriority` and rank unlinked approvals strictly after `low`. No schema changes.
