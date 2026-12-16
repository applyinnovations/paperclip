import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  agents,
  agentTaskSessions,
  companies,
  completionContracts,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentLeases,
  heartbeatRuns,
  issues,
  nativeHarnessBackups,
  nativeProviderArtifactReferences,
  nativeProviderArtifacts,
  nativeRunFinalizations,
  nativeRunResults,
  nativeRunnerCheckpoints,
  type Db,
} from "@paperclipai/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { notifyNativeHarnessBackupExpiration } from "../native-harness-backup-expiration-notifications.js";
import { nativeHarnessBackupExpirationService } from "./native-harness-backup-expiration.js";

const HOUR_MS = 60 * 60 * 1000;

export const BREAK_GLASS_DRY_RUN_SQL = `
with cutoff as (
  select now() - interval '6 hours' as ts
),
headers as (
  select c.company_id, c.run_id, c.issue_id,
    r.agent_id, r.native_session_id, r.created_at, r.finished_at, r.status as run_status,
    r.runner_profile_json,
    i.status as issue_status, i.execution_run_id,
    coalesce(i.completed_at, i.cancelled_at) as issue_closed_at
  from native_runner_checkpoints c
  join native_run_finalizations f
    on f.run_id = c.run_id and f.company_id = c.company_id
  join heartbeat_runs r
    on r.id = c.run_id and r.company_id = c.company_id
  join issues i
    on i.id = coalesce(r.native_issue_id, r.issue_id) and i.company_id = r.company_id
  cross join cutoff
  where c.part = 'header'
    and r.finished_at is not null
    and r.finished_at < cutoff.ts
    and r.status not in ('queued', 'scheduled_retry', 'running')
    and f.phase in ('committed', 'terminal_failure')
    and f.lease_owner is null
    and f.recovery_state is null
    and (
      r.runner_profile_json->'nativeControllerRecovery'->>'schema' = 'paperclip.native-controller-recovery.v1'
      and r.runner_profile_json->'nativeControllerRecovery'->'checkpoint' = 'null'::jsonb
    ) is not true
    and i.execution_run_id is distinct from r.id
    and not exists (
      select 1 from environment_leases l
      where l.heartbeat_run_id = r.id
        and l.status in ('active', 'released', 'retained', 'pending_cleanup')
    )
    and not exists (
      select 1 from native_provider_artifact_references par
      where par.company_id = r.company_id and par.run_id = r.id and par.backup_id is null
    )
    and not exists (
      select 1 from native_harness_backups b
      where b.company_id = r.company_id and b.run_id = r.id and b.status in ('pending', 'current')
    )
),
tier1_superseded as (
  select h.company_id, h.run_id
  from headers h
  where h.native_session_id is not null
    and not exists (
      select 1 from agent_task_sessions t
      where t.company_id = h.company_id and t.agent_id = h.agent_id and t.last_run_id = h.run_id
    )
    and exists (
      select 1
      from heartbeat_runs r2
      join native_run_finalizations f2 on f2.run_id = r2.id and f2.company_id = r2.company_id
      where r2.company_id = h.company_id
        and r2.agent_id = h.agent_id
        and r2.native_session_id = h.native_session_id
        and r2.native_issue_id = h.issue_id
        and r2.runtime_mode = 'native'
        and r2.status = 'succeeded'
        and r2.finished_at is not null
        and (r2.created_at, r2.id) > (h.created_at, h.run_id)
        and r2.runner_profile_json->'sessionCheckpoint' is not null
        and r2.runner_profile_json->'sessionCheckpoint' <> 'null'::jsonb
        and f2.phase = 'committed'
        and f2.result_id is not null
        and f2.lease_owner is null
        and f2.recovery_state is null
    )
),
tier2_closed as (
  select h.company_id, h.run_id
  from headers h
  cross join cutoff
  where h.issue_status in ('done', 'cancelled')
    and h.execution_run_id is null
    and h.issue_closed_at is not null
    and h.issue_closed_at < cutoff.ts
    and h.native_session_id is not null
    and not exists (
      select 1 from heartbeat_runs rs
      where rs.company_id = h.company_id
        and rs.agent_id = h.agent_id
        and rs.native_session_id = h.native_session_id
        and (
          rs.status in ('queued', 'scheduled_retry', 'running')
          or rs.finished_at is null
          or rs.finished_at >= cutoff.ts
          or (
            rs.runner_profile_json->'nativeControllerRecovery'->>'schema' = 'paperclip.native-controller-recovery.v1'
            and rs.runner_profile_json->'nativeControllerRecovery'->'checkpoint' = 'null'::jsonb
          ) is true
        )
    )
    and not exists (
      select 1 from heartbeat_runs rs
      left join native_run_finalizations fs on fs.run_id = rs.id
      where rs.company_id = h.company_id
        and rs.agent_id = h.agent_id
        and rs.native_session_id = h.native_session_id
        and (
          fs.run_id is null
          or fs.phase not in ('committed', 'terminal_failure')
          or fs.lease_owner is not null
          or fs.recovery_state is not null
        )
    )
    and not exists (
      select 1 from heartbeat_runs rs
      join issues is2 on is2.id = coalesce(rs.native_issue_id, rs.issue_id) and is2.company_id = rs.company_id
      where rs.company_id = h.company_id
        and rs.agent_id = h.agent_id
        and rs.native_session_id = h.native_session_id
        and (
          is2.status not in ('done', 'cancelled')
          or is2.execution_run_id is not null
          or coalesce(is2.completed_at, is2.cancelled_at) is null
          or coalesce(is2.completed_at, is2.cancelled_at) >= cutoff.ts
        )
    )
    and not exists (
      select 1 from environment_leases l
      where l.company_id = h.company_id
        and l.status in ('active', 'released', 'retained', 'pending_cleanup')
        and (
          l.issue_id = h.issue_id
          or l.metadata->'nativeHarnessBackup'->>'normalizedSessionId' = h.native_session_id::text
          or l.heartbeat_run_id in (
            select rs.id from heartbeat_runs rs
            where rs.company_id = h.company_id and rs.agent_id = h.agent_id and rs.native_session_id = h.native_session_id
          )
        )
    )
    and not exists (
      select 1 from agent_task_sessions t
      where t.company_id = h.company_id
        and t.agent_id = h.agent_id
        and (
          t.session_params_json->>'sessionId' = h.native_session_id::text
          or t.last_run_id in (
            select rs.id from heartbeat_runs rs
            where rs.company_id = h.company_id and rs.agent_id = h.agent_id and rs.native_session_id = h.native_session_id
          )
        )
        and (
          t.updated_at >= cutoff.ts
          or (t.goal_status is not null and t.goal_status <> 'complete')
        )
    )
    and not exists (
      select 1 from native_harness_backups b
      where b.company_id = h.company_id
        and b.status in ('pending', 'current')
        and b.run_id in (
          select rs.id from heartbeat_runs rs
          where rs.company_id = h.company_id and rs.agent_id = h.agent_id and rs.native_session_id = h.native_session_id
        )
    )
),
eligible as (
  select company_id, run_id from tier1_superseded
  union
  select company_id, run_id from tier2_closed
)
select
  count(distinct e.run_id)::int as eligible_runs,
  count(c.part)::int as eligible_rows
from eligible e
join native_runner_checkpoints c
  on c.company_id = e.company_id and c.run_id = e.run_id
`;

