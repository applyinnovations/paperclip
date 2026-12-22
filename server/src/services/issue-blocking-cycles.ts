import { and, eq, inArray, sql } from "drizzle-orm";
import { issueRelations, type Db } from "@paperclipai/db";
import { logActivity } from "./activity-log.js";
import { notifyIssueRecovery } from "./issue-recovery-notifications.js";
import { logger } from "../middleware/logger.js";
import {
  findCycleCreatingBlockers,
  planBlockingCycleRepair,
  type BlockingEdge,
} from "./issue-blocking-graph.js";

export { findCycleCreatingBlockers, planBlockingCycleRepair, type BlockingEdge };

type DbReader = Pick<Db, "select">;

function blockingGraphLockKey(companyId: string) {
  return sql`hashtextextended(${`issue-blocking-graph:${companyId}`}, 0)`;
}

/**
 * Taken by every writer that adds or removes `blocks` edges. Cycle repair
 * reasons about the whole graph, so a writer and a repair must not interleave:
 * a repair planned against a stale graph could delete an edge that a
 * concurrent update just made legitimate.
 *
 * Writers take the lock in SHARED mode, so they never wait on each other here
 * and keep the lock behaviour they had before repair existed. Writers already
 * hold issue row locks when they reach this point (the updated issue, a parent
 * being blocked on a child, caller-supplied transactions), so an exclusive
 * writer lock would let one writer hold the graph while waiting on a row held
 * by another writer that is waiting on the graph: a deadlock between two valid
 * updates. Only repair takes the lock exclusively, and repair waits on no
 * issue row locks. Must be called inside a transaction; released on commit or
 * rollback.
 */
export async function lockCompanyBlockingGraph(tx: Pick<Db, "execute">, companyId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock_shared(${blockingGraphLockKey(companyId)})`);
}

/**
 * Exclusive counterpart of lockCompanyBlockingGraph, used only by cycle
 * repair. While held, no blocker writer can add or remove edges, so the repair
 * plan is computed against the graph it deletes from. The holder must not wait
 * on issue row locks: a writer holding issue rows may be queued for the shared
 * lock behind it.
 */
export async function lockCompanyBlockingGraphForRepair(tx: Pick<Db, "execute">, companyId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(${blockingGraphLockKey(companyId)})`);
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
 * the issue it unblocked. Runs under the exclusive company blocking-graph lock
 * (see lockCompanyBlockingGraphForRepair).
 */
export async function repairBlockingCycles(
  db: Db,
  input: { companyId: string; issueIds?: readonly string[]; reason: string },
): Promise<BlockingCycleRepairResult> {
  return db.transaction(async (tx) => {
    // Plan against the graph as it is while no other blocker write can run,
    // so an edge removed concurrently is never mistaken for part of a cycle.
    await lockCompanyBlockingGraphForRepair(tx, input.companyId);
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

/** Candidate blockers that would close a cycle if added as blockers of `issueId`. */
export async function findCycleCreatingBlockersInCompany(
  db: DbReader,
  companyId: string,
  issueId: string,
  candidateBlockerIssueIds: readonly string[],
) {
  if (candidateBlockerIssueIds.length === 0) return [];
  return findCycleCreatingBlockers(await loadCompanyBlockingEdges(db, companyId), issueId, candidateBlockerIssueIds);
}

/**
 * Returns the unresolved blockers still holding `issueId`. A blocking cycle
 * can never resolve on its own, so when an issue is blocked on a wake gate,
 * repair any cycles upstream of it and re-read once before refusing.
 */
export async function unresolvedBlockersAfterCycleRepair<T extends { status: string }>(
  db: Db,
  getRelationSummaries: (issueId: string) => Promise<{ blockedBy: T[] }>,
  input: { companyId: string; issueId: string; pluginId: string },
): Promise<T[]> {
  const readUnresolved = async () =>
    (await getRelationSummaries(input.issueId)).blockedBy.filter((blocker) => blocker.status !== "done");
  const unresolved = await readUnresolved();
  if (unresolved.length === 0) return unresolved;
  const repaired = await repairBlockingCycles(db, {
    companyId: input.companyId,
    issueIds: [input.issueId],
    reason: "plugin_wakeup_blocked",
  });
  if (repaired.removed.length === 0) return unresolved;
  logger.warn(
    { ...input, removed: repaired.removed },
    "broke blocking-relation cycles holding a plugin-requested wake",
  );
  return readUnresolved();
}
