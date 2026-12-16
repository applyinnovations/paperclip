import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  agentTaskSessions,
  environmentLeases,
  heartbeatRuns,
  issues,
  nativeHarnessBackups,
  nativeProviderArtifactReferences,
  nativeRunFinalizations,
  nativeRunnerCheckpoints,
  type Db,
} from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import type { StorageService } from "../../storage/types.js";
import { notifyExternalConversationSettlement } from "../external-conversation-settlement-notifications.js";
import { releaseExpiredNativeProviderArtifactRun } from "./native-provider-artifacts.js";
import {
  MAX_NATIVE_CHECKPOINT_RETIREMENT_RUNS,
  nativeCheckpointRetirement,
  readNativeCheckpointRetirement,
  type NativeCheckpointRetirement,
} from "./native-runner-checkpoint-retirement.js";

export const NATIVE_CHECKPOINT_RETENTION_DEFAULT_HOURS = 6;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const LIVE_RUN_STATUSES = ["queued", "scheduled_retry", "running"];
const SETTLED_FINALIZATION_PHASES = ["committed", "terminal_failure"];
const LIVE_LEASE_STATUSES = ["active", "released", "retained", "pending_cleanup"];
const CLOSED_ISSUE_STATUSES = ["done", "cancelled"];
const ACTIVE_BACKUP_STATUSES = ["pending", "current"];

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type SessionRetentionBlockerFn = (
  tx: Tx,
  input: {
    scopeDigest: string | null;
    identity: { runId: string; normalizedSessionId: string; environmentLeaseId: string | null };
    closedBefore: Date;
    checkpoint?: boolean;
  },
) => Promise<
  | { reason: string }
  | { companyId: string; agentId: string; runIds: string[]; issueIds: string[]; closedAt: number }
>;

export type CheckpointExpirationCounters = {
  checkpointCandidates: number;
  expiredCheckpoints: number;
  clearedTaskSessions: number;
  failed: number;
  truncated: boolean;
};

type CheckpointCandidateRow = {
  run_id: string;
  company_id: string;
  agent_id: string;
  issue_id: string | null;
  session_id: string | null;
  created_at: Date;
  finished_at: Date | null;
  retirement: Record<string, unknown> | null;
  issue_closed: boolean;
  superseded_by_newer_run: boolean;
  session_replaced_on_issue: boolean;
};

const SUPERSEDED_BY_NEWER_RUN_SQL = `
  exists (
    select 1
    from heartbeat_runs r2
    join native_run_finalizations f2
      on f2.run_id = r2.id and f2.company_id = r2.company_id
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
`;

const SESSION_REPLACED_ON_ISSUE_SQL = `
  exists (
    select 1
    from agent_task_sessions t
    where t.company_id = r.company_id
      and t.agent_id = r.agent_id
      and t.adapter_type = 'paperclip_runner'
      and t.task_key = coalesce(r.native_issue_id, r.issue_id)::text
      and t.last_run_id is not null
      and t.last_run_id <> r.id
      and t.session_params_json->>'sessionId' is distinct from r.native_session_id::text
  )
`;

const CANDIDATE_CHECKPOINTS_SQL = `
  select
    c.run_id,
    r.company_id,
    r.agent_id,
    coalesce(r.native_issue_id, r.issue_id) as issue_id,
    r.native_session_id as session_id,
    r.created_at,
    r.finished_at,
    case when c.material->>'schema' like 'paperclip.native-runner-checkpoint-retirement.%'
      then c.material else null end as retirement,
    (i.status in ('done', 'cancelled')) is true as issue_closed,
    ${SUPERSEDED_BY_NEWER_RUN_SQL} as superseded_by_newer_run,
    ${SESSION_REPLACED_ON_ISSUE_SQL} as session_replaced_on_issue
  from native_runner_checkpoints c
  join native_run_finalizations f
    on f.run_id = c.run_id and f.company_id = c.company_id
  join heartbeat_runs r
    on r.id = f.run_id and r.company_id = f.company_id
  left join issues i
    on i.id = coalesce(r.native_issue_id, r.issue_id) and i.company_id = r.company_id
  where c.part = 'header'
    and ($1::uuid is null or c.run_id > $1::uuid)
    and f.phase in ('committed', 'terminal_failure')
    and f.lease_owner is null
    and f.recovery_state is null
    and (
      c.material->>'schema' like 'paperclip.native-runner-checkpoint-retirement.%'
      or (
        r.finished_at < $2::timestamptz
        and (
          i.status in ('done', 'cancelled')
          or ${SUPERSEDED_BY_NEWER_RUN_SQL}
          or ${SESSION_REPLACED_ON_ISSUE_SQL}
        )
      )
    )
  order by c.run_id asc
  limit $3::int
`;

