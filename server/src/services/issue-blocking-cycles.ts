import { and, eq, inArray } from "drizzle-orm";
import { issueRelations, type Db } from "@paperclipai/db";
import { logActivity } from "./activity-log.js";
import { notifyIssueRecovery } from "./issue-recovery-notifications.js";
import {
  findCycleCreatingBlockers,
  planBlockingCycleRepair,
  type BlockingEdge,
} from "./issue-blocking-graph.js";

export { findCycleCreatingBlockers, planBlockingCycleRepair, type BlockingEdge };

type DbReader = Pick<Db, "select">;

export async function loadCompanyBlockingEdges(
  dbOrTx: DbReader,
  companyId: string,
): Promise<BlockingEdge[]> {
  return dbOrTx
    .select({
      id: issueRelations.id,
      blockerIssueId: issueRelations.issueId,
      blockedIssueId: issueRelations.relatedIssueId,
      createdAt: issueRelations.createdAt,
    })
    .from(issueRelations)
    .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks")));
}

export type BlockingCycleRepairResult = {
  removed: Array<{ relationId: string; blockerIssueId: string; blockedIssueId: string }>;
};

/**
 * Breaks existing blocking cycles for a company. A cycle can never resolve on
 * its own (every member waits on another member), so deleting the newest edge
 * of each cycle is the only way the members can make progress again. Every
 * removal is recorded in the activity log and wakes dependency recovery for
 * the issue it unblocked.
 */
export async function repairBlockingCycles(
  db: Db,
  input: { companyId: string; issueIds?: readonly string[]; reason: string },
): Promise<BlockingCycleRepairResult> {
  const edges = await loadCompanyBlockingEdges(db, input.companyId);
  const planned = planBlockingCycleRepair(edges, input.issueIds);
  if (planned.length === 0) return { removed: [] };

  return db.transaction(async (tx) => {
    const deleted = await tx
      .delete(issueRelations)
      .where(
        and(
          eq(issueRelations.companyId, input.companyId),
          eq(issueRelations.type, "blocks"),
          inArray(issueRelations.id, planned.map((edge) => edge.id)),
        ),
      )
      .returning({
        id: issueRelations.id,
        blockerIssueId: issueRelations.issueId,
        blockedIssueId: issueRelations.relatedIssueId,
      });
    for (const edge of deleted) {
      await logActivity(tx as unknown as Db, {
        companyId: input.companyId,
        actorType: "system",
        actorId: "issue_service",
        agentId: null,
        action: "issue.blocker_cycle_repaired",
        entityType: "issue",
        entityId: edge.blockedIssueId,
        details: {
          relationId: edge.id,
          blockerIssueId: edge.blockerIssueId,
          blockedIssueId: edge.blockedIssueId,
          reason: input.reason,
        },
      });
      await notifyIssueRecovery(tx, { companyId: input.companyId, issueId: edge.blockedIssueId });
    }
    return {
      removed: deleted.map((edge) => ({
        relationId: edge.id,
        blockerIssueId: edge.blockerIssueId,
        blockedIssueId: edge.blockedIssueId,
      })),
    };
  });
}