const BREAK_GLASS_TIER1_DELETE_SQL = `
with cutoff as (
  select now() - interval '6 hours' as ts
),
candidates as (
  select c.company_id, c.run_id
  from native_runner_checkpoints c
  join native_run_finalizations f
    on f.run_id = c.run_id and f.company_id = c.company_id
  join heartbeat_runs r
    on r.id = c.run_id and r.company_id = c.company_id
  join issues i
    on i.id = coalesce(r.native_issue_id, r.issue_id) and i.company_id = r.company_id
  cross join cutoff
  where c.part = 'header'
    and r.native_session_id is not null
    and r.finished_at is not null
    and r.finished_at < cutoff.ts
    and r.status not in ('queued', 'scheduled_retry', 'running')
    and f.phase in ('committed', 'terminal_failure')
    and f.lease_owner is null
    and f.recovery_state is null
    and (
      r.runner_profile_json->'nativeControllerRecovery'->>'schema' = 'paperclip.native-controller-recovery.v1'
      and r.runner_profile_json->'nativeControllerRecovery'->'checkpoint' = 'null'::jsonb
    ) is not true
    and i.execution_run_id is distinct from r.id
    and not exists (
      select 1 from environment_leases l
      where l.heartbeat_run_id = r.id
        and l.status in ('active', 'released', 'retained', 'pending_cleanup')
    )
    and not exists (
      select 1 from native_provider_artifact_references par
      where par.company_id = r.company_id and par.run_id = r.id and par.backup_id is null
    )
    and not exists (
      select 1 from native_harness_backups b
      where b.company_id = r.company_id and b.run_id = r.id and b.status in ('pending', 'current')
    )
    and not exists (
      select 1 from agent_task_sessions t
      where t.company_id = r.company_id and t.agent_id = r.agent_id and t.last_run_id = r.id
    )
    and exists (
      select 1
      from heartbeat_runs r2
      join native_run_finalizations f2 on f2.run_id = r2.id and f2.company_id = r2.company_id
      where r2.company_id = r.company_id
        and r2.agent_id = r.agent_id
        and r2.native_session_id = r.native_session_id
        and r2.native_issue_id = coalesce(r.native_issue_id, r.issue_id)
        and r2.runtime_mode = 'native'
        and r2.status = 'succeeded'
        and r2.finished_at is not null
        and (r2.created_at, r2.id) > (r.created_at, r.id)
        and r2.runner_profile_json->'sessionCheckpoint' is not null
        and r2.runner_profile_json->'sessionCheckpoint' <> 'null'::jsonb
        and f2.phase = 'committed'
        and f2.result_id is not null
        and f2.lease_owner is null
        and f2.recovery_state is null
    )
  order by c.run_id asc
  limit 200
),
locked as (
  select f.company_id, f.run_id
  from native_run_finalizations f
  join candidates c on c.run_id = f.run_id and c.company_id = f.company_id
  where f.phase in ('committed', 'terminal_failure')
    and f.lease_owner is null
    and f.recovery_state is null
  for update of f skip locked
),
fenced as (
  update native_run_finalizations f
  set controller_generation = f.controller_generation + 1
  from locked l
  where f.company_id = l.company_id and f.run_id = l.run_id
  returning f.company_id, f.run_id
),
deleted as (
  delete from native_runner_checkpoints c
  using fenced f
  where c.company_id = f.company_id and c.run_id = f.run_id
  returning c.run_id
)
select count(distinct run_id)::int as deleted_runs, count(*)::int as deleted_rows from deleted
`;