const NEXT_CHECKPOINT_DEADLINE_SQL = `
  with candidates as (
    select
      c.run_id,
      r.company_id,
      r.agent_id,
      coalesce(r.native_issue_id, r.issue_id) as issue_id,
      r.native_session_id as session_id,
      r.created_at,
      r.finished_at,
      i.status as issue_status,
      i.execution_run_id,
      coalesce(i.completed_at, i.cancelled_at) as issue_closed_at,
      ${SUPERSEDED_BY_NEWER_RUN_SQL} as superseded,
      ${SESSION_REPLACED_ON_ISSUE_SQL} as replaced,
      (
        select max(t.updated_at)
        from agent_task_sessions t
        where t.company_id = r.company_id
          and t.agent_id = r.agent_id
          and (
            t.last_run_id = r.id
            or t.session_params_json->>'sessionId' = r.native_session_id::text
          )
      ) as session_updated_at,
      exists (
        select 1
        from agent_task_sessions t
        where t.company_id = r.company_id
          and t.agent_id = r.agent_id
          and (
            t.last_run_id = r.id
            or t.session_params_json->>'sessionId' = r.native_session_id::text
          )
          and t.goal_status is not null
          and t.goal_status <> 'complete'
      ) as has_active_goal,
      exists (
        select 1
        from agent_task_sessions t
        where t.company_id = r.company_id
          and t.agent_id = r.agent_id
          and t.last_run_id = r.id
      ) as is_last_run,
      exists (
        select 1
        from environment_leases l
        where l.heartbeat_run_id = r.id
          and l.status in ('active', 'released', 'retained', 'pending_cleanup')
      ) as has_live_lease,
      exists (
        select 1
        from native_harness_backups b
        where b.company_id = r.company_id
          and b.run_id = r.id
          and b.status in ('pending', 'current')
      ) as has_active_backup
    from native_runner_checkpoints c
    join native_run_finalizations f
      on f.run_id = c.run_id and f.company_id = c.company_id
    join heartbeat_runs r
      on r.id = f.run_id and r.company_id = f.company_id
    left join issues i
      on i.id = coalesce(r.native_issue_id, r.issue_id) and i.company_id = r.company_id
    where c.part = 'header'
      and coalesce(c.material->>'schema', '') not like 'paperclip.native-runner-checkpoint-retirement.%'
      and f.phase in ('committed', 'terminal_failure')
      and f.lease_owner is null
      and f.recovery_state is null
      and r.finished_at is not null
      and r.native_session_id is not null
      and r.status not in ('queued', 'scheduled_retry', 'running')
      and (
        r.runner_profile_json->'nativeControllerRecovery'->>'schema' = 'paperclip.native-controller-recovery.v1'
        and r.runner_profile_json->'nativeControllerRecovery'->'checkpoint' = 'null'::jsonb
      ) is not true
  ),
  anchors as (
    -- Superseded runs waiting only on checkpoint retention age
    select finished_at as anchor_at
    from candidates
    where superseded
      and not is_last_run
      and not has_live_lease
      and not has_active_backup
      and execution_run_id is distinct from run_id
      and finished_at >= $1::timestamptz
    union all
    -- Closed-issue sessions waiting only on checkpoint retention age
    select greatest(finished_at, issue_closed_at, coalesce(session_updated_at, finished_at)) as anchor_at
    from candidates
    where issue_status in ('done', 'cancelled')
      and execution_run_id is null
      and issue_closed_at is not null
      and not has_live_lease
      and not has_active_goal
      and not (session_updated_at is not null and has_active_backup)
      and greatest(finished_at, issue_closed_at, coalesce(session_updated_at, finished_at)) >= $1::timestamptz
    union all
    -- Open-issue replaced sessions waiting only on checkpoint retention age
    select finished_at as anchor_at
    from candidates
    where replaced
      and session_updated_at is null
      and not has_live_lease
      and not has_active_backup
      and execution_run_id is distinct from run_id
      and finished_at >= $1::timestamptz
  )
  select (extract(epoch from min(anchor_at)) * 1000)::float8 as earliest_anchor_ms
  from anchors
`;

