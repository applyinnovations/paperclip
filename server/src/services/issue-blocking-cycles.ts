import { and, eq, inArray, sql } from "drizzle-orm";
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

/**
 * Serializes every change to a company's `blocks` graph. Cycle checks and
 * cycle repair reason about the whole graph, so a writer that adds or removes
 * edges and a repair that deletes edges must not interleave: a repair planned
 * against a stale graph could delete an edge that a concurrent update just
 * made legitimate. Must be called inside a transaction; the lock is released
 * on commit or rollback.
 */
export async function lockCompanyBlockingGraph(tx: Pick<Db, "execute">, companyId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`issue-blocking-graph:${companyId}`}, 0))`);
}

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
 * the issue it unblocked. Runs under the company blocking-graph lock shared
 * with every blocker write (see lockCompanyBlockingGraph).
 */
export async function repairBlockingCycles(
  db: Db,
  input: { companyId: string; issueIds?: readonly string[]; reason: string },
): Promise<BlockingCycleRepairResult> {
  return db.transaction(async (tx) => {
    // Plan against the graph as it is while no other blocker write can run,
    // so an edge removed concurrently is never mistaken for part of a cycle.
    await lockCompanyBlockingGraph(tx, input.companyId);
    const edges = await loadCompanyBlockingEdges(tx, input.companyId);
    const planned = planBlockingCycleRepair(edges, input.issueIds);
    if (planned.length === 0) return { removed: [] };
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
