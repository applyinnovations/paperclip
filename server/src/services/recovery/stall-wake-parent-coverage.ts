import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { waiterStallWakeSetup } from "./stall-wake-setup-prerequisites.js";

type Stall = { companyId: string; issueId: string; actionId: string; parentId: string | null };
type Parent = Pick<typeof issues.$inferSelect, "id" | "assigneeAgentId" | "executionWorkspaceId">;

export async function failedStallDeliveries(db: Db, stall: Stall, waiterId: string) {
  const [failed] = await db.select({
    runs: sql<number>`count(*)::int`,
    lastAt: sql<string | null>`max(coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt}))`,
  }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, stall.companyId), eq(heartbeatRuns.status, "failed"),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${waiterId}`,
      sql`${heartbeatRuns.contextSnapshot}#>>'{blockerStall,stalledIssueId}' = ${stall.issueId}`,
      sql`${heartbeatRuns.contextSnapshot}#>>'{blockerStall,recoveryAction,id}' = ${stall.actionId}`));
  return failed;
}

// A delivered parent is absent from the waiter page. Check it independently,
// including on sibling-only sweeps, and reconsider on the next pass.
export async function parentCoversStall(db: Db, stall: Stall, policy: {
  statuses: string[];
  maxFailures: number;
  acceptsWakes: (agentId: string) => Promise<boolean>;
  workspaceRefusesStart: (db: Db, companyId: string, parent: Parent) => Promise<boolean>;
}) {
  if (!stall.parentId || stall.parentId === stall.issueId) return false;
  const [parent] = await db.select({ id: issues.id, assigneeAgentId: issues.assigneeAgentId,
    executionWorkspaceId: issues.executionWorkspaceId }).from(issues)
    .where(and(eq(issues.companyId, stall.companyId), eq(issues.id, stall.parentId),
      inArray(issues.status, policy.statuses), isNull(issues.hiddenAt), isNotNull(issues.assigneeAgentId)));
  if (!parent?.assigneeAgentId || !(await policy.acceptsWakes(parent.assigneeAgentId))) return false;
  if (await waiterStallWakeSetup(db, stall.companyId, parent).settledByDeterministicFailure()) return false;
  if (await policy.workspaceRefusesStart(db, stall.companyId, parent)) return false;
  const failed = await failedStallDeliveries(db, stall, parent.id);
  return Number(failed?.runs ?? 0) < policy.maxFailures;
}