const NEXT_DURABLE_BACKUP_DEADLINE_SQL = `
  with anchors as (
    select b.updated_at as anchor_at
    from native_harness_backups b
    where b.status in ('pending', 'superseded')
      and b.updated_at >= $1::timestamptz
    union all
    select greatest(b.created_at, coalesce(i.completed_at, i.cancelled_at)) as anchor_at
    from native_harness_backups b
    join heartbeat_runs r on r.id = b.run_id and r.company_id = b.company_id
    join issues i on i.id = coalesce(r.native_issue_id, r.issue_id) and i.company_id = r.company_id
    where b.status = 'current'
      and i.status in ('done', 'cancelled')
      and i.execution_run_id is null
      and coalesce(i.completed_at, i.cancelled_at) is not null
      and greatest(b.created_at, coalesce(i.completed_at, i.cancelled_at)) >= $1::timestamptz
  )
  select (extract(epoch from min(anchor_at)) * 1000)::float8 as earliest_anchor_ms
  from anchors
`;

export function checkpointRetentionMsFromHours(hours?: number): number {
  return Math.max(1, hours ?? NATIVE_CHECKPOINT_RETENTION_DEFAULT_HOURS) * HOUR_MS;
}

async function retireSupersededCheckpointInTx(
  tx: Tx,
  input: {
    companyId: string;
    runId: string;
    sessionId: string;
    checkpointBefore: Date;
    dryRun: boolean;
  },
  result: CheckpointExpirationCounters,
): Promise<NativeCheckpointRetirement | null> {
  const [finalization] = await tx
    .select({
      phase: nativeRunFinalizations.phase,
      leaseOwner: nativeRunFinalizations.leaseOwner,
      recoveryState: nativeRunFinalizations.recoveryState,
    })
    .from(nativeRunFinalizations)
    .where(and(
      eq(nativeRunFinalizations.companyId, input.companyId),
      eq(nativeRunFinalizations.runId, input.runId),
    ))
    .for("update");
  if (
    !finalization
    || !SETTLED_FINALIZATION_PHASES.includes(finalization.phase)
    || finalization.leaseOwner !== null
    || finalization.recoveryState !== null
  ) {
    return null;
  }

  const [run] = await tx
    .select({
      id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      status: heartbeatRuns.status,
      createdAt: heartbeatRuns.createdAt,
      finishedAt: heartbeatRuns.finishedAt,
      nativeSessionId: heartbeatRuns.nativeSessionId,
      issueId: sql<string | null>`coalesce(${heartbeatRuns.nativeIssueId}, ${heartbeatRuns.issueId})`,
      incompleteRecovery: sql<boolean>`(${heartbeatRuns.runnerProfileJson}->'nativeControllerRecovery'->>'schema' = 'paperclip.native-controller-recovery.v1'
        and ${heartbeatRuns.runnerProfileJson}->'nativeControllerRecovery'->'checkpoint' = 'null'::jsonb) is true`,
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, input.runId)));
  if (
    !run
    || !run.issueId
    || run.nativeSessionId !== input.sessionId
    || LIVE_RUN_STATUSES.includes(run.status)
    || !run.finishedAt
    || run.finishedAt >= input.checkpointBefore
    || run.incompleteRecovery
  ) {
    return null;
  }

  const [issue] = await tx
    .select({ executionRunId: issues.executionRunId })
    .from(issues)
    .where(and(eq(issues.companyId, input.companyId), eq(issues.id, run.issueId)))
    .for("share");
  if (!issue || issue.executionRunId === run.id) return null;

  const [liveLease] = await tx
    .select({ id: environmentLeases.id })
    .from(environmentLeases)
    .where(and(
      eq(environmentLeases.heartbeatRunId, run.id),
      inArray(environmentLeases.status, LIVE_LEASE_STATUSES),
    ))
    .limit(1);
  if (liveLease) return null;

  const [activeBackup] = await tx
    .select({ id: nativeHarnessBackups.id })
    .from(nativeHarnessBackups)
    .where(and(
      eq(nativeHarnessBackups.companyId, input.companyId),
      eq(nativeHarnessBackups.runId, run.id),
      inArray(nativeHarnessBackups.status, ACTIVE_BACKUP_STATUSES),
    ))
    .limit(1);
  if (activeBackup) return null;

  const [selectedRun] = await tx
    .select({ id: agentTaskSessions.id })
    .from(agentTaskSessions)
    .where(and(
      eq(agentTaskSessions.companyId, input.companyId),
      eq(agentTaskSessions.agentId, run.agentId),
      eq(agentTaskSessions.lastRunId, run.id),
    ))
    .limit(1);
  if (selectedRun) return null;

  const [newer] = await tx
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .innerJoin(
      nativeRunFinalizations,
      and(
        eq(nativeRunFinalizations.runId, heartbeatRuns.id),
        eq(nativeRunFinalizations.companyId, heartbeatRuns.companyId),
      ),
    )
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.agentId, run.agentId),
      eq(heartbeatRuns.nativeSessionId, input.sessionId),
      eq(heartbeatRuns.nativeIssueId, run.issueId),
      eq(heartbeatRuns.runtimeMode, "native"),
      eq(heartbeatRuns.status, "succeeded"),
      sql`${heartbeatRuns.finishedAt} is not null`,
      sql`(${heartbeatRuns.createdAt}, ${heartbeatRuns.id}) > (${run.createdAt.toISOString()}::timestamptz, ${run.id}::uuid)`,
      sql`${heartbeatRuns.runnerProfileJson}->'sessionCheckpoint' is not null`,
      sql`${heartbeatRuns.runnerProfileJson}->'sessionCheckpoint' <> 'null'::jsonb`,
      eq(nativeRunFinalizations.phase, "committed"),
      sql`${nativeRunFinalizations.resultId} is not null`,
      isNull(nativeRunFinalizations.leaseOwner),
      isNull(nativeRunFinalizations.recoveryState),
    ))
    .limit(1);
  if (!newer) return null;

  result.checkpointCandidates++;
  if (input.dryRun) return null;

  await tx
    .update(nativeRunFinalizations)
    .set({ controllerGeneration: sql`${nativeRunFinalizations.controllerGeneration} + 1` })
    .where(and(
      eq(nativeRunFinalizations.companyId, input.companyId),
      eq(nativeRunFinalizations.runId, run.id),
    ));
  const retired = nativeCheckpointRetirement({
    companyId: input.companyId,
    agentId: run.agentId,
    sessionId: input.sessionId,
    runIds: [run.id],
  });
  await tx
    .update(nativeRunnerCheckpoints)
    .set({ material: retired, updatedAt: new Date() })
    .where(and(
      eq(nativeRunnerCheckpoints.companyId, input.companyId),
      eq(nativeRunnerCheckpoints.runId, run.id),
      eq(nativeRunnerCheckpoints.part, "header"),
    ));
  return retired;
}

