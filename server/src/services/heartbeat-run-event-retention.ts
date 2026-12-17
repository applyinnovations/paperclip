import { heartbeatRunEvents, heartbeatRuns, issues, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { sql, type SQL } from "drizzle-orm";
import { logger } from "../middleware/logger.js";
import { OWN_PROCESS_START_EVENT_TYPES } from "./native-process-start-events.js";

/**
 * Bounded retention/pruning for `heartbeat_run_events`.
 *
 * Finished runs accumulate high-volume streaming deltas (`item.delta`), tool
 * execution traces (`tool.execution.*`, `item.started`/`item.completed` tool
 * calls), and raw log lines in `heartbeat_run_events`. Kept forever, those rows
 * grow unboundedly in heap, TOAST, and indexes even after full run logs have
 * been archived to the run log store and `heartbeat_runs` payloads have been
 * slimmed.
 *
 * This worker prunes expired non-essential `heartbeat_run_events` rows in small
 * batches for settled runs that are already superseded by a newer run (same
 * agent and issue/unkeyed scope) or belong to a closed issue (`done` or
 * `cancelled`). It supports two tiers:
 * - Verbose early tier (`verboseRetentionHours`, default 12h): prunes high-volume
 *   streaming deltas, tool execution events, and log chunks once the run's log
 *   export is settled (`log_store IS DISTINCT FROM 's3_segments' OR log_bytes IS NOT NULL`),
 *   while preserving conversation replies, turn lifecycles, and plan receipts.
 * - Full retention tier (`retentionDays`, default 2d): prunes every remaining
 *   non-essential event for eligible finished runs.
 *
 * Preserved forever (never pruned by this worker):
 * - Context-window usage readings (`heartbeat_run_events_usage_item_run_idx`),
 * - Session compaction counters (`heartbeat_run_events_compaction_session_idx`),
 * - Attention feed retry-exhaustion receipts (`heartbeat_run_events_retry_exhausted_idx`),
 * - Queued-comment, turn-acceptance, result-acceptance, and handoff read receipts
 *   (`turn.accepted`, `turn.started`, `run.result.accepted`, `task_history.read`,
 *   `child_task.read`, `chat_handoff.completed_read`, `chat_interaction.declined_read`,
 *   plus `turn.submitted` on bootstrap-continuation retry runs),
 * - Server-authored controller process start/stop & cost-accounting closure events
 *   (`OWN_PROCESS_START_EVENT_TYPES`, `native.local_process_stopped`,
 *   `native.stopped_conversation_verified`), and `adapter.invoke`.
 *
 * Active runs, runs with unsettled or leased `native_run_finalizations`, and
 * the latest run on any open issue are never pruned.
 */

export const HEARTBEAT_RUN_EVENT_RETENTION_DEFAULT_DAYS = 2;
export const HEARTBEAT_RUN_EVENT_VERBOSE_RETENTION_DEFAULT_HOURS = 12;

const TERMINAL_STATUSES = ["succeeded", "failed", "cancelled", "timed_out", "interrupted"] as const;
const CLOSED_ISSUE_STATUSES = ["done", "cancelled"] as const;
const SETTLED_FINALIZATION_PHASES = ["committed", "terminal_failure"] as const;

const DEFAULT_RUN_BATCH_SIZE = 50;
const DEFAULT_EVENT_DELETE_BATCH_SIZE = 500;
const DEFAULT_MAX_DELETE_BATCHES_PER_SWEEP = 20;

/**
 * Receipt and lifecycle event types kept regardless of age so queued-comment
 * delivery, compaction counting, handoff deduplication, and adapter accounting
 * stay accurate after older verbose events are pruned. Kept as literals here
 * so `heartbeat-run-event-retention.ts` stays a leaf module without pulling
 * service modules into `index.ts`; `heartbeat-run-event-retention.test.ts`
 * asserts exact parity with the owning modules' exported constants.
 */
export const PRESERVED_ALWAYS_EVENT_TYPES = [
  "context.compacted",
  "turn.accepted",
  "turn.started",
  "run.result.accepted",
  "adapter.invoke",
  "task_history.read",
  "child_task.read",
  "chat_handoff.completed_read",
  "chat_interaction.declined_read",
] as const;

/**
 * Server-authored (`source_event_id IS NULL`) process and conversation-stop
 * events required by controller resume, checkpoint fencing, and cost accounting.
 */
export const PRESERVED_SERVER_PROCESS_EVENT_TYPES = [
  ...OWN_PROCESS_START_EVENT_TYPES,
  "native.local_process_stopped",
  "native.stopped_conversation_verified",
] as const;

/**
 * High-volume streaming, tool-call, and raw log event types eligible for the
 * shorter `verboseRetentionHours` window before `retentionDays` expires.
 */
export const VERBOSE_EVENT_TYPES = [
  "item.delta",
  "tool.execution.started",
  "tool.execution.progressed",
  "tool.execution.completed",
  "usage.reported",
  "stdout",
  "stderr",
  "log",
  "adapter.stdout",
  "adapter.stderr",
  "workspace.change.updated",
  "workspace.diff.recorded",
  "verification.recorded",
  "platform.diagnostic",
  "native.cleanup.event",
] as const;

function textListSql(values: readonly string[]): SQL {
  return sql.join(values.map((value) => sql`${value}`), sql`, `);
}

const terminalStatusesSql = textListSql(TERMINAL_STATUSES);
const closedIssueStatusesSql = textListSql(CLOSED_ISSUE_STATUSES);
const settledFinalizationPhasesSql = textListSql(SETTLED_FINALIZATION_PHASES);
const preservedAlwaysTypesSql = textListSql(PRESERVED_ALWAYS_EVENT_TYPES);
const preservedServerProcessTypesSql = textListSql(PRESERVED_SERVER_PROCESS_EVENT_TYPES);
const verboseTypesSql = textListSql(VERBOSE_EVENT_TYPES);
/** Prefix matching `heartbeat_run_events_retry_exhausted_idx` and `RETRY_EXHAUSTION_MESSAGE_PREFIX`. */
export const PRESERVED_RETRY_EXHAUSTION_MESSAGE_PREFIX = "Bounded retry exhausted";
const retryExhaustionLikePattern = `${PRESERVED_RETRY_EXHAUSTION_MESSAGE_PREFIX}%`;

/**
 * SQL predicate for `heartbeat_run_events` rows (aliased as `e`, joined to
 * `heartbeat_runs` aliased as `r`) that MUST NEVER be deleted by retention.
 */
function preservedEventSql(): SQL {
  return sql`coalesce((
    e.event_type in (${preservedAlwaysTypesSql})
    or (e.event_type = 'item.completed'
      and coalesce(e.payload -> 'prpEvent' -> 'payload' ->> 'kind', '') = 'usage')
    or (e.event_type = 'lifecycle'
      and coalesce(e.message, '') like ${retryExhaustionLikePattern})
    or (e.source_event_id is null
      and e.event_type in (${preservedServerProcessTypesSql}))
    or (e.event_type = 'turn.submitted'
      and r.retry_of_run_id is not null
      and coalesce(r.runner_profile_json ? 'nativeBootstrapDeliveredContinuationMessages', false))
  ), false)`;
}

/**
 * SQL predicate for high-volume verbose/tool/delta rows (aliased as `e`) that
 * may be pruned after `verboseRetentionHours` while keeping conversation replies,
 * plan write receipts, turn boundaries, and runtime requests for `retentionDays`.
 */
function verboseEventSql(): SQL {
  return sql`coalesce((
    e.event_type in (${verboseTypesSql})
    or (
      e.event_type in ('item.started', 'item.completed')
      and coalesce(e.payload -> 'prpEvent' -> 'payload' ->> 'kind', '') <> 'usage'
      and lower(replace(coalesce(
        e.payload #>> '{prpEvent,payload,kind}',
        e.payload #>> '{prpEvent,payload,item,kind}',
        e.payload #>> '{prpEvent,payload,item,type}',
        ''
      ), '_', '')) not in ('agentmessage', 'assistantmessage')
      and coalesce(
        e.payload #>> '{prpEvent,payload,item,result,document,key}',
        e.payload #>> '{prpEvent,payload,item,input,key}',
        ''
      ) <> 'plan'
    )
  ), false)`;
}

/**
 * SQL predicate selecting rows in `heartbeat_run_events` (aliased as `e`)
 * belonging to `heartbeat_runs` (aliased as `r`) that are eligible for deletion
 * given `fullCutoff` and optional `verboseCutoff`.
 */
function prunableEventSql(fullCutoffIso: string, verboseCutoffIso: string | null): SQL {
  if (!verboseCutoffIso) {
    return sql`(
      r.finished_at < ${fullCutoffIso}::timestamptz
      and not ${preservedEventSql()}
    )`;
  }
  return sql`(
    not ${preservedEventSql()}
    and (
      r.finished_at < ${fullCutoffIso}::timestamptz
      or (
        r.finished_at < ${verboseCutoffIso}::timestamptz
        and (r.log_store is distinct from 's3_segments' or r.log_bytes is not null)
        and ${verboseEventSql()}
      )
    )
  )`;
}

/** Runs whose native finalization is still active or leased are never pruned. */
function settledFinalizationSql(): SQL {
  return sql`not exists (
    select 1 from ${nativeRunFinalizations} nrf
    where nrf.company_id = r.company_id
      and nrf.run_id = r.id
      and (
        nrf.phase not in (${settledFinalizationPhasesSql})
        or nrf.lease_owner is not null
      )
  )`;
}

/**
 * A run is eligible only once a newer run exists for the same agent and
 * issue/unkeyed scope, or its bound issue is closed (`done`/`cancelled`), so
 * the latest run on every open issue retains its complete event stream.
 */
function supersededOrClosedSql(): SQL {
  return sql`(
    (r.issue_id is not null and exists (
      select 1 from ${heartbeatRuns} newer
      where newer.company_id = r.company_id
        and newer.issue_id = r.issue_id
        and newer.agent_id = r.agent_id
        and (newer.created_at > r.created_at
          or (newer.created_at = r.created_at and newer.id > r.id))
    ))
    or (r.issue_id is null and r.native_issue_id is not null and exists (
      select 1 from ${heartbeatRuns} newer
      where newer.company_id = r.company_id
        and newer.native_issue_id = r.native_issue_id
        and newer.agent_id = r.agent_id
        and (newer.created_at > r.created_at
          or (newer.created_at = r.created_at and newer.id > r.id))
    ))
    or (r.issue_id is null and r.native_issue_id is null and exists (
      select 1 from ${heartbeatRuns} newer
      where newer.company_id = r.company_id
        and newer.agent_id = r.agent_id
        and newer.issue_id is null
        and newer.native_issue_id is null
        and (newer.created_at > r.created_at
          or (newer.created_at = r.created_at and newer.id > r.id))
    ))
    or exists (
      select 1 from ${issues} closed_issue
      where closed_issue.company_id = r.company_id
        and closed_issue.id = coalesce(r.issue_id, r.native_issue_id)
        and closed_issue.status in (${closedIssueStatusesSql})
    )
  )`;
}

export type HeartbeatRunEventRetentionCursor = { createdAt: Date; id: string };
export type HeartbeatRunEventRetentionResult = {
  runsChecked: number;
  deleted: number;
  /** True when the sweep stopped at its batch budget or abort signal and should continue soon. */
  hasMore: boolean;
  /** Where the next sweep resumes; null once a pass finishes or restarts from the beginning. */
  cursor: HeartbeatRunEventRetentionCursor | null;
};

export interface HeartbeatRunEventRetentionOptions {
  retentionDays: number;
  /** Hours before high-volume verbose/tool/delta events are pruned early; 0 disables early tier. */
  verboseRetentionHours?: number;
  runBatchSize?: number;
  eventDeleteBatchSize?: number;
  maxDeleteBatchesPerSweep?: number;
}

export function heartbeatRunEventRetentionService(
  db: Db,
  options: HeartbeatRunEventRetentionOptions,
) {
  const retentionDays = Math.max(0, Math.floor(options.retentionDays));
  const rawVerboseHours = Math.max(
    0,
    Math.floor(options.verboseRetentionHours ?? HEARTBEAT_RUN_EVENT_VERBOSE_RETENTION_DEFAULT_HOURS),
  );
  const fullWindowMs = retentionDays * 24 * 60 * 60 * 1000;
  const effectiveVerboseHours =
    retentionDays > 0 && rawVerboseHours > 0 && rawVerboseHours < retentionDays * 24
      ? rawVerboseHours
      : 0;
  const verboseWindowMs = effectiveVerboseHours * 60 * 60 * 1000;
  const runBatchSize = Math.max(1, Math.floor(options.runBatchSize ?? DEFAULT_RUN_BATCH_SIZE));
  const eventDeleteBatchSize = Math.max(
    1,
    Math.floor(options.eventDeleteBatchSize ?? DEFAULT_EVENT_DELETE_BATCH_SIZE),
  );
  const maxDeleteBatchesPerSweep = Math.max(
    1,
    Math.floor(options.maxDeleteBatchesPerSweep ?? DEFAULT_MAX_DELETE_BATCHES_PER_SWEEP),
  );

  async function selectEligibleRuns(
    fullCutoffIso: string,
    verboseCutoffIso: string | null,
    earliestCutoffIso: string,
    after: HeartbeatRunEventRetentionCursor | null,
  ): Promise<Array<{ id: string; createdAt: Date }>> {
    const prunable = prunableEventSql(fullCutoffIso, verboseCutoffIso);
    const rows = await db.execute<{ id: string; created_at: Date | string }>(sql`
      select r.id, r.created_at
      from ${heartbeatRuns} r
      where r.status in (${terminalStatusesSql})
        and r.finished_at is not null
        and r.finished_at < ${earliestCutoffIso}::timestamptz
        ${after
          ? sql`and (r.created_at, r.id) > (${after.createdAt.toISOString()}::timestamptz, ${after.id}::uuid)`
          : sql.empty()}
        and ${settledFinalizationSql()}
        and ${supersededOrClosedSql()}
        and exists (
          select 1 from ${heartbeatRunEvents} e
          where e.company_id = r.company_id
            and e.run_id = r.id
            and ${prunable}
        )
      order by r.created_at asc, r.id asc
      limit ${runBatchSize}
    `);
    return rows.map((row) => ({
      id: row.id,
      createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
    }));
  }

  async function deleteEventBatch(
    runIds: readonly string[],
    fullCutoffIso: string,
    verboseCutoffIso: string | null,
    earliestCutoffIso: string,
  ): Promise<number> {
    if (runIds.length === 0) return 0;
    const prunable = prunableEventSql(fullCutoffIso, verboseCutoffIso);
    const runIdsSql = sql.join(runIds.map((id) => sql`${id}::uuid`), sql`, `);
    const deletedRows = await db.execute<{ id: string | number }>(sql`
      with doomed as (
        select e.id
        from ${heartbeatRunEvents} e
        inner join ${heartbeatRuns} r
          on r.id = e.run_id
         and r.company_id = e.company_id
        where e.run_id in (${runIdsSql})
          and r.status in (${terminalStatusesSql})
          and r.finished_at is not null
          and r.finished_at < ${earliestCutoffIso}::timestamptz
          and ${settledFinalizationSql()}
          and ${prunable}
        order by e.run_id asc, e.seq asc
        limit ${eventDeleteBatchSize}
      )
      delete from ${heartbeatRunEvents}
      where id in (select id from doomed)
      returning id
    `);
    return deletedRows.length;
  }

  /**
   * Bounded pass over eligible finished runs, oldest first, resuming at
   * `cursor`. Deletes at most `eventDeleteBatchSize` rows per SQL statement
   * and at most `maxDeleteBatchesPerSweep` delete statements per sweep so
   * large backlogs drain smoothly without holding long locks or starving
   * PostgreSQL.
   */
  async function sweep(
    now = new Date(),
    cursor: HeartbeatRunEventRetentionCursor | null = null,
    signal?: AbortSignal,
  ): Promise<HeartbeatRunEventRetentionResult> {
    if (retentionDays <= 0) {
      return { runsChecked: 0, deleted: 0, hasMore: false, cursor: null };
    }
    const fullCutoffIso = new Date(now.getTime() - fullWindowMs).toISOString();
    const verboseCutoffIso =
      verboseWindowMs > 0 ? new Date(now.getTime() - verboseWindowMs).toISOString() : null;
    const earliestCutoffIso = verboseCutoffIso ?? fullCutoffIso;

    const total: HeartbeatRunEventRetentionResult = {
      runsChecked: 0,
      deleted: 0,
      hasMore: false,
      cursor,
    };

    let deleteBatches = 0;
    while (deleteBatches < maxDeleteBatchesPerSweep && !signal?.aborted) {
      const runs = await selectEligibleRuns(
        fullCutoffIso,
        verboseCutoffIso,
        earliestCutoffIso,
        total.cursor,
      );
      if (runs.length === 0) {
        total.cursor = null;
        total.hasMore = false;
        break;
      }
      total.runsChecked += runs.length;
      const runIds = runs.map((run) => run.id);

      let batchDrained = false;
      while (deleteBatches < maxDeleteBatchesPerSweep && !signal?.aborted) {
        const deleted = await deleteEventBatch(
          runIds,
          fullCutoffIso,
          verboseCutoffIso,
          earliestCutoffIso,
        );
        deleteBatches++;
        total.deleted += deleted;
        if (deleted < eventDeleteBatchSize) {
          batchDrained = true;
          break;
        }
      }

      if (!batchDrained) {
        // Hit batch budget or abort signal before draining all events for this
        // slice of runs: leave cursor before this slice so the next sweep
        // finishes remaining events on any still-unpruned runs.
        total.hasMore = true;
        break;
      }

      if (runs.length < runBatchSize) {
        total.cursor = null;
        total.hasMore = false;
        break;
      }

      const last = runs.at(-1)!;
      total.cursor = { createdAt: last.createdAt, id: last.id };
      if (deleteBatches >= maxDeleteBatchesPerSweep || signal?.aborted) {
        total.hasMore = true;
        break;
      }
    }

    if (total.deleted > 0 || total.hasMore) {
      logger.info(
        {
          runsChecked: total.runsChecked,
          deleted: total.deleted,
          hasMore: total.hasMore,
          retentionDays,
          verboseRetentionHours: effectiveVerboseHours,
        },
        "heartbeat run event retention",
      );
    }
    return total;
  }

  return {
    sweep,
    retentionDays,
    verboseRetentionHours: effectiveVerboseHours,
  };
}
