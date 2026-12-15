# Severity-first heartbeat queue dispatch and pending Board approvals ordering

- Branch: `board/priority-dispatch-and-approvals`, followed by `fix/bounded-aged-recovery`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

Fixes two priority-inversion gaps across task dispatch (`APP-5526`) and pending Board approvals (`APP-5527`):

1. **Heartbeat queue dispatch.** Ready work normally follows severity, then dispatch class, readiness and age. The oldest-run share stays in the highest ready band. Restricting all recovery to that band also stranded old system wakes when higher-priority assignments kept arriving. After 60 minutes, the oldest eligible recovery can use the fourth start across noncritical priorities unless a person requested work. A newer recovery still spends the ordinary in-band share without resetting the older wake's wait. The live dispatcher and the O(n log n) queue display both use the agent's recent starts. No change to admission limits, authority or claim checks.
2. **Pending Board approvals (`packages/shared/src/types/approval.ts`, `server/src/services/approvals.ts`, `server/src/services/execution-stage-approvals.ts`, `server/src/routes/approvals.ts`, `ui/src/lib/approval-board.ts`)**: Attaches `linkedIssuePriority` (highest linked issue severity from `issue_approvals` joined with `issues`, falling back to `payload.priority`) on approvals and sorts unified pending approvals (`GET /api/companies/:companyId/approvals` and `listPendingExecutionStageApprovals`) severity-first (`critical` -> `high` -> `medium` -> `low` -> unlinked, oldest waiting first within a severity band) while keeping resolved history newest-first. Updates `approval-board.ts` to read `linkedIssuePriority` and rank unlinked approvals strictly after `low`. No schema changes.