async function retireReplacedSessionCheckpointInTx(
  tx: Tx,
  input: {
    companyId: string;
    runId: string;
    sessionId: string;
    checkpointBefore: Date;
    dryRun: boolean;
  },
  result: CheckpointExpirationCounters,
): Promise<NativeCheckpointRetirement | null> {
  const [owner] = await tx
    .select({ companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, input.runId)));
  if (!owner) return null;

  const runs = await tx
    .select({
      id: heartbeatRuns.id,
      status: heartbeatRuns.status,
      finishedAt: heartbeatRuns.finishedAt,
      incompleteRecovery: sql<boolean>`(${heartbeatRuns.runnerProfileJson}->'nativeControllerRecovery'->>'schema' = 'paperclip.native-controller-recovery.v1'
        and ${heartbeatRuns.runnerProfileJson}->'nativeControllerRecovery'->'checkpoint' = 'null'::jsonb) is true`,
      issueId: sql<string | null>`coalesce(${heartbeatRuns.nativeIssueId}, ${heartbeatRuns.issueId})`,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, owner.companyId),
      eq(heartbeatRuns.agentId, owner.agentId),
      eq(heartbeatRuns.nativeSessionId, input.sessionId),
    ));
  if (
    runs.length === 0
    || runs.length > MAX_NATIVE_CHECKPOINT_RETIREMENT_RUNS
    || runs.some(run => LIVE_RUN_STATUSES.includes(run.status) || !run.finishedAt || run.finishedAt >= input.checkpointBefore || run.incompleteRecovery)
  ) {
    return null;
  }

  const issueIds = [...new Set(runs.map(run => run.issueId).filter((id): id is string => Boolean(id)))];
  if (issueIds.length === 0) return null;
  const issueRows = await tx
    .select({ id: issues.id, executionRunId: issues.executionRunId })
    .from(issues)
    .where(and(eq(issues.companyId, owner.companyId), inArray(issues.id, issueIds)))
    .for("share");
  if (issueRows.length !== issueIds.length) return null;

  const runIds = runs.map(run => run.id).sort();
  if (issueRows.some(issue => issue.executionRunId !== null && runIds.includes(issue.executionRunId))) {
    return null;
  }

  const finalizations = await tx
    .select({
      phase: nativeRunFinalizations.phase,
      leaseOwner: nativeRunFinalizations.leaseOwner,
      recoveryState: nativeRunFinalizations.recoveryState,
    })
    .from(nativeRunFinalizations)
    .where(inArray(nativeRunFinalizations.runId, runIds))
    .orderBy(asc(nativeRunFinalizations.runId))
    .for("update");
  if (
    finalizations.length !== runIds.length
    || finalizations.some(row => !SETTLED_FINALIZATION_PHASES.includes(row.phase) || row.leaseOwner !== null || row.recoveryState !== null)
  ) {
    return null;
  }

  const [lease] = await tx
    .select({ id: environmentLeases.id })
    .from(environmentLeases)
    .where(and(
      inArray(environmentLeases.status, LIVE_LEASE_STATUSES),
      or(
        inArray(environmentLeases.heartbeatRunId, runIds),
        and(
          eq(environmentLeases.companyId, owner.companyId),
          sql`${environmentLeases.metadata}->'nativeHarnessBackup'->>'normalizedSessionId' = ${input.sessionId}`,
        )!,
      ),
    ))
    .limit(1);
  if (lease) return null;

  const [activeBackup] = await tx
    .select({ id: nativeHarnessBackups.id })
    .from(nativeHarnessBackups)
    .where(and(
      eq(nativeHarnessBackups.companyId, owner.companyId),
      inArray(nativeHarnessBackups.runId, runIds),
      inArray(nativeHarnessBackups.status, ACTIVE_BACKUP_STATUSES),
    ))
    .limit(1);
  if (activeBackup) return null;

  const [referencingSession] = await tx
    .select({ id: agentTaskSessions.id })
    .from(agentTaskSessions)
    .where(and(
      eq(agentTaskSessions.companyId, owner.companyId),
      eq(agentTaskSessions.agentId, owner.agentId),
      or(
        inArray(agentTaskSessions.lastRunId, runIds),
        sql`${agentTaskSessions.sessionParamsJson}->>'sessionId' = ${input.sessionId}`,
      ),
    ))
    .limit(1);
  if (referencingSession) return null;

  const replacementSessions = await tx
    .select({ taskKey: agentTaskSessions.taskKey })
    .from(agentTaskSessions)
    .where(and(
      eq(agentTaskSessions.companyId, owner.companyId),
      eq(agentTaskSessions.agentId, owner.agentId),
      eq(agentTaskSessions.adapterType, "paperclip_runner"),
      inArray(agentTaskSessions.taskKey, issueIds),
      sql`${agentTaskSessions.lastRunId} is not null`,
      sql`${agentTaskSessions.sessionParamsJson}->>'sessionId' is distinct from ${input.sessionId}`,
    ));
  if (new Set(replacementSessions.map(row => row.taskKey)).size !== issueIds.length) return null;

  result.checkpointCandidates++;
  if (input.dryRun) return null;

  await tx
    .update(nativeRunFinalizations)
    .set({ controllerGeneration: sql`${nativeRunFinalizations.controllerGeneration} + 1` })
    .where(inArray(nativeRunFinalizations.runId, runIds));
  const retired = nativeCheckpointRetirement({
    companyId: owner.companyId,
    agentId: owner.agentId,
    sessionId: input.sessionId,
    runIds,
  });
  await tx
    .update(nativeRunnerCheckpoints)
    .set({ material: retired, updatedAt: new Date() })
    .where(and(
      eq(nativeRunnerCheckpoints.companyId, owner.companyId),
      inArray(nativeRunnerCheckpoints.runId, runIds),
      eq(nativeRunnerCheckpoints.part, "header"),
    ));
  return retired;
}