const BREAK_GLASS_TIER2_DELETE_SQL = `
with cutoff as (
  select now() - interval '6 hours' as ts
),
candidates as (
  select c.company_id, c.run_id, r.agent_id, r.native_session_id
  from native_runner_checkpoints c
  join native_run_finalizations f
    on f.run_id = c.run_id and f.company_id = c.company_id
  join heartbeat_runs r
    on r.id = c.run_id and r.company_id = c.company_id
  join issues i
    on i.id = coalesce(r.native_issue_id, r.issue_id) and i.company_id = r.company_id
  cross join cutoff
  where c.part = 'header'
    and r.native_session_id is not null
    and r.finished_at is not null
    and r.finished_at < cutoff.ts
    and r.status not in ('queued', 'scheduled_retry', 'running')
    and f.phase in ('committed', 'terminal_failure')
    and f.lease_owner is null
    and f.recovery_state is null
    and i.status in ('done', 'cancelled')
    and i.execution_run_id is null
    and coalesce(i.completed_at, i.cancelled_at) is not null
    and coalesce(i.completed_at, i.cancelled_at) < cutoff.ts
    and not exists (
      select 1 from native_provider_artifact_references par
      where par.company_id = r.company_id and par.run_id = r.id and par.backup_id is null
    )
    and not exists (
      select 1 from heartbeat_runs rs
      where rs.company_id = r.company_id
        and rs.agent_id = r.agent_id
        and rs.native_session_id = r.native_session_id
        and (
          rs.status in ('queued', 'scheduled_retry', 'running')
          or rs.finished_at is null
          or rs.finished_at >= cutoff.ts
          or (
            rs.runner_profile_json->'nativeControllerRecovery'->>'schema' = 'paperclip.native-controller-recovery.v1'
            and rs.runner_profile_json->'nativeControllerRecovery'->'checkpoint' = 'null'::jsonb
          ) is true
        )
    )
    and not exists (
      select 1 from heartbeat_runs rs
      left join native_run_finalizations fs on fs.run_id = rs.id
      where rs.company_id = r.company_id
        and rs.agent_id = r.agent_id
        and rs.native_session_id = r.native_session_id
        and (
          fs.run_id is null
          or fs.phase not in ('committed', 'terminal_failure')
          or fs.lease_owner is not null
          or fs.recovery_state is not null
        )
    )
    and not exists (
      select 1 from heartbeat_runs rs
      join issues is2 on is2.id = coalesce(rs.native_issue_id, rs.issue_id) and is2.company_id = rs.company_id
      where rs.company_id = r.company_id
        and rs.agent_id = r.agent_id
        and rs.native_session_id = r.native_session_id
        and (
          is2.status not in ('done', 'cancelled')
          or is2.execution_run_id is not null
          or coalesce(is2.completed_at, is2.cancelled_at) is null
          or coalesce(is2.completed_at, is2.cancelled_at) >= cutoff.ts
        )
    )
    and not exists (
      select 1 from environment_leases l
      where l.company_id = r.company_id
        and l.status in ('active', 'released', 'retained', 'pending_cleanup')
        and (
          l.issue_id = coalesce(r.native_issue_id, r.issue_id)
          or l.metadata->'nativeHarnessBackup'->>'normalizedSessionId' = r.native_session_id::text
          or l.heartbeat_run_id in (
            select rs.id from heartbeat_runs rs
            where rs.company_id = r.company_id and rs.agent_id = r.agent_id and rs.native_session_id = r.native_session_id
          )
        )
    )
    and not exists (
      select 1 from agent_task_sessions t
      where t.company_id = r.company_id
        and t.agent_id = r.agent_id
        and (
          t.session_params_json->>'sessionId' = r.native_session_id::text
          or t.last_run_id in (
            select rs.id from heartbeat_runs rs
            where rs.company_id = r.company_id and rs.agent_id = r.agent_id and rs.native_session_id = r.native_session_id
          )
        )
        and (
          t.updated_at >= cutoff.ts
          or (t.goal_status is not null and t.goal_status <> 'complete')
        )
    )
    and not exists (
      select 1 from native_harness_backups b
      where b.company_id = r.company_id
        and b.status in ('pending', 'current')
        and b.run_id in (
          select rs.id from heartbeat_runs rs
          where rs.company_id = r.company_id and rs.agent_id = r.agent_id and rs.native_session_id = r.native_session_id
        )
    )
  order by c.run_id asc
  limit 200
),
locked as (
  select f.company_id, f.run_id, c.agent_id, c.native_session_id
  from native_run_finalizations f
  join candidates c on c.run_id = f.run_id and c.company_id = f.company_id
  where f.phase in ('committed', 'terminal_failure')
    and f.lease_owner is null
    and f.recovery_state is null
  for update of f skip locked
),
cleared_sessions as (
  delete from agent_task_sessions t
  using locked l
  where t.company_id = l.company_id
    and t.agent_id = l.agent_id
    and (t.last_run_id = l.run_id or t.session_params_json->>'sessionId' = l.native_session_id::text)
    and t.updated_at < (select ts from cutoff)
    and (t.goal_status is null or t.goal_status = 'complete')
  returning t.id
),
fenced as (
  update native_run_finalizations f
  set controller_generation = f.controller_generation + 1
  from locked l
  where f.company_id = l.company_id and f.run_id = l.run_id
  returning f.company_id, f.run_id
),
deleted as (
  delete from native_runner_checkpoints c
  using fenced f
  where c.company_id = f.company_id and c.run_id = f.run_id
  returning c.run_id
)
select
  count(distinct run_id)::int as deleted_runs,
  count(*)::int as deleted_rows,
  (select count(*)::int from cleared_sessions) as cleared_task_sessions
from deleted
`;

