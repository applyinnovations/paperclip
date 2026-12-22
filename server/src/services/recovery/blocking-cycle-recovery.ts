// APP-1402 / APP-5688 (fork-owned seam): keeps blocking-relation cycles from
// stalling active recovery reconciliation. Called from two lines in
// recoveryService.reconcileActiveRecoveryActions so the upstream loop stays as is.
import type { Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { findCycleCreatingBlockersInCompany, repairBlockingCycles } from "../issue-blocking-cycles.js";

/**
 * A blocking cycle can never settle on its own, and recovery would otherwise
 * keep re-asserting blockers of its members. Breaks cycles upstream of the
 * given recovery sources, per company. Returns the number of edges removed.
 */
export async function repairBlockingCyclesBeforeRecovery(
  db: Db,
  rows: ReadonlyArray<{ action: { companyId: string; sourceIssueId: string } }>,
) {
  const sourceIssueIdsByCompany = new Map<string, string[]>();
  for (const { action } of rows) {
    const list = sourceIssueIdsByCompany.get(action.companyId) ?? [];
    list.push(action.sourceIssueId);
    sourceIssueIdsByCompany.set(action.companyId, list);
  }
  let removed = 0;
  for (const [companyId, issueIds] of sourceIssueIdsByCompany) {
    const repaired = await repairBlockingCycles(db, {
      companyId,
      issueIds,
      reason: "active_recovery_reconciliation",
    });
    if (repaired.removed.length > 0) {
      removed += repaired.removed.length;
      logger.warn(
        { companyId, removed: repaired.removed },
        "broke blocking-relation cycles during active recovery reconciliation",
      );
    }
  }
  return removed;
}

/**
 * Healthy children that can carry the source forward. A child that already
 * (transitively) waits on the source cannot: blocking the source on it would
 * close a cycle, and the child is itself only waiting for the source. Such
 * children never count as a restored path.
 */
export async function childrenNotWaitingOnSource(
  db: Db,
  source: { id: string; companyId: string },
  healthyChildren: ReadonlyArray<{ id: string }>,
) {
  const childIds = healthyChildren.map((child) => child.id);
  if (childIds.length === 0) return childIds;
  const cyclic = new Set(await findCycleCreatingBlockersInCompany(db, source.companyId, source.id, childIds));
  return childIds.filter((id) => !cyclic.has(id));
}