async function retireClosedSessionCheckpointInTx(
  tx: Tx,
  input: {
    runId: string;
    sessionId: string;
    checkpointBefore: Date;
    dryRun: boolean;
    sessionRetentionBlocker: SessionRetentionBlockerFn;
  },
  result: CheckpointExpirationCounters,
): Promise<NativeCheckpointRetirement | null> {
  const blocker = await input.sessionRetentionBlocker(tx, {
    scopeDigest: null,
    checkpoint: true,
    closedBefore: input.checkpointBefore,
    identity: { runId: input.runId, normalizedSessionId: input.sessionId, environmentLeaseId: null },
  });
  if ("reason" in blocker || blocker.runIds.length > MAX_NATIVE_CHECKPOINT_RETIREMENT_RUNS) return null;

  const matchingSessions = await tx
    .select({
      id: agentTaskSessions.id,
      updatedAt: agentTaskSessions.updatedAt,
      goalStatus: agentTaskSessions.goalStatus,
    })
    .from(agentTaskSessions)
    .where(and(
      eq(agentTaskSessions.companyId, blocker.companyId),
      eq(agentTaskSessions.agentId, blocker.agentId),
      or(
        inArray(agentTaskSessions.lastRunId, blocker.runIds),
        sql`${agentTaskSessions.sessionParamsJson}->>'sessionId' = ${input.sessionId}`,
      ),
    ));

  if (matchingSessions.length > 0) {
    if (
      matchingSessions.some(
        row =>
          row.updatedAt >= input.checkpointBefore
          || (row.goalStatus !== null && row.goalStatus !== "complete"),
      )
    ) {
      return null;
    }
    // If a durable harness backup still owns this session's retention lifecycle,
    // leave agent_task_sessions clearing to expireDurableBackups.
    const [activeBackup] = await tx
      .select({ id: nativeHarnessBackups.id })
      .from(nativeHarnessBackups)
      .where(and(
        eq(nativeHarnessBackups.companyId, blocker.companyId),
        inArray(nativeHarnessBackups.runId, blocker.runIds),
        inArray(nativeHarnessBackups.status, ACTIVE_BACKUP_STATUSES),
      ))
      .limit(1);
    if (activeBackup) return null;
  }

  result.checkpointCandidates++;
  if (input.dryRun) return null;

  if (matchingSessions.length > 0) {
    await notifyExternalConversationSettlement(tx, { companyId: blocker.companyId });
    const cleared = await tx
      .delete(agentTaskSessions)
      .where(inArray(agentTaskSessions.id, matchingSessions.map(row => row.id)))
      .returning({ id: agentTaskSessions.id });
    result.clearedTaskSessions += cleared.length;
  }

  // Serialize with checkpoint writers and retire every old authority for
  // this session, including a predecessor authorized for warm handoff.
  await tx
    .update(nativeRunFinalizations)
    .set({
      controllerGeneration: sql`${nativeRunFinalizations.controllerGeneration} + 1`,
    })
    .where(inArray(nativeRunFinalizations.runId, blocker.runIds));
  const retired = nativeCheckpointRetirement({
    companyId: blocker.companyId,
    agentId: blocker.agentId,
    sessionId: input.sessionId,
    runIds: blocker.runIds,
  });
  await tx
    .update(nativeRunnerCheckpoints)
    .set({ material: retired, updatedAt: new Date() })
    .where(and(
      eq(nativeRunnerCheckpoints.companyId, blocker.companyId),
      inArray(nativeRunnerCheckpoints.runId, blocker.runIds),
      eq(nativeRunnerCheckpoints.part, "header"),
    ));
  return retired;
}

