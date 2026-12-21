import { agents, heartbeatRuns, issueRecoveryActions, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, eq, notInArray, sql } from "drizzle-orm";
import {
  externalOverlapSubqueriesSql,
  extractSingleSqlRow,
  resolveExternalOverlapCheck,
  type ExternalAdmissionTransaction,
} from "../../modules/external-agents/index.js";
import { parseHeartbeatPolicy } from "./timer-policy.js";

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
type AgentPolicyRow = Pick<typeof agents.$inferSelect, "adapterType" | "adapterConfig" | "runtimeConfig">;

function buildReplacedRunIds(run: ClaimingRun): string[] {
  const previousRunId = (run.contextSnapshot as Record<string, unknown> | null)?.previousRunId;
  return [run.id, run.retryOfRunId, typeof previousRunId === "string" ? previousRunId : null]
    .filter((id): id is string => typeof id === "string" && isUuidLike(id));
}

function runningCountWhereSql(run: ClaimingRun) {
  const replaced = buildReplacedRunIds(run);
  return and(
    eq(heartbeatRuns.companyId, run.companyId),
    eq(heartbeatRuns.agentId, run.agentId),
    eq(heartbeatRuns.status, "running"),
    runOccupiesConcurrencySlotSql(),
    replaced.length > 0 ? notInArray(heartbeatRuns.id, replaced) : undefined,
  );
}

function parseJsonColumn(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Refuses the claim when the agent's running runs already fill its cap at `now`: the same
 * `parseHeartbeatPolicy(agent, now).maxConcurrentRuns` `startNextQueuedRunForAgent` claims under,
 * so an active `heartbeat.concurrencySchedule` window raises or lowers it alike. */
export async function assertAgentRunSlotFree(tx: Pick<Db, "select">, run: ClaimingRun, now = new Date()) {
  const [row] = await tx
    .select({
      adapterType: agents.adapterType,
      adapterConfig: agents.adapterConfig,
      runtimeConfig: agents.runtimeConfig,
      count: sql<number>`(SELECT count(*)::int FROM ${heartbeatRuns} WHERE ${runningCountWhereSql(run)})`,
    })
    .from(agents)
    .where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  if (!row) return;
  const count = Number(row.count ?? 0);
  const limit = parseHeartbeatPolicy(row, now).maxConcurrentRuns;
  if (count >= limit) throw new AgentRunSlotsFull(run.agentId, count, limit);
}

export async function assertNoExternalOverlapAndRunSlotFree(
  tx: ExternalAdmissionTransaction,
  run: ClaimingRun,
  now = new Date(),
): Promise<void> {
  type Row = {
    hasHold: boolean;
    hasMuse: boolean;
    dotBindingId: string | null;
    hasClaimed: boolean;
    runningCount: number;
    agentPolicy: AgentPolicyRow | string | null;
  };
  const rows = await tx.execute<Row>(sql`
    SELECT
      ${externalOverlapSubqueriesSql(run.companyId, run.agentId)},
      (
        SELECT count(*)::int FROM ${heartbeatRuns}
        WHERE ${runningCountWhereSql(run)}
      ) AS "runningCount",
      (
        SELECT jsonb_build_object(
          'adapterType', ${agents.adapterType},
          'adapterConfig', ${agents.adapterConfig},
          'runtimeConfig', ${agents.runtimeConfig}
        ) FROM ${agents}
        WHERE ${agents.id} = ${run.agentId} AND ${agents.companyId} = ${run.companyId}
      ) AS "agentPolicy"
  `);
  const row = extractSingleSqlRow<Row>(rows, "assertNoExternalOverlapAndRunSlotFree");
  await resolveExternalOverlapCheck(tx, run.companyId, run.agentId, {
    hasHold: Boolean(row.hasHold),
    hasMuse: Boolean(row.hasMuse),
    dotBindingId: row.dotBindingId ?? null,
    hasClaimed: Boolean(row.hasClaimed),
  });
  const agentPolicy = parseJsonColumn(row.agentPolicy) as AgentPolicyRow | null;
  if (!agentPolicy || typeof agentPolicy !== "object") return;
  const count = Number(row.runningCount ?? 0);
  // Same cap as `assertAgentRunSlotFree`: `heartbeat.concurrencySchedule` applies at `now`.
  const limit = parseHeartbeatPolicy(agentPolicy, now).maxConcurrentRuns;
  if (count >= limit) throw new AgentRunSlotsFull(run.agentId, count, limit);
}