describe("native runner checkpoint recurring bounded expiration", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let companyId = "";
  let agentId = "";

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("native-checkpoint-expiration-");
    db = createDb(database.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Checkpoint Expiration Co",
      issuePrefix: `C${companyId.slice(0, 6)}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Checkpoint Agent",
      role: "engineer",
      adapterType: "paperclip_runner",
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  beforeEach(async () => {
    await db.delete(nativeProviderArtifactReferences).where(eq(nativeProviderArtifactReferences.companyId, companyId));
    await db.delete(nativeProviderArtifacts).where(eq(nativeProviderArtifacts.companyId, companyId));
    await db.delete(nativeHarnessBackups).where(eq(nativeHarnessBackups.companyId, companyId));
    await db.delete(environmentLeases).where(eq(environmentLeases.companyId, companyId));
    await db.delete(agentTaskSessions).where(eq(agentTaskSessions.companyId, companyId));
    await db.delete(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.companyId, companyId));
    await db.delete(nativeRunFinalizations).where(eq(nativeRunFinalizations.companyId, companyId));
    await db.delete(nativeRunResults).where(eq(nativeRunResults.companyId, companyId));
    await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(eq(issues.companyId, companyId));
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    await db.delete(completionContracts).where(eq(completionContracts.companyId, companyId));
    await db.delete(issues).where(eq(issues.companyId, companyId));
  });

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function seedCheckpointRun(input: {
    issueId?: string;
    sessionId?: string;
    createdAt: Date;
    finishedAt?: Date | null;
    status?: string;
    phase?: string;
    issueStatus?: string;
    issueClosedAt?: Date | null;
    withSessionCheckpoint?: boolean;
    withResult?: boolean;
    incompleteRecovery?: boolean;
    recoveryState?: string | null;
    leaseOwner?: string | null;
  }) {
    const runId = randomUUID();
    const issueId = input.issueId ?? randomUUID();
    const sessionId = input.sessionId ?? randomUUID();
    const status = input.status ?? "succeeded";
    const finishedAt = input.finishedAt === undefined ? input.createdAt : input.finishedAt;

    if (!input.issueId) {
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: `Issue ${issueId.slice(0, 8)}`,
        status: input.issueStatus ?? "in_progress",
        completedAt: input.issueStatus === "done" ? (input.issueClosedAt ?? finishedAt) : null,
        cancelledAt: input.issueStatus === "cancelled" ? (input.issueClosedAt ?? finishedAt) : null,
      });
    } else if (input.issueStatus !== undefined) {
      await db.update(issues).set({
        status: input.issueStatus,
        completedAt: input.issueStatus === "done" ? (input.issueClosedAt ?? finishedAt) : null,
        cancelledAt: input.issueStatus === "cancelled" ? (input.issueClosedAt ?? finishedAt) : null,
      }).where(eq(issues.id, issueId));
    }

    const runnerProfileJson: Record<string, unknown> = {
      ...(input.withSessionCheckpoint ? { sessionCheckpoint: { sessionId, identity: { runId, sessionId } } } : {}),
      ...(input.incompleteRecovery
        ? { nativeControllerRecovery: { schema: "paperclip.native-controller-recovery.v1", checkpoint: null } }
        : {}),
    };

    let completionContractId: string | null = null;
    if (input.withResult) {
      const [existingContract] = await db
        .select({ id: completionContracts.id })
        .from(completionContracts)
        .where(eq(completionContracts.issueId, issueId))
        .limit(1);
      if (existingContract) {
        completionContractId = existingContract.id;
      } else {
        const [createdContract] = await db.insert(completionContracts).values({
          companyId,
          issueId,
          revision: 1,
          schemaVersion: "v1",
          policyVersion: "v1",
          risk: "low",
          completionAuthority: "agent",
          incompleteCriteriaPolicy: "allow",
          contractJson: { objective: "test" },
          canonicalSha256: `sha256:${issueId.replaceAll("-", "").padEnd(64, "0")}`,
          createdByActorType: "system",
          createdByActorId: "test",
        }).returning({ id: completionContracts.id });
        completionContractId = createdContract.id;
      }
    }
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      issueId,
      nativeIssueId: issueId,
      nativeSessionId: sessionId,
      runtimeMode: "native",
      status,
      completionContractId,
      createdAt: input.createdAt,
      finishedAt,
      runnerProfileJson,
    });

    if (status === "running") {
      await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    }

    let resultId: string | null = null;
    if (input.withResult && completionContractId) {
      const [res] = await db.insert(nativeRunResults).values({
        companyId,
        issueId,
        runId,
        completionContractId,
        serverFingerprint: `fp-${runId}`,
        schemaStatus: "accepted",
        resultJson: { summary: "ok" },
        canonicalSha256: `sha-${runId}`,
      }).returning({ id: nativeRunResults.id });
      resultId = res.id;
    }

    await db.insert(nativeRunFinalizations).values({
      runId,
      companyId,
      issueId,
      phase: input.phase ?? "committed",
      resultId,
      leaseOwner: input.leaseOwner ?? null,
      leaseExpiresAt: input.leaseOwner ? new Date(Date.now() + 60_000) : null,
      recoveryState: input.recoveryState ?? null,
    });

    await db.insert(nativeRunnerCheckpoints).values([
      { companyId, issueId, runId, part: "header", material: { part: "header", runId } },
      { companyId, issueId, runId, part: "cursor", material: { part: "cursor", runId } },
      { companyId, issueId, runId, part: "event:1", material: { part: "event:1", payload: "x".repeat(512) } },
    ]);

    return { db, companyId, agentId, issueId, runId, sessionId };
  }

  it("expires superseded settled runs on open issues after checkpointRetentionHours while keeping the latest resumable checkpoint intact", async () => {
    const now = new Date();
    const tenHoursAgo = new Date(now.getTime() - 10 * HOUR_MS);
    const eightHoursAgo = new Date(now.getTime() - 8 * HOUR_MS);
    const twoHoursAgo = new Date(now.getTime() - 2 * HOUR_MS);
    const sessionId = randomUUID();

    const r1 = await seedCheckpointRun({
      sessionId,
      createdAt: tenHoursAgo,
      finishedAt: tenHoursAgo,
      issueStatus: "in_progress",
      withSessionCheckpoint: true,
      withResult: true,
    });
    const r2 = await seedCheckpointRun({
      issueId: r1.issueId,
      sessionId,
      createdAt: eightHoursAgo,
      finishedAt: eightHoursAgo,
      withSessionCheckpoint: true,
      withResult: true,
    });
    const r3 = await seedCheckpointRun({
      issueId: r1.issueId,
      sessionId,
      createdAt: twoHoursAgo,
      finishedAt: twoHoursAgo,
      withSessionCheckpoint: true,
      withResult: true,
    });

    await r1.db.insert(agentTaskSessions).values({
      companyId: r1.companyId,
      agentId: r1.agentId,
      adapterType: "paperclip_runner",
      taskKey: r1.issueId,
      lastRunId: r3.runId,
      sessionParamsJson: { sessionId },
      updatedAt: twoHoursAgo,
    });

    const service = nativeHarnessBackupExpirationService(r1.db, { checkpointRetentionHours: 6 });
    const dryRun = await service.tickCheckpoints({ dryRun: true, now });
    expect(dryRun.checkpointCandidates).toBe(2);
    expect(dryRun.expiredCheckpoints).toBe(0);

    const expired = await service.tickCheckpoints({ now });
    expect(expired.expiredCheckpoints).toBe(2);
    expect(expired.clearedTaskSessions).toBe(0);

    // R1 and R2 checkpoints are deleted; R3 (latest resumable checkpoint) and agent_task_sessions remain intact.
    expect(await r1.db.select().from(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, r1.runId))).toEqual([]);
    expect(await r1.db.select().from(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, r2.runId))).toEqual([]);
    expect(await r1.db.select().from(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, r3.runId))).toHaveLength(3);
    expect(await r1.db.select().from(agentTaskSessions).where(eq(agentTaskSessions.taskKey, r1.issueId))).toHaveLength(1);

    // Controller generation was bumped for fenced superseded runs.
    const [f1] = await r1.db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, r1.runId));
    expect(f1.controllerGeneration).toBe(1);

    // Next deadline is null: only R3 remains on an open issue (not superseded, not closed) -> zero idle polling!
    expect(await service.nextCheckpointExpirationAt({ now })).toBeNull();
  });

  it("expires closed-issue sessions past checkpointRetentionHours and clears stale agent_task_sessions while protecting recent, goal, live-lease, and active-backup sessions", async () => {
    const now = new Date();
    const eightHoursAgo = new Date(now.getTime() - 8 * HOUR_MS);
    const twoHoursAgo = new Date(now.getTime() - 2 * HOUR_MS);

    // 1. Stale closed issue (8h old, well under 7d!) -> should expire & clear task session.
    const staleClosed = await seedCheckpointRun({
      createdAt: eightHoursAgo,
      finishedAt: eightHoursAgo,
      issueStatus: "done",
      issueClosedAt: eightHoursAgo,
      withSessionCheckpoint: true,
      withResult: true,
    });
    await staleClosed.db.insert(agentTaskSessions).values({
      companyId: staleClosed.companyId,
      agentId: staleClosed.agentId,
      adapterType: "paperclip_runner",
      taskKey: staleClosed.issueId,
      lastRunId: staleClosed.runId,
      sessionParamsJson: { sessionId: staleClosed.sessionId },
      updatedAt: eightHoursAgo,
    });

    // 2. Closed issue with RECENTLY updated agent_task_sessions (2h ago) -> protected until 6h elapse.
    const recentSession = await seedCheckpointRun({
      createdAt: eightHoursAgo,
      finishedAt: eightHoursAgo,
      issueStatus: "done",
      issueClosedAt: eightHoursAgo,
      withSessionCheckpoint: true,
      withResult: true,
    });
    await recentSession.db.insert(agentTaskSessions).values({
      companyId: recentSession.companyId,
      agentId: recentSession.agentId,
      adapterType: "paperclip_runner",
      taskKey: recentSession.issueId,
      lastRunId: recentSession.runId,
      sessionParamsJson: { sessionId: recentSession.sessionId },
      updatedAt: twoHoursAgo,
    });

    // 3. Closed issue with active goal -> protected.
    const activeGoal = await seedCheckpointRun({
      createdAt: eightHoursAgo,
      finishedAt: eightHoursAgo,
      issueStatus: "done",
      issueClosedAt: eightHoursAgo,
      withSessionCheckpoint: true,
      withResult: true,
    });
    await activeGoal.db.insert(agentTaskSessions).values({
      companyId: activeGoal.companyId,
      agentId: activeGoal.agentId,
      adapterType: "paperclip_runner",
      taskKey: activeGoal.issueId,
      lastRunId: activeGoal.runId,
      sessionParamsJson: { sessionId: activeGoal.sessionId },
      goalStatus: "active",
      updatedAt: eightHoursAgo,
    });

    // 4. Closed issue with live environment lease -> protected.
    const liveLease = await seedCheckpointRun({
      createdAt: eightHoursAgo,
      finishedAt: eightHoursAgo,
      issueStatus: "cancelled",
      issueClosedAt: eightHoursAgo,
      withSessionCheckpoint: true,
      withResult: true,
    });
    await liveLease.db.insert(environmentLeases).values({
      companyId: liveLease.companyId,
      issueId: liveLease.issueId,
      heartbeatRunId: liveLease.runId,
      status: "retained",
    });

    const service = nativeHarnessBackupExpirationService(staleClosed.db, { checkpointRetentionHours: 6 });
    const res = await service.tickCheckpoints({ now });
    expect(res.expiredCheckpoints).toBe(1);
    expect(res.clearedTaskSessions).toBe(1);

    expect(await staleClosed.db.select().from(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, staleClosed.runId))).toEqual([]);
    expect(await staleClosed.db.select().from(agentTaskSessions).where(eq(agentTaskSessions.taskKey, staleClosed.issueId))).toEqual([]);

    // Protected runs remain intact.
    expect(await recentSession.db.select().from(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, recentSession.runId))).toHaveLength(3);
    expect(await activeGoal.db.select().from(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, activeGoal.runId))).toHaveLength(3);
    expect(await liveLease.db.select().from(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, liveLease.runId))).toHaveLength(3);

    // Next deadline points exactly to recentSession's updatedAt + 6h + 1ms!
    const nextAt = await service.nextCheckpointExpirationAt({ now });
    expect(nextAt).toBe(twoHoursAgo.getTime() + 6 * HOUR_MS + 1);
  });

  it("expires replaced sessions on open issues once agent_task_sessions points to a newer session", async () => {
    const now = new Date();
    const eightHoursAgo = new Date(now.getTime() - 8 * HOUR_MS);
    const oneHourAgo = new Date(now.getTime() - HOUR_MS);

    const oldSession = await seedCheckpointRun({
      createdAt: eightHoursAgo,
      finishedAt: eightHoursAgo,
      issueStatus: "in_progress",
      withSessionCheckpoint: true,
      withResult: true,
    });
    const newSession = await seedCheckpointRun({
      issueId: oldSession.issueId,
      createdAt: oneHourAgo,
      finishedAt: oneHourAgo,
      withSessionCheckpoint: true,
      withResult: true,
    });
    await oldSession.db.insert(agentTaskSessions).values({
      companyId: oldSession.companyId,
      agentId: oldSession.agentId,
      adapterType: "paperclip_runner",
      taskKey: oldSession.issueId,
      lastRunId: newSession.runId,
      sessionParamsJson: { sessionId: newSession.sessionId },
      updatedAt: oneHourAgo,
    });

    const service = nativeHarnessBackupExpirationService(oldSession.db, { checkpointRetentionHours: 6 });
    const res = await service.tickCheckpoints({ now });
    expect(res.expiredCheckpoints).toBe(1);
    expect(await oldSession.db.select().from(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, oldSession.runId))).toEqual([]);
    expect(await oldSession.db.select().from(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, newSession.runId))).toHaveLength(3);
  });

  it("drains a backlog in bounded batches and wakes automatically on transaction settlement without restart", async () => {
    const now = new Date();
    const eightHoursAgo = new Date(now.getTime() - 8 * HOUR_MS);

    const first = await seedCheckpointRun({
      createdAt: eightHoursAgo,
      finishedAt: eightHoursAgo,
      issueStatus: "done",
      issueClosedAt: eightHoursAgo,
    });
    const second = await seedCheckpointRun({
      createdAt: eightHoursAgo,
      finishedAt: eightHoursAgo,
      issueStatus: "done",
      issueClosedAt: eightHoursAgo,
    });
    // Initially open issue: must NOT be expired during startup pass.
    const laterClosed = await seedCheckpointRun({
      createdAt: eightHoursAgo,
      finishedAt: eightHoursAgo,
      issueStatus: "in_progress",
    });

    const service = nativeHarnessBackupExpirationService(first.db, {
      checkpointRetentionHours: 6,
      maxRemovals: 1,
    });
    const coordinator = createDeliveryWorkCoordinator({
      owner: first.db,
      canRun: () => true,
      onError: (err) => { throw err; },
    });
    const worker = service.registerCheckpointExpiration(coordinator);
    try {
      await vi.waitFor(async () => {
        const remaining = await first.db.select({ runId: nativeRunnerCheckpoints.runId })
          .from(nativeRunnerCheckpoints)
          .where(eq(nativeRunnerCheckpoints.part, "header"));
        expect(remaining.map(r => r.runId)).toEqual([laterClosed.runId]);
      }, { timeout: 10_000 });

      // Worker is now quiet: nextWakeAt() is null because laterClosed is an open issue!
      await vi.waitFor(() => {
        expect(worker.reconciliationSnapshot().reconciled).toBe(true);
      }, { timeout: 5_000 });
      expect(coordinator.nextWakeAt()).toBeNull();

      // Close laterClosed inside a transaction with notifyNativeHarnessBackupExpiration -> worker wakes automatically!
      await first.db.transaction(async tx => {
        await tx.update(issues).set({
          status: "done",
          completedAt: eightHoursAgo,
        }).where(eq(issues.id, laterClosed.issueId));
        await notifyNativeHarnessBackupExpiration(tx, { companyId: laterClosed.companyId, issueId: laterClosed.issueId });
      });

      await vi.waitFor(async () => {
        const remaining = await first.db.select({ runId: nativeRunnerCheckpoints.runId })
          .from(nativeRunnerCheckpoints)
          .where(eq(nativeRunnerCheckpoints.part, "header"));
        expect(remaining).toEqual([]);
      }, { timeout: 10_000 });
    } finally {
      await coordinator.stop();
    }
  });

  it("verifies break-glass dry-run and batched DELETE SQL preserves active, recent, resumable, and artifact-pinned checkpoints", async () => {
    const now = new Date();
    const eightHoursAgo = new Date(now.getTime() - 8 * HOUR_MS);
    const twoHoursAgo = new Date(now.getTime() - 2 * HOUR_MS);
    const sharedSession = randomUUID();

    // Eligible Tier 1: superseded run on open issue.
    const superseded = await seedCheckpointRun({
      sessionId: sharedSession,
      createdAt: eightHoursAgo,
      finishedAt: eightHoursAgo,
      issueStatus: "in_progress",
      withSessionCheckpoint: true,
      withResult: true,
    });
    // Protected latest run on open issue.
    const latestOpen = await seedCheckpointRun({
      issueId: superseded.issueId,
      sessionId: sharedSession,
      createdAt: twoHoursAgo,
      finishedAt: twoHoursAgo,
      withSessionCheckpoint: true,
      withResult: true,
    });
    await superseded.db.insert(agentTaskSessions).values({
      companyId: superseded.companyId,
      agentId: superseded.agentId,
      adapterType: "paperclip_runner",
      taskKey: superseded.issueId,
      lastRunId: latestOpen.runId,
      sessionParamsJson: { sessionId: sharedSession },
      updatedAt: twoHoursAgo,
    });

    // Eligible Tier 2: closed issue 8h ago with stale task session.
    const staleClosed = await seedCheckpointRun({
      createdAt: eightHoursAgo,
      finishedAt: eightHoursAgo,
      issueStatus: "done",
      issueClosedAt: eightHoursAgo,
      withSessionCheckpoint: true,
      withResult: true,
    });
    await staleClosed.db.insert(agentTaskSessions).values({
      companyId: staleClosed.companyId,
      agentId: staleClosed.agentId,
      adapterType: "paperclip_runner",
      taskKey: staleClosed.issueId,
      lastRunId: staleClosed.runId,
      sessionParamsJson: { sessionId: staleClosed.sessionId },
      updatedAt: eightHoursAgo,
    });

    // Protected: closed issue WITH unreleased native_provider_artifact_references run pin!
    const artifactPinned = await seedCheckpointRun({
      createdAt: eightHoursAgo,
      finishedAt: eightHoursAgo,
      issueStatus: "done",
      issueClosedAt: eightHoursAgo,
    });
    const [artifact] = await artifactPinned.db.insert(nativeProviderArtifacts).values({
      companyId: artifactPinned.companyId,
      closureDigest: `sha256:${"a".repeat(64)}`,
      status: "ready",
      descriptor: { schema: "test" },
    }).returning({ id: nativeProviderArtifacts.id });
    await artifactPinned.db.insert(nativeProviderArtifactReferences).values({
      companyId: artifactPinned.companyId,
      artifactId: artifact.id,
      runId: artifactPinned.runId,
      backupId: null,
    });

    // Protected: live running run.
    const live = await seedCheckpointRun({
      createdAt: eightHoursAgo,
      finishedAt: null,
      status: "running",
      phase: "observed",
      leaseOwner: "live-controller",
      issueStatus: "in_progress",
    });

    // Protected: closed issue WITH pending durable backup.
    const backupPinned = await seedCheckpointRun({
      createdAt: eightHoursAgo,
      finishedAt: eightHoursAgo,
      issueStatus: "done",
      issueClosedAt: eightHoursAgo,
    });
    await backupPinned.db.insert(nativeHarnessBackups).values({
      companyId: backupPinned.companyId,
      issueId: backupPinned.issueId,
      runId: backupPinned.runId,
      scopeDigest: "b".repeat(64),
      manifestSha256: `sha256:${"c".repeat(64)}`,
      status: "current",
      reference: { objectKey: "test" },
    });

    const [dryRun] = await superseded.db.$client.unsafe<Array<{ eligible_runs: number; eligible_rows: number }>>(
      BREAK_GLASS_DRY_RUN_SQL,
    );
    expect(dryRun).toEqual({ eligible_runs: 2, eligible_rows: 6 });

    const [tier1] = await superseded.db.$client.unsafe<Array<{ deleted_runs: number; deleted_rows: number }>>(
      BREAK_GLASS_TIER1_DELETE_SQL,
    );
    expect(tier1).toEqual({ deleted_runs: 1, deleted_rows: 3 });

    const [tier2] = await superseded.db.$client.unsafe<Array<{ deleted_runs: number; deleted_rows: number; cleared_task_sessions: number }>>(
      BREAK_GLASS_TIER2_DELETE_SQL,
    );
    expect(tier2).toEqual({ deleted_runs: 1, deleted_rows: 3, cleared_task_sessions: 1 });

    // Confirm exact remaining checkpoint runs.
    const remainingHeaders = await superseded.db
      .select({ runId: nativeRunnerCheckpoints.runId })
      .from(nativeRunnerCheckpoints)
      .where(and(eq(nativeRunnerCheckpoints.companyId, superseded.companyId), eq(nativeRunnerCheckpoints.part, "header")));
    expect(new Set(remainingHeaders.map(r => r.runId))).toEqual(
      new Set([latestOpen.runId, artifactPinned.runId, live.runId, backupPinned.runId]),
    );
  });

  it("refuses deleting a checkpoint when unreleased native_provider_artifact_references exist without storage, and preserves >100 run family bound", async () => {
    const now = new Date();
    const eightHoursAgo = new Date(now.getTime() - 8 * HOUR_MS);

    const artifactPinned = await seedCheckpointRun({
      createdAt: eightHoursAgo,
      finishedAt: eightHoursAgo,
      issueStatus: "done",
      issueClosedAt: eightHoursAgo,
    });
    const [artifact] = await artifactPinned.db.insert(nativeProviderArtifacts).values({
      companyId: artifactPinned.companyId,
      closureDigest: `sha256:${"d".repeat(64)}`,
      status: "ready",
      descriptor: { schema: "test" },
    }).returning({ id: nativeProviderArtifacts.id });
    await artifactPinned.db.insert(nativeProviderArtifactReferences).values({
      companyId: artifactPinned.companyId,
      artifactId: artifact.id,
      runId: artifactPinned.runId,
      backupId: null,
    });

    // Without storage configured, retirement writes the marker and fails safely before deleting checkpoint rows or artifact refs.
    const noStorageService = nativeHarnessBackupExpirationService(artifactPinned.db, { checkpointRetentionHours: 6 });
    const firstPass = await noStorageService.tickCheckpoints({ now });
    expect(firstPass.failed).toBe(1);
    expect(firstPass.expiredCheckpoints).toBe(0);
    expect(await artifactPinned.db.select().from(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, artifactPinned.runId))).toHaveLength(3);
    expect(await artifactPinned.db.select().from(nativeProviderArtifactReferences).where(eq(nativeProviderArtifactReferences.runId, artifactPinned.runId))).toHaveLength(1);

    // Oversized non-superseded session family (>100 runs) stays untouched.
    const oversized = await seedCheckpointRun({
      createdAt: eightHoursAgo,
      finishedAt: eightHoursAgo,
      status: "failed",
      phase: "terminal_failure",
      issueStatus: "done",
      issueClosedAt: eightHoursAgo,
    });
    const relatives = Array.from({ length: 100 }, () => randomUUID());
    await oversized.db.insert(heartbeatRuns).values(relatives.map(id => ({
      id,
      companyId: oversized.companyId,
      agentId: oversized.agentId,
      issueId: oversized.issueId,
      nativeIssueId: oversized.issueId,
      nativeSessionId: oversized.sessionId,
      runtimeMode: "native",
      status: "failed",
      finishedAt: eightHoursAgo,
    })));
    await oversized.db.insert(nativeRunFinalizations).values(relatives.map(runId => ({
      runId,
      companyId: oversized.companyId,
      issueId: oversized.issueId,
      phase: "terminal_failure",
    })));

    const secondPass = await noStorageService.tickCheckpoints({ now });
    expect(secondPass.expiredCheckpoints).toBe(0);
    expect(await oversized.db.select().from(nativeRunnerCheckpoints).where(eq(nativeRunnerCheckpoints.runId, oversized.runId))).toHaveLength(3);
  });
});