export async function expireNativeRunnerCheckpoints(
  db: Db,
  options: {
    checkpointBefore: Date;
    dryRun: boolean;
    maxEntries: number;
    maxRemovals: number;
    shouldContinue: () => boolean;
    storage: StorageService | null;
    cursor: string | null;
    sessionRetentionBlocker: SessionRetentionBlockerFn;
  },
  result: CheckpointExpirationCounters,
): Promise<{ cursor: string | null }> {
  const candidates = await db.$client.unsafe<CheckpointCandidateRow[]>(CANDIDATE_CHECKPOINTS_SQL, [
    options.cursor,
    options.checkpointBefore.toISOString(),
    options.maxEntries + 1,
  ]);
  let cursor = options.cursor;
  let processed = 0;
  let removed = 0;
  for (const candidate of candidates) {
    if (!options.shouldContinue() || processed >= options.maxEntries || removed >= options.maxRemovals) {
      result.truncated = true;
      return { cursor };
    }
    processed++;
    cursor = candidate.run_id;
    if (!candidate.session_id) continue; // Unknown identity is never expiration evidence.
    const binding = { companyId: candidate.company_id, runId: candidate.run_id };
    try {
      const previousRetirement = readNativeCheckpointRetirement(candidate.retirement, binding);
      if (previousRetirement && previousRetirement.sessionId !== candidate.session_id) {
        throw new Error("native_runner_checkpoint_retirement_invalid");
      }
      const retirement = previousRetirement ?? await db.transaction(async tx => {
        if (candidate.superseded_by_newer_run) {
          const beforeCandidates = result.checkpointCandidates;
          const superseded = await retireSupersededCheckpointInTx(
            tx,
            {
              companyId: candidate.company_id,
              runId: candidate.run_id,
              sessionId: candidate.session_id!,
              checkpointBefore: options.checkpointBefore,
              dryRun: options.dryRun,
            },
            result,
          );
          if (superseded || result.checkpointCandidates > beforeCandidates) return superseded;
        }
        if (candidate.issue_closed) {
          return retireClosedSessionCheckpointInTx(
            tx,
            {
              runId: candidate.run_id,
              sessionId: candidate.session_id!,
              checkpointBefore: options.checkpointBefore,
              dryRun: options.dryRun,
              sessionRetentionBlocker: options.sessionRetentionBlocker,
            },
            result,
          );
        }
        if (candidate.session_replaced_on_issue) {
          return retireReplacedSessionCheckpointInTx(
            tx,
            {
              companyId: candidate.company_id,
              runId: candidate.run_id,
              sessionId: candidate.session_id!,
              checkpointBefore: options.checkpointBefore,
              dryRun: options.dryRun,
            },
            result,
          );
        }
        return null;
      });

      let expired = false;
      if (retirement && !options.dryRun) {
        const storage = options.storage;
        if (!storage) {
          const [pending] = await db
            .select({ id: nativeProviderArtifactReferences.id })
            .from(nativeProviderArtifactReferences)
            .where(and(
              eq(nativeProviderArtifactReferences.companyId, retirement.companyId),
              inArray(nativeProviderArtifactReferences.runId, retirement.runIds),
              isNull(nativeProviderArtifactReferences.backupId),
            ))
            .limit(1);
          if (pending) throw new Error("native_provider_artifacts_storage_unavailable");
        }
        if (storage) {
          for (const runId of retirement.runIds) {
            await releaseExpiredNativeProviderArtifactRun({
              db,
              storage,
              companyId: retirement.companyId,
              runId,
              signal: AbortSignal.timeout(60_000),
            });
          }
        }
        expired = await db.transaction(async tx => {
          const [header] = await tx
            .select()
            .from(nativeRunnerCheckpoints)
            .where(and(
              eq(nativeRunnerCheckpoints.companyId, retirement.companyId),
              eq(nativeRunnerCheckpoints.runId, candidate.run_id),
              eq(nativeRunnerCheckpoints.part, "header"),
            ))
            .for("update");
          const current = header && readNativeCheckpointRetirement(header.material, binding);
          if (
            !current
            || current.retiredAt !== retirement.retiredAt
            || current.agentId !== retirement.agentId
            || current.sessionId !== retirement.sessionId
            || current.runIds.join(",") !== retirement.runIds.join(",")
          ) {
            return false;
          }
          const rows = await tx
            .delete(nativeRunnerCheckpoints)
            .where(and(
              eq(nativeRunnerCheckpoints.companyId, retirement.companyId),
              eq(nativeRunnerCheckpoints.runId, candidate.run_id),
            ))
            .returning({ part: nativeRunnerCheckpoints.part });
          return rows.length > 0;
        });
      }
      if (expired) {
        removed++;
        result.expiredCheckpoints++;
      }
    } catch (err) {
      result.failed++;
      logger.warn({ err, runId: candidate.run_id }, "native runner checkpoint expiration skipped a run");
    }
  }
  return { cursor: null };
}

