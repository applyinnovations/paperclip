import { agents, heartbeatRuns, issueRecoveryActions, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { maxConcurrentRunsSql } from "./timer-policy.js";

/**
 * A `heartbeat_runs` row waiting on board-only workspace-owner stop
 * confirmation (`workspaceOwnerRecovery.state = 'operator_required'` without
 * a recorded `workspaceOwnerStop` confirmation) is no longer executing agent
 * work and does not occupy an agent's `maxConcurrentRuns` slot. Per-issue
 * exclusivity stays fenced separately via `heartbeat_runs.status = 'running'`,
 * `issues.executionRunId`, `issues.checkoutRunId`, and the active recovery row.
 */
export function runOccupiesConcurrencySlotSql() {
  return sql`not exists (
    select 1 from ${issueRecoveryActions}
    where ${issueRecoveryActions.companyId} = ${heartbeatRuns.companyId}
      and ${issueRecoveryActions.resolvedAt} is null
      and ${issueRecoveryActions.status} in ('active', 'escalated')
      and ${issueRecoveryActions.evidence}->>'runId' = ${heartbeatRuns.id}::text
      and ${issueRecoveryActions.evidence}#>>'{workspaceOwnerRecovery,state}' = 'operator_required'
      and ${issueRecoveryActions.evidence}->'workspaceOwnerStop' is null
  )`;
}

export class AgentRunSlotsFull extends Error {
  constructor(readonly agentId: string, readonly running: number, readonly limit: number) {
    super("The agent already runs as many runs at once as it allows.");
    this.name = "AgentRunSlotsFull";
  }
}

type ClaimingRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "retryOfRunId" | "contextSnapshot">;

export async function assertAgentRunSlotFree(tx: Pick<Db, "select">, run: ClaimingRun) {
  const previousRunId = (run.contextSnapshot as Record<string, unknown> | null)?.previousRunId;
  const replaced = [run.id, run.retryOfRunId, typeof previousRunId === "string" ? previousRunId : null]
    .filter((id): id is string => typeof id === "string" && isUuidLike(id));
  const [running] = await tx.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.agentId, run.agentId), eq(heartbeatRuns.status, "running"),
    runOccupiesConcurrencySlotSql(),
    notInArray(heartbeatRuns.id, replaced)));
  const [agent] = await tx.select({ limit: maxConcurrentRunsSql() }).from(agents)
    .where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  if (!agent) return;
  const count = Number(running?.count ?? 0);
  const limit = Number(agent.limit);
  if (count >= limit) throw new AgentRunSlotsFull(run.agentId, count, limit);
}