export async function nextNativeCheckpointExpirationAt(
  db: Db,
  options: {
    checkpointRetentionMs: number;
    backupClosedForDays: number;
    storageConfigured: boolean;
    now?: Date;
  },
): Promise<number | null> {
  const nowMs = (options.now ?? new Date()).getTime();
  const checkpointBefore = new Date(nowMs - options.checkpointRetentionMs);
  const [checkpointRow] = await db.$client.unsafe<Array<{ earliest_anchor_ms: number | null }>>(
    NEXT_CHECKPOINT_DEADLINE_SQL,
    [checkpointBefore.toISOString()],
  );
  let nextAt: number | null = null;
  if (checkpointRow?.earliest_anchor_ms !== null && checkpointRow?.earliest_anchor_ms !== undefined) {
    const dueAt = Math.max(nowMs + 1, Number(checkpointRow.earliest_anchor_ms) + options.checkpointRetentionMs + 1);
    nextAt = dueAt;
  }
  if (options.storageConfigured) {
    const backupRetentionMs = Math.max(1, options.backupClosedForDays) * DAY_MS;
    const backupBefore = new Date(nowMs - backupRetentionMs);
    const [backupRow] = await db.$client.unsafe<Array<{ earliest_anchor_ms: number | null }>>(
      NEXT_DURABLE_BACKUP_DEADLINE_SQL,
      [backupBefore.toISOString()],
    );
    if (backupRow?.earliest_anchor_ms !== null && backupRow?.earliest_anchor_ms !== undefined) {
      const dueAt = Math.max(nowMs + 1, Number(backupRow.earliest_anchor_ms) + backupRetentionMs + 1);
      nextAt = nextAt === null ? dueAt : Math.min(nextAt, dueAt);
    }
  }
  return nextAt;
}
