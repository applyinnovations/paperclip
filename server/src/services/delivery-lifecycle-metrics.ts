/**
 * Cached Prometheus collector for Paperclip issue and agent-run lifecycle phases.
 *
 * Exports only aggregate counts and ages (no issue titles, prompts, logs, or
 * secrets) so Prometheus/Mimir stores historical phase queue depths and delivery
 * throughput over time. Queries are cached for `refreshIntervalMs` (default 30s)
 * and deduplicated so scrapes never overload PostgreSQL.
 *
 * Monotonic throughput counters (`paperclip_issues_created_total` and
 * `paperclip_issues_completed_total`) are derived from immutable, append-only
 * `activity_log` lifecycle events scoped by company — never from mutable
 * current issue state or mutable project assignments — so reopening, hiding,
 * or moving an issue between projects never causes false counter resets.
 *
 * Absence of a series must not be the only signal for "zero": every
 * non-terminated agent is exported on `paperclip_agents` with its current
 * status (so paused agents are distinguishable from idle ones), each such agent
 * gets explicit `0` queued/running series on `paperclip_runs_active`, and
 * `paperclip_delivery_metrics_snapshot_timestamp_seconds` /
 * `paperclip_delivery_metrics_refresh_failures_total` expose exporter freshness
 * so a stale cached snapshot is detectable.
 *
 * Per-agent queue pressure: `paperclip_runs_oldest_queued_age_seconds` is how
 * long the oldest `queued` run has been runnable (a promoted scheduled retry
 * counts from `scheduled_retry_at`, not from when the retry was created),
 * `paperclip_agent_runs_queued` counts currently `queued` and `scheduled_retry`
 * runs per agent, and `paperclip_agent_max_concurrent_runs` is the effective
 * cap the heartbeat queue enforces right now (concurrency windows and provider
 * overrides included). All three are zero-filled / exported for every
 * non-terminated agent. Pending native same-run retries (`runtime_mode =
 * 'native'` with `native_phase = 'retryable_failure'`) are classified as
 * `scheduled_retry` rather than a terminal status, and `paperclip_runs_total`
 * enforces a per-series monotonic floor on terminal statuses so PromQL
 * `increase()` never observes false counter resets when a run is resumed or
 * reopened.
 *
 * Backlog health: `paperclip_issues_blocked_by_attention` classifies open
 * `blocked` issues by blocker attention state (`zombie`, `covered`,
 * `dead_tree`, `self_blocked`), blocker tree liveness, and whether all blocking
 * relations point to closed issues; `paperclip_issues_open_age_seconds_quantile`
 * tracks per-company open backlog p50 and p90 age.
 * `paperclip_blocked_roots_without_wake_target` (with `_oldest_seconds`) counts
 * agent-owned blocked roots that nothing will wake: no open blocker, no live
 * tree, no pending human path, no monitor, and no recognized `unblockDescriptor`
 * wake target, blocked for over 4 hours. Bursts are also logged (debounced) as
 * `blocked_roots_without_wake_target_burst` with the root identifiers.
 * Approval telemetry (`paperclip_approvals_*`) covers two approval kinds with
 * strictly bounded labels (no issue, approval, PR, or user IDs):
 * - `board_stage`: human (Board) participants on issue execution review/approval
 *   stages, derived from `issues.execution_state` and `issue_execution_decisions`.
 * - `governance`: rows in the `approvals` table (hire, strategy, budget, ...),
 *   with decisions derived from append-only `approval.*` activity events.
 * Waits are measured from when the item *entered* the pending approval stage
 * (stage entry recorded in `activity_log`, or governance creation/resubmission),
 * never from issue creation.
 *
 * Cross-company delivery KPIs (both `current_7d` and `prior_7d` windows,
 * zero-filled per company):
 * - E2E verified cycle time (`paperclip_delivery_e2e_duration_seconds_quantile`,
 *   `paperclip_delivery_e2e_sample_count`, `paperclip_delivery_e2e_verify_count`)
 *   walking `parent_id` (max depth 8) with `blocks`-relation fallback (max depth 4).
 * - Deduplicated flow efficiency (`paperclip_delivery_flow_efficiency_ratio`,
 *   `paperclip_delivery_flow_active_seconds_sum`,
 *   `paperclip_delivery_flow_wall_seconds_sum`,
 *   `paperclip_delivery_flow_issues_count`) merging overlapping/concurrent run
 *   intervals per issue via SQL sweep-line.
 * - Completed Board-stage wait (`paperclip_delivery_board_wait_seconds_quantile`,
 *   `paperclip_delivery_board_wait_decisions_count`) attributing entry time from
 *   `prev_decision`, `activity_log`, or `issue_or_run`.
 */
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { Counter, Gauge, type Registry } from "@prometheus-io/client";
import { parseHeartbeatPolicy } from "./heartbeat/timer-policy.js";
import { executionIssueCondition } from "./issue-visibility.js";
import { logger as defaultLogger } from "../middleware/logger.js";
import {
  UNBLOCK_GITHUB_URL_PATTERN,
  UNBLOCK_MONITOR_ISO_PATTERN,
  UNBLOCK_QUALIFIED_REF_PATTERN,
  UNBLOCK_SHORT_REF_CONTEXT_PATTERN,
  UNBLOCK_SHORT_REF_PATTERN,
} from "./unblock-wake-target.js";

export interface IssuePhaseRow {
  company_id: string;
  company: string;
  project: string;
  status: string;
  stage_type: string;
  cnt: number;
  oldest_age_seconds: number;
}

export interface IssueThroughputRow {
  company_id: string;
  company: string;
  created_events: number;
  completed_events: number;
}

export interface IssueAssigneeRow {
  company_id: string;
  company: string;
  role: string;
  assignee: string;
  status: string;
  cnt: number;
  oldest_stale_seconds: number;
}

export interface RunStatusRow {
  company_id: string;
  company: string;
  role: string;
  agent: string;
  status: string;
  cnt: number;
  /** Seconds the oldest run in this group has been runnable; only meaningful for `queued`. */
  oldest_queued_age_seconds?: number;
}

export interface AgentStatusRow {
  company_id: string;
  company: string;
  role: string;
  agent: string;
  status: string;
  /** Effective concurrency cap at snapshot time, from `parseHeartbeatPolicy`. */
  max_concurrent_runs?: number;
}

export type BlockedAttentionState = "zombie" | "covered" | "dead_tree" | "self_blocked";

export interface IssueBlockedAttentionRow {
  company_id: string;
  company: string;
  state: BlockedAttentionState;
  tree_live: "true" | "false";
  has_closed_blocker: "true" | "false";
  cnt: number;
}

export interface BlockedRootsWithoutWakeTargetRow {
  company_id: string;
  company: string;
  cnt: number;
  oldest_age_seconds: number;
  /** Matching root issue ids, oldest first (bounded); used to detect a growing set. */
  root_ids: string[];
  /** Identifiers of the oldest matching roots, capped at 10. */
  root_identifiers: string[];
}

export interface OpenIssueAgeQuantileRow {
  company_id: string;
  company: string;
  p50_age_seconds: number;
  p90_age_seconds: number;
}

export type ApprovalKind = "board_stage" | "governance";

export interface ApprovalPendingRow {
  company_id: string;
  company: string;
  kind: ApprovalKind;
  priority: string;
  cnt: number;
  oldest_waiting_seconds: number;
}

export interface ApprovalDecisionRow {
  company_id: string;
  company: string;
  kind: ApprovalKind;
  outcome: string;
  /** Monotonic count of decisions. */
  cnt: number;
  /** Decisions with a known stage-entry time (observed by the wait histogram). */
  wait_count: number;
  wait_sum_seconds: number;
  /** Cumulative counts aligned with `APPROVAL_WAIT_BUCKETS` (`le` semantics). */
  wait_buckets: number[];
}

export type DeliveryWindow = "current_7d" | "prior_7d";

export interface DeliveryE2eRow {
  company_id: string;
  company: string;
  window: DeliveryWindow;
  verified_chain_p50_seconds: number;
  verified_chain_p90_seconds: number;
  verified_chain_count: number;
  all_done_p50_seconds: number;
  all_done_p90_seconds: number;
  all_done_count: number;
  verify_linked_count: number;
  verify_unlinked_count: number;
  verify_excluded_non_delivery_count: number;
}

export interface DeliveryFlowEfficiencyRow {
  company_id: string;
  company: string;
  window: DeliveryWindow;
  flow_efficiency_ratio: number;
  active_seconds_sum: number;
  wall_seconds_sum: number;
  issues_with_runs_count: number;
  issues_without_runs_count: number;
}

export interface DeliveryBoardWaitRow {
  company_id: string;
  company: string;
  window: DeliveryWindow;
  p50_seconds: number;
  p90_seconds: number;
  prev_decision_count: number;
  activity_log_count: number;
  issue_or_run_count: number;
}

export interface DeliveryLifecycleSnapshot {
  issuePhases: IssuePhaseRow[];
  issueThroughput: IssueThroughputRow[];
  issueAssignees: IssueAssigneeRow[];
  runStatuses: RunStatusRow[];
  /** Non-terminated agents with their current status. Optional for older snapshot sources. */
  agents?: AgentStatusRow[];
  /** Open blocked issues grouped by blocker attention state. Optional for older snapshot sources. */
  blockedAttention?: IssueBlockedAttentionRow[];
  /** Agent-owned blocked roots with no wake path, per company. Optional for older snapshot sources. */
  blockedRootsWithoutWakeTarget?: BlockedRootsWithoutWakeTargetRow[];
  /** Per-company open issue age quantiles (p50/p90). Optional for older snapshot sources. */
  openIssueAgeQuantiles?: OpenIssueAgeQuantileRow[];
  approvalsPending?: ApprovalPendingRow[];
  approvalDecisions?: ApprovalDecisionRow[];
  /** Per-company E2E delivery duration quantiles and verify linkage counts (current_7d / prior_7d). */
  deliveryE2e?: DeliveryE2eRow[];
  /** Per-company deduplicated flow efficiency and run-attribution coverage (current_7d / prior_7d). */
  deliveryFlowEfficiency?: DeliveryFlowEfficiencyRow[];
  /** Per-company completed Board-stage wait quantiles and entry-source coverage (current_7d / prior_7d). */
  deliveryBoardWait?: DeliveryBoardWaitRow[];
}

export interface DeliveryLifecycleMetricsOptions {
  refreshIntervalMs?: number;
  now?: () => number;
  loadSnapshot?: () => Promise<DeliveryLifecycleSnapshot>;
  onError?: (error: unknown) => void;
  /** Receives the debounced `blocked_roots_without_wake_target_burst` warn log. */
  logger?: { warn: (obj: Record<string, unknown>, msg: string) => void };
}

/** Minimum time between repeated burst logs for an unchanged set of roots. */
export const BLOCKED_ROOT_BURST_LOG_INTERVAL_MS = 30 * 60 * 1000;
export const BLOCKED_ROOT_BURST_MAX_IDENTIFIERS = 10;
const BLOCKED_ROOT_MAX_TRACKED_IDS = 1000;

const DEFAULT_REFRESH_INTERVAL_MS = 30_000;
const ACTIVE_RUN_STATUSES = new Set(["running", "queued", "scheduled_retry"]);
const QUEUED_RUN_STATUSES = new Set(["queued", "scheduled_retry"]);
const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out", "interrupted"]);
const ZERO_FILLED_RUN_STATUSES = ["queued", "running"] as const;
const TERMINAL_ISSUE_STATUSES = new Set(["done", "cancelled"]);
const BLOCKED_ATTENTION_STATES: ReadonlySet<string> = new Set(["zombie", "covered", "dead_tree", "self_blocked"]);

/** Histogram upper bounds (seconds) for Board approval turnaround: 5m, 15m, 1h, 4h, 12h, 1d, 3d. */
export const APPROVAL_WAIT_BUCKETS = [300, 900, 3600, 14400, 43200, 86400, 259200] as const;
export const APPROVAL_KINDS: readonly ApprovalKind[] = ["board_stage", "governance"];
export const APPROVAL_PRIORITIES = ["critical", "high", "medium", "low", "none"] as const;
export const APPROVAL_OUTCOMES = ["approved", "changes_requested", "rejected"] as const;

function boundedLabel(value: unknown, allowed: readonly string[], fallback: string): string {
  const str = typeof value === "string" ? value : String(value ?? "");
  return allowed.includes(str) ? str : fallback;
}

function extractRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

export const ISSUE_THROUGHPUT_QUERY = sql`
  SELECT
    c.id::text AS company_id,
    c.name AS company,
    count(*) FILTER (
      WHERE al.action = 'issue.created'
        OR (
          al.action = 'issue.child_created'
          AND coalesce(al.details->>'createdByRequest', 'true') <> 'false'
        )
    )::int AS created_events,
    count(*) FILTER (
      WHERE al.action = 'issue.updated'
        AND (
          (
            al.details->>'status' = 'done'
            AND coalesce(al.details->'_previous'->>'status', al.details->>'previousStatus', '') <> 'done'
          ) OR (
            al.details->>'toStatus' = 'done'
            AND coalesce(al.details->>'fromStatus', '') <> 'done'
          ) OR (
            al.details->'patch'->>'status' = 'done'
            AND coalesce(al.details->'_previous'->>'status', '') <> 'done'
          )
        )
    )::int AS completed_events
  FROM companies c
  LEFT JOIN activity_log al
    ON al.company_id = c.id
    AND al.entity_type = 'issue'
    AND al.action IN ('issue.created', 'issue.child_created', 'issue.updated')
  GROUP BY 1, 2
`;

/**
 * When a queued run became runnable. The queue keeps `created_at` on a
 * scheduled retry and only flips its status once `scheduled_retry_at` is due
 * (run-dispatch `promoteDueRetryInTx`), so the later of the two is the start of
 * the wait. `greatest` ignores the NULL `scheduled_retry_at` of ordinary runs.
 */
export const RUN_QUEUED_SINCE_SQL = sql.raw("greatest(r.created_at, r.scheduled_retry_at)");

/**
 * Per-agent run counts grouped by effective lifecycle status.
 *
 * A native run waiting for a same-run retry is stored with `status = 'failed'`
 * (or `'succeeded'` during a transient post-result finalization error) and
 * `native_phase = 'retryable_failure'` (see `isPendingNativeRetry`). That row
 * is not terminal yet and moves back to `'running'` on resume, so classifying
 * it as `'scheduled_retry'` keeps terminal run counts from bumping early and
 * dipping on resume.
 */
export const RUN_STATUSES_QUERY = sql`
  SELECT
    c.id::text AS company_id,
    c.name AS company,
    coalesce(a.role, 'agent') AS role,
    coalesce(a.name, 'unknown') AS agent,
    CASE
      WHEN r.runtime_mode = 'native'
        AND r.native_phase = 'retryable_failure'
        AND r.status IN ('failed', 'succeeded')
      THEN 'scheduled_retry'
      ELSE r.status
    END AS status,
    count(*)::int AS cnt,
    coalesce(max(greatest(extract(epoch FROM now() - ${RUN_QUEUED_SINCE_SQL}), 0))
      FILTER (WHERE r.status = 'queued'), 0)::float8 AS oldest_queued_age_seconds
  FROM heartbeat_runs r
  JOIN companies c ON c.id = r.company_id
  LEFT JOIN agents a ON a.id = r.agent_id
  GROUP BY 1, 2, 3, 4, 5
`;

/**
 * Classifies open `blocked` issues by whether their blocking relations are all
 * closed (`zombie`), actively worked on (`covered`), stalled (`dead_tree`), or
 * absent (`self_blocked`). Scans only currently active/queued/scheduled_retry
 * runs in a small CTE so scrapes stay lightweight.
 */
export const ISSUE_BLOCKED_ATTENTION_QUERY = sql`
  WITH active_runs AS (
    SELECT id, company_id, issue_id, native_issue_id
    FROM heartbeat_runs
    WHERE status IN ('running', 'queued', 'scheduled_retry')
  ),
  blocked_issues AS (
    SELECT
      i.id,
      i.company_id,
      c.name AS company,
      EXISTS (
        SELECT 1
        FROM active_runs ar
        WHERE ar.company_id = i.company_id
          AND (ar.issue_id = i.id OR ar.native_issue_id = i.id OR ar.id = i.execution_run_id)
      ) AS self_live,
      coalesce(b_agg.blocker_count, 0) AS blocker_count,
      coalesce(b_agg.open_blocker_count, 0) AS open_blocker_count,
      coalesce(b_agg.blocker_live, false) AS blocker_live
    FROM issues i
    JOIN companies c ON c.id = i.company_id
    LEFT JOIN LATERAL (
      SELECT
        count(*)::int AS blocker_count,
        count(*) FILTER (WHERE b.status NOT IN ('done', 'cancelled'))::int AS open_blocker_count,
        bool_or(
          b.status IN ('in_progress', 'in_review')
          OR EXISTS (
            SELECT 1
            FROM active_runs ar
            WHERE ar.company_id = b.company_id
              AND (ar.issue_id = b.id OR ar.native_issue_id = b.id OR ar.id = b.execution_run_id)
          )
        ) AS blocker_live
      FROM issue_relations r
      JOIN issues b ON b.id = r.issue_id AND b.company_id = r.company_id
      WHERE r.company_id = i.company_id
        AND r.related_issue_id = i.id
        AND r.type = 'blocks'
    ) b_agg ON true
    WHERE i.hidden_at IS NULL
      AND i.status = 'blocked'
  ),
  classified AS (
    SELECT
      company_id::text AS company_id,
      company,
      CASE
        WHEN blocker_count = 0 THEN 'self_blocked'
        WHEN open_blocker_count = 0 THEN 'zombie'
        WHEN (self_live OR blocker_live) THEN 'covered'
        ELSE 'dead_tree'
      END AS state,
      CASE WHEN (self_live OR blocker_live) THEN 'true' ELSE 'false' END AS tree_live,
      CASE WHEN (blocker_count > 0 AND open_blocker_count = 0) THEN 'true' ELSE 'false' END AS has_closed_blocker
    FROM blocked_issues
  )
  SELECT
    company_id,
    company,
    state,
    tree_live,
    has_closed_blocker,
    count(*)::int AS cnt
  FROM classified
  GROUP BY 1, 2, 3, 4, 5
`;

/**
 * Agent-owned blocked roots that nothing will wake, per company: open,
 * non-hidden, assigned to an agent (not a user), `blocked` for over 4 hours,
 * with no unresolved Paperclip blocker (dependents of another blocked issue
 * are excluded, so each dead chain counts once at its root), no live tree
 * (no active/queued/retry run on the root, no active child), no pending
 * interaction, approval, or execution stage, no active board-owned recovery
 * action, no future issue monitor, a human-free unblock owner, and no
 * recognized `unblock_descriptor` wake target (a valid structured
 * `wakeTarget`, with routines confirmed active, or a GitHub issue/PR named in
 * its `action`). The reference patterns are the same ones the server's
 * `resolveUnblockWakeTarget` applies.
 */
export const BLOCKED_ROOTS_WITHOUT_WAKE_TARGET_QUERY = sql`
  WITH active_runs AS (
    SELECT id, company_id, issue_id, native_issue_id
    FROM heartbeat_runs
    WHERE status IN ('running', 'queued', 'scheduled_retry')
  ),
  candidates AS (
    SELECT
      i.id,
      i.company_id,
      i.identifier,
      i.execution_run_id,
      coalesce(i.blocked_transition_at, i.updated_at) AS blocked_since,
      i.unblock_descriptor->'wakeTarget' AS wt,
      coalesce(i.unblock_descriptor->>'action', '') AS action
    FROM issues i
    WHERE i.status = 'blocked'
      AND i.hidden_at IS NULL
      AND i.assignee_agent_id IS NOT NULL
      AND i.assignee_user_id IS NULL
      AND coalesce(i.blocked_transition_at, i.updated_at) <= now() - interval '4 hours'
      AND (i.monitor_next_check_at IS NULL OR i.monitor_next_check_at <= now())
      AND coalesce(i.execution_state->>'status', '') <> 'pending'
      AND (
        i.unblock_descriptor IS NULL
        OR (i.unblock_descriptor->'owner'->>'agentId') IS NOT NULL
      )
  ),
  dead_roots AS (
    SELECT c.*
    FROM candidates c
    WHERE NOT EXISTS (
        SELECT 1
        FROM issue_relations r
        JOIN issues b ON b.id = r.issue_id AND b.company_id = r.company_id
        WHERE r.company_id = c.company_id
          AND r.related_issue_id = c.id
          AND r.type = 'blocks'
          AND b.status NOT IN ('done', 'cancelled')
          AND b.hidden_at IS NULL
      )
      AND NOT EXISTS (
        SELECT 1
        FROM active_runs ar
        WHERE ar.company_id = c.company_id
          AND (ar.issue_id = c.id OR ar.native_issue_id = c.id OR ar.id = c.execution_run_id)
      )
      AND NOT EXISTS (
        SELECT 1
        FROM issues child
        WHERE child.company_id = c.company_id
          AND child.parent_id = c.id
          AND child.hidden_at IS NULL
          AND (
            child.status IN ('in_progress', 'in_review')
            OR EXISTS (
              SELECT 1
              FROM active_runs ar
              WHERE ar.company_id = child.company_id
                AND (ar.issue_id = child.id OR ar.native_issue_id = child.id OR ar.id = child.execution_run_id)
            )
          )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM issue_thread_interactions iti
        WHERE iti.company_id = c.company_id
          AND iti.issue_id = c.id
          AND iti.status = 'pending'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM issue_approvals ia
        JOIN approvals a ON a.id = ia.approval_id AND a.company_id = ia.company_id
        WHERE ia.company_id = c.company_id
          AND ia.issue_id = c.id
          AND a.status IN ('pending', 'revision_requested')
      )
      AND NOT EXISTS (
        SELECT 1
        FROM issue_recovery_actions ra
        WHERE ra.company_id = c.company_id
          AND ra.source_issue_id = c.id
          AND ra.status IN ('active', 'escalated')
          AND ra.owner_type = 'board'
      )
      AND NOT (
        (
          c.wt->>'kind' IN ('github_issue', 'github_pr')
          AND coalesce(c.wt->>'repository', '') ~ '^[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9_.-]+$'
          AND jsonb_typeof(c.wt->'number') = 'number'
          AND (c.wt->>'number') ~ '^[1-9][0-9]*$'
        )
        OR (
          c.wt->>'kind' = 'routine'
          AND coalesce(c.wt->>'routineId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND EXISTS (
            SELECT 1
            FROM routines rt
            WHERE rt.company_id = c.company_id
              AND rt.id = (c.wt->>'routineId')::uuid
              AND rt.status = 'active'
          )
        )
        OR (
          c.wt->>'kind' = 'monitor'
          AND coalesce(c.wt->>'nextCheckAt', '') ~ ${UNBLOCK_MONITOR_ISO_PATTERN}
          AND (c.wt->>'nextCheckAt') > to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        )
        OR c.action ~* ${UNBLOCK_GITHUB_URL_PATTERN}
        OR c.action ~* ${UNBLOCK_QUALIFIED_REF_PATTERN}
        OR (c.action ~* ${UNBLOCK_SHORT_REF_CONTEXT_PATTERN} AND c.action ~* ${UNBLOCK_SHORT_REF_PATTERN})
      )
  )
  SELECT
    co.id::text AS company_id,
    co.name AS company,
    count(d.id)::int AS cnt,
    coalesce(max(greatest(extract(epoch FROM now() - d.blocked_since), 0)), 0)::float8 AS oldest_age_seconds,
    coalesce((array_agg(d.id::text ORDER BY d.blocked_since, d.id) FILTER (WHERE d.id IS NOT NULL))[1:${sql.raw(String(BLOCKED_ROOT_MAX_TRACKED_IDS))}], '{}') AS root_ids,
    coalesce((array_agg(coalesce(d.identifier, d.id::text) ORDER BY d.blocked_since, d.id) FILTER (WHERE d.id IS NOT NULL))[1:${sql.raw(String(BLOCKED_ROOT_BURST_MAX_IDENTIFIERS))}], '{}') AS root_identifiers
  FROM companies co
  LEFT JOIN dead_roots d ON d.company_id = co.id
  GROUP BY 1, 2
`;

export const ISSUE_OPEN_AGE_QUANTILES_QUERY = sql`
  SELECT
    c.id::text AS company_id,
    c.name AS company,
    coalesce(
      percentile_cont(0.5) WITHIN GROUP (ORDER BY greatest(extract(epoch FROM now() - i.created_at), 0)),
      0
    )::float8 AS p50_age_seconds,
    coalesce(
      percentile_cont(0.9) WITHIN GROUP (ORDER BY greatest(extract(epoch FROM now() - i.created_at), 0)),
      0
    )::float8 AS p90_age_seconds
  FROM companies c
  LEFT JOIN issues i
    ON i.company_id = c.id
    AND i.hidden_at IS NULL
    AND i.status NOT IN ('done', 'cancelled')
  GROUP BY 1, 2
`;

type AgentPolicyRow = AgentStatusRow & {
  adapter_type?: unknown;
  adapter_config?: unknown;
  runtime_config?: unknown;
};

function effectiveMaxConcurrentRunsFor(row: AgentPolicyRow, now: Date): number {
  return parseHeartbeatPolicy(
    {
      adapterType: typeof row.adapter_type === "string" ? row.adapter_type : "process",
      adapterConfig: row.adapter_config ?? {},
      runtimeConfig: row.runtime_config ?? {},
    } as unknown as Parameters<typeof parseHeartbeatPolicy>[0],
    now,
  ).maxConcurrentRuns;
}

/**
 * Stage-entry lookup for an issue execution stage, evaluated before `$before`.
 *
 * `issue.updated` activity details carry the new `executionState` whenever an
 * execution-policy transition happens. The stage was entered at the earliest
 * event that set `{ currentStageId: stage, status: "pending" }` after the most
 * recent event that moved the issue to any other stage/state. This handles
 * re-entry of the same stage after a changes-requested round.
 */
function stageEnteredAtSql(issueIdExpr: ReturnType<typeof sql.raw>, stageIdExpr: ReturnType<typeof sql.raw>, beforeExpr: ReturnType<typeof sql.raw>) {
  return sql`(
    SELECT min(entry.created_at)
    FROM activity_log entry
    WHERE entry.entity_type = 'issue'
      AND entry.entity_id = ${issueIdExpr}::text
      AND entry.created_at < ${beforeExpr}
      AND entry.details->'executionState'->>'currentStageId' = ${stageIdExpr}
      AND entry.details->'executionState'->>'status' = 'pending'
      AND entry.created_at > coalesce((
        SELECT max(boundary.created_at)
        FROM activity_log boundary
        WHERE boundary.entity_type = 'issue'
          AND boundary.entity_id = ${issueIdExpr}::text
          AND boundary.created_at < ${beforeExpr}
          AND boundary.details ? 'executionState'
          AND (
            coalesce(boundary.details->'executionState'->>'currentStageId', '') <> ${stageIdExpr}
            OR coalesce(boundary.details->'executionState'->>'status', '') <> 'pending'
          )
      ), '-infinity'::timestamptz)
  )`;
}

function waitBucketColumnsSql(waitExpr: ReturnType<typeof sql.raw>) {
  return sql.join(
    APPROVAL_WAIT_BUCKETS.map(
      (le) => sql`count(*) FILTER (WHERE ${waitExpr} IS NOT NULL AND ${waitExpr} <= ${sql.raw(String(le))})::int AS ${sql.raw(`le_${le}`)}`,
    ),
    sql`, `,
  );
}

/**
 * Currently pending approvals by kind and priority, with the age of the oldest
 * measured from entry into the pending approval stage.
 *
 * `board_stage` mirrors `isPendingHumanExecutionStage` + `executionIssueCondition`
 * (`in_review`, pending review/approval stage with a user participant), the same
 * predicate the Approvals queue uses to project Board stage approvals.
 */
export const APPROVALS_PENDING_QUERY = sql`
  WITH board_stage AS (
    SELECT
      issues.company_id,
      coalesce(issues.priority, 'none') AS priority,
      coalesce(
        ${stageEnteredAtSql(sql.raw("issues.id"), sql.raw("(issues.execution_state->>'currentStageId')"), sql.raw("now()"))},
        (
          SELECT max(d.created_at)
          FROM issue_execution_decisions d
          WHERE d.issue_id = issues.id
        ),
        issues.updated_at
      ) AS entered_at
    FROM issues
    WHERE issues.status = 'in_review'
      AND ${executionIssueCondition()}
      AND issues.execution_state->>'status' = 'pending'
      AND issues.execution_state->>'currentStageId' IS NOT NULL
      AND issues.execution_state->>'currentStageType' IN ('approval', 'review')
      AND issues.execution_state->'currentParticipant'->>'type' = 'user'
      AND coalesce(issues.execution_state->'currentParticipant'->>'userId', '') <> ''
  ),
  governance AS (
    SELECT
      a.company_id,
      coalesce((
        SELECT CASE min(CASE li.priority
            WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 WHEN 'low' THEN 4 END)
          WHEN 1 THEN 'critical' WHEN 2 THEN 'high' WHEN 3 THEN 'medium' WHEN 4 THEN 'low' END
        FROM issue_approvals ia
        JOIN issues li ON li.id = ia.issue_id
        WHERE ia.approval_id = a.id
      ), 'none') AS priority,
      greatest(
        a.created_at,
        coalesce((
          SELECT max(r.created_at)
          FROM activity_log r
          WHERE r.company_id = a.company_id
            AND r.entity_type = 'approval'
            AND r.entity_id = a.id::text
            AND r.action = 'approval.resubmitted'
        ), a.created_at)
      ) AS entered_at
    FROM approvals a
    WHERE a.status = 'pending'
      AND a.type <> 'issue_execution_stage'
  ),
  combined AS (
    SELECT company_id, 'board_stage' AS kind, priority, entered_at FROM board_stage
    UNION ALL
    SELECT company_id, 'governance' AS kind, priority, entered_at FROM governance
  )
  SELECT
    c.id::text AS company_id,
    c.name AS company,
    combined.kind,
    combined.priority,
    count(*)::int AS cnt,
    coalesce(max(greatest(extract(epoch FROM now() - combined.entered_at), 0)), 0)::float8 AS oldest_waiting_seconds
  FROM combined
  JOIN companies c ON c.id = combined.company_id
  GROUP BY 1, 2, 3, 4
`;

/**
 * Monotonic approval decisions with turnaround histogram aggregates.
 *
 * - `board_stage`: human (`actor_user_id`) decisions in the append-only
 *   `issue_execution_decisions` table; wait measured from stage entry
 *   (activity_log), falling back to the previous decision on the issue.
 * - `governance`: append-only `approval.approved|rejected|revision_requested`
 *   activity events; wait measured from creation or latest resubmission.
 */
export const APPROVAL_DECISIONS_QUERY = sql`
  WITH board_stage AS (
    SELECT
      d.company_id,
      d.outcome,
      extract(epoch FROM d.created_at - coalesce(
        ${stageEnteredAtSql(sql.raw("d.issue_id"), sql.raw("d.stage_id::text"), sql.raw("d.created_at"))},
        (
          SELECT max(prev.created_at)
          FROM issue_execution_decisions prev
          WHERE prev.issue_id = d.issue_id
            AND prev.created_at < d.created_at
        )
      ))::float8 AS wait_seconds
    FROM issue_execution_decisions d
    WHERE d.actor_user_id IS NOT NULL
  ),
  governance AS (
    SELECT
      al.company_id,
      CASE al.action
        WHEN 'approval.approved' THEN 'approved'
        WHEN 'approval.rejected' THEN 'rejected'
        ELSE 'changes_requested'
      END AS outcome,
      extract(epoch FROM al.created_at - coalesce(
        (
          SELECT max(r.created_at)
          FROM activity_log r
          WHERE r.company_id = al.company_id
            AND r.entity_type = 'approval'
            AND r.entity_id = al.entity_id
            AND r.action = 'approval.resubmitted'
            AND r.created_at < al.created_at
        ),
        a.created_at
      ))::float8 AS wait_seconds
    FROM activity_log al
    LEFT JOIN approvals a ON a.id::text = al.entity_id
    WHERE al.entity_type = 'approval'
      AND al.action IN ('approval.approved', 'approval.rejected', 'approval.revision_requested')
      AND al.entity_id NOT LIKE 'issue-stage:%'
  ),
  combined AS (
    SELECT company_id, 'board_stage' AS kind, outcome,
      CASE WHEN wait_seconds IS NULL THEN NULL ELSE greatest(wait_seconds, 0) END AS wait_seconds
    FROM board_stage
    UNION ALL
    SELECT company_id, 'governance' AS kind, outcome,
      CASE WHEN wait_seconds IS NULL THEN NULL ELSE greatest(wait_seconds, 0) END AS wait_seconds
    FROM governance
  )
  SELECT
    c.id::text AS company_id,
    c.name AS company,
    combined.kind,
    combined.outcome,
    count(*)::int AS cnt,
    count(combined.wait_seconds)::int AS wait_count,
    coalesce(sum(combined.wait_seconds), 0)::float8 AS wait_sum_seconds,
    ${waitBucketColumnsSql(sql.raw("combined.wait_seconds"))}
  FROM combined
  JOIN companies c ON c.id = combined.company_id
  GROUP BY 1, 2, 3, 4
`;

/**
 * Cross-company Issue Created -> Live Verified quantiles (`verified_chain` and
 * `all_done`) plus verify linkage counts across `current_7d` and `prior_7d`.
 * Zero-filled for every company x window.
 */
export const DELIVERY_E2E_QUERY = sql`
  WITH RECURSIVE ref AS (
    SELECT now() AS ref_now
  ),
  windows(window_name) AS (
    VALUES ('current_7d'), ('prior_7d')
  ),
  done_issues AS (
    SELECT
      i.id,
      i.company_id,
      i.parent_id,
      i.assignee_agent_id,
      i.origin_kind,
      i.title,
      i.created_at,
      i.completed_at,
      CASE
        WHEN i.completed_at >= ref.ref_now - interval '7 days' THEN 'current_7d'
        ELSE 'prior_7d'
      END AS window_name
    FROM issues i
    CROSS JOIN ref
    WHERE i.hidden_at IS NULL
      AND i.status = 'done'
      AND i.completed_at IS NOT NULL
      AND i.completed_at >= ref.ref_now - interval '14 days'
      AND i.completed_at <= ref.ref_now
  ),
  all_done_agg AS (
    SELECT
      company_id,
      window_name,
      count(*)::int AS all_done_count,
      coalesce(
        percentile_cont(0.5) WITHIN GROUP (ORDER BY greatest(extract(epoch FROM completed_at - created_at), 0)),
        0
      )::float8 AS all_done_p50_seconds,
      coalesce(
        percentile_cont(0.9) WITHIN GROUP (ORDER BY greatest(extract(epoch FROM completed_at - created_at), 0)),
        0
      )::float8 AS all_done_p90_seconds
    FROM done_issues
    GROUP BY company_id, window_name
  ),
  verify_issues AS (
    SELECT
      i.id,
      i.company_id,
      i.parent_id,
      i.created_at,
      i.completed_at,
      i.window_name,
      (
        i.origin_kind IN ('routine', 'routine_execution')
        OR btrim(i.title) ILIKE 'Evidence%'
        OR btrim(i.title) ILIKE 'Cycle time review%'
      ) AS is_excluded_non_delivery
    FROM done_issues i
    JOIN agents a
      ON a.id = i.assignee_agent_id
      AND a.company_id = i.company_id
    WHERE a.name = 'Verifier'
  ),
  delivery_verify AS (
    SELECT *
    FROM verify_issues
    WHERE NOT is_excluded_non_delivery
  ),
  parent_walk AS (
    SELECT
      v.id AS verify_id,
      v.company_id,
      p.id AS current_id,
      p.parent_id AS next_parent_id,
      p.created_at AS ancestor_created_at,
      1 AS depth,
      ARRAY[v.id, p.id] AS visited
    FROM delivery_verify v
    JOIN issues p
      ON p.id = v.parent_id
      AND p.company_id = v.company_id
    WHERE v.parent_id IS NOT NULL
      AND p.id <> v.id
      AND p.hidden_at IS NULL
      AND p.origin_kind NOT IN ('routine', 'routine_execution')
    UNION ALL
    SELECT
      pw.verify_id,
      pw.company_id,
      p.id AS current_id,
      p.parent_id AS next_parent_id,
      p.created_at AS ancestor_created_at,
      pw.depth + 1 AS depth,
      pw.visited || p.id AS visited
    FROM parent_walk pw
    JOIN issues p
      ON p.id = pw.next_parent_id
      AND p.company_id = pw.company_id
    WHERE pw.depth < 8
      AND pw.next_parent_id IS NOT NULL
      AND p.hidden_at IS NULL
      AND p.origin_kind NOT IN ('routine', 'routine_execution')
      AND NOT (p.id = ANY(pw.visited))
  ),
  parent_origins AS (
    SELECT
      verify_id,
      min(ancestor_created_at) AS origin_created_at
    FROM parent_walk
    GROUP BY verify_id
  ),
  blocks_walk AS (
    SELECT
      v.id AS verify_id,
      v.company_id,
      u.id AS current_id,
      u.created_at AS upstream_created_at,
      1 AS depth,
      ARRAY[v.id, u.id] AS visited
    FROM delivery_verify v
    LEFT JOIN parent_origins po ON po.verify_id = v.id
    JOIN issue_relations r
      ON r.company_id = v.company_id
      AND r.related_issue_id = v.id
      AND r.type = 'blocks'
    JOIN issues u
      ON u.id = r.issue_id
      AND u.company_id = v.company_id
    WHERE po.verify_id IS NULL
      AND u.id <> v.id
      AND u.hidden_at IS NULL
      AND u.origin_kind NOT IN ('routine', 'routine_execution')
    UNION ALL
    SELECT
      bw.verify_id,
      bw.company_id,
      u.id AS current_id,
      u.created_at AS upstream_created_at,
      bw.depth + 1 AS depth,
      bw.visited || u.id AS visited
    FROM blocks_walk bw
    JOIN issue_relations r
      ON r.company_id = bw.company_id
      AND r.related_issue_id = bw.current_id
      AND r.type = 'blocks'
    JOIN issues u
      ON u.id = r.issue_id
      AND u.company_id = bw.company_id
    WHERE bw.depth < 4
      AND u.hidden_at IS NULL
      AND u.origin_kind NOT IN ('routine', 'routine_execution')
      AND NOT (u.id = ANY(bw.visited))
  ),
  blocks_origins AS (
    SELECT
      verify_id,
      min(upstream_created_at) AS origin_created_at
    FROM blocks_walk
    GROUP BY verify_id
  ),
  verify_classified AS (
    SELECT
      v.company_id,
      v.window_name,
      CASE
        WHEN v.is_excluded_non_delivery THEN 'excluded_non_delivery'
        WHEN coalesce(po.origin_created_at, bo.origin_created_at) IS NOT NULL THEN 'linked'
        ELSE 'unlinked'
      END AS linkage,
      CASE
        WHEN NOT v.is_excluded_non_delivery
          AND coalesce(po.origin_created_at, bo.origin_created_at) IS NOT NULL
        THEN greatest(extract(epoch FROM v.completed_at - coalesce(po.origin_created_at, bo.origin_created_at)), 0)
        ELSE NULL
      END AS e2e_duration_seconds
    FROM verify_issues v
    LEFT JOIN parent_origins po ON po.verify_id = v.id
    LEFT JOIN blocks_origins bo ON bo.verify_id = v.id
  ),
  verify_agg AS (
    SELECT
      company_id,
      window_name,
      count(*) FILTER (WHERE linkage = 'linked')::int AS verify_linked_count,
      count(*) FILTER (WHERE linkage = 'unlinked')::int AS verify_unlinked_count,
      count(*) FILTER (WHERE linkage = 'excluded_non_delivery')::int AS verify_excluded_non_delivery_count,
      coalesce(
        percentile_cont(0.5) WITHIN GROUP (ORDER BY e2e_duration_seconds)
          FILTER (WHERE e2e_duration_seconds IS NOT NULL),
        0
      )::float8 AS verified_chain_p50_seconds,
      coalesce(
        percentile_cont(0.9) WITHIN GROUP (ORDER BY e2e_duration_seconds)
          FILTER (WHERE e2e_duration_seconds IS NOT NULL),
        0
      )::float8 AS verified_chain_p90_seconds
    FROM verify_classified
    GROUP BY company_id, window_name
  )
  SELECT
    c.id::text AS company_id,
    c.name AS company,
    w.window_name AS window,
    coalesce(va.verified_chain_p50_seconds, 0)::float8 AS verified_chain_p50_seconds,
    coalesce(va.verified_chain_p90_seconds, 0)::float8 AS verified_chain_p90_seconds,
    coalesce(va.verify_linked_count, 0)::int AS verified_chain_count,
    coalesce(ada.all_done_p50_seconds, 0)::float8 AS all_done_p50_seconds,
    coalesce(ada.all_done_p90_seconds, 0)::float8 AS all_done_p90_seconds,
    coalesce(ada.all_done_count, 0)::int AS all_done_count,
    coalesce(va.verify_linked_count, 0)::int AS verify_linked_count,
    coalesce(va.verify_unlinked_count, 0)::int AS verify_unlinked_count,
    coalesce(va.verify_excluded_non_delivery_count, 0)::int AS verify_excluded_non_delivery_count
  FROM companies c
  CROSS JOIN windows w
  LEFT JOIN all_done_agg ada
    ON ada.company_id = c.id
    AND ada.window_name = w.window_name
  LEFT JOIN verify_agg va
    ON va.company_id = c.id
    AND va.window_name = w.window_name
`;

/**
 * Cross-company deduplicated Flow Efficiency across `current_7d` and `prior_7d`.
 * Joins runs via separate index-friendly `issue_id` and `native_issue_id`
 * branches, clips each run to `[created_at, completed_at]`, and merges
 * overlapping/concurrent intervals per issue via a sweep-line window function
 * so active time never exceeds wall time. Zero-filled per company x window.
 */
export const DELIVERY_FLOW_EFFICIENCY_QUERY = sql`
  WITH ref AS (
    SELECT now() AS ref_now
  ),
  windows(window_name) AS (
    VALUES ('current_7d'), ('prior_7d')
  ),
  done_issues AS (
    SELECT
      i.id,
      i.company_id,
      i.created_at,
      i.completed_at,
      extract(epoch FROM i.completed_at - i.created_at)::float8 AS wall_seconds,
      CASE
        WHEN i.completed_at >= ref.ref_now - interval '7 days' THEN 'current_7d'
        ELSE 'prior_7d'
      END AS window_name
    FROM issues i
    CROSS JOIN ref
    WHERE i.hidden_at IS NULL
      AND i.status = 'done'
      AND i.completed_at IS NOT NULL
      AND i.completed_at > i.created_at
      AND i.completed_at >= ref.ref_now - interval '14 days'
      AND i.completed_at <= ref.ref_now
  ),
  matched_runs AS (
    SELECT
      i.company_id,
      i.id AS issue_id,
      i.window_name,
      greatest(r.started_at, i.created_at) AS s,
      least(coalesce(r.finished_at, i.completed_at), i.completed_at) AS e
    FROM done_issues i
    JOIN heartbeat_runs r
      ON r.company_id = i.company_id
      AND r.issue_id = i.id
    WHERE r.started_at IS NOT NULL
      AND r.started_at < i.completed_at
      AND coalesce(r.finished_at, i.completed_at) > i.created_at
    UNION ALL
    SELECT
      i.company_id,
      i.id AS issue_id,
      i.window_name,
      greatest(r.started_at, i.created_at) AS s,
      least(coalesce(r.finished_at, i.completed_at), i.completed_at) AS e
    FROM done_issues i
    JOIN heartbeat_runs r
      ON r.company_id = i.company_id
      AND r.native_issue_id = i.id
      AND r.issue_id IS DISTINCT FROM i.id
    WHERE r.started_at IS NOT NULL
      AND r.started_at < i.completed_at
      AND coalesce(r.finished_at, i.completed_at) > i.created_at
  ),
  clipped AS (
    SELECT DISTINCT company_id, issue_id, window_name, s, e
    FROM matched_runs
    WHERE e > s
  ),
  ordered AS (
    SELECT
      company_id,
      issue_id,
      window_name,
      s,
      e,
      max(e) OVER (
        PARTITION BY company_id, issue_id
        ORDER BY s ASC, e ASC
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ) AS prev_max_e
    FROM clipped
  ),
  island_tagged AS (
    SELECT
      company_id,
      issue_id,
      window_name,
      s,
      e,
      sum(CASE WHEN prev_max_e IS NULL OR s > prev_max_e THEN 1 ELSE 0 END) OVER (
        PARTITION BY company_id, issue_id
        ORDER BY s ASC, e ASC
        ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
      ) AS island_id
    FROM ordered
  ),
  islands AS (
    SELECT
      company_id,
      issue_id,
      window_name,
      island_id,
      extract(epoch FROM max(e) - min(s))::float8 AS island_seconds
    FROM island_tagged
    GROUP BY company_id, issue_id, window_name, island_id
  ),
  per_issue_active AS (
    SELECT
      company_id,
      issue_id,
      window_name,
      sum(island_seconds)::float8 AS active_seconds
    FROM islands
    GROUP BY company_id, issue_id, window_name
  ),
  per_issue AS (
    SELECT
      i.company_id,
      i.window_name,
      i.wall_seconds,
      least(greatest(coalesce(a.active_seconds, 0), 0), i.wall_seconds)::float8 AS active_seconds
    FROM done_issues i
    LEFT JOIN per_issue_active a
      ON a.company_id = i.company_id
      AND a.issue_id = i.id
      AND a.window_name = i.window_name
  ),
  agg AS (
    SELECT
      company_id,
      window_name,
      coalesce(sum(active_seconds), 0)::float8 AS active_seconds_sum,
      coalesce(sum(wall_seconds), 0)::float8 AS wall_seconds_sum,
      count(*) FILTER (WHERE active_seconds > 0)::int AS issues_with_runs_count,
      count(*) FILTER (WHERE active_seconds <= 0)::int AS issues_without_runs_count
    FROM per_issue
    GROUP BY company_id, window_name
  )
  SELECT
    c.id::text AS company_id,
    c.name AS company,
    w.window_name AS window,
    CASE
      WHEN coalesce(agg.wall_seconds_sum, 0) > 0
      THEN least(greatest(coalesce(agg.active_seconds_sum, 0) / agg.wall_seconds_sum, 0), 1)
      ELSE 0
    END::float8 AS flow_efficiency_ratio,
    coalesce(agg.active_seconds_sum, 0)::float8 AS active_seconds_sum,
    coalesce(agg.wall_seconds_sum, 0)::float8 AS wall_seconds_sum,
    coalesce(agg.issues_with_runs_count, 0)::int AS issues_with_runs_count,
    coalesce(agg.issues_without_runs_count, 0)::int AS issues_without_runs_count
  FROM companies c
  CROSS JOIN windows w
  LEFT JOIN agg
    ON agg.company_id = c.id
    AND agg.window_name = w.window_name
`;

/**
 * Cross-company Completed Board-stage wait quantiles (p50/p90) and entry-source
 * attribution counts across `current_7d` and `prior_7d`. Uses lateral
 * index-backed lookups per decision row bounded to the 14-day window so
 * `activity_log` and `heartbeat_runs` are never full-scanned. Zero-filled per
 * company x window.
 */
export const DELIVERY_BOARD_WAIT_QUERY = sql`
  WITH ref AS (
    SELECT now() AS ref_now
  ),
  windows(window_name) AS (
    VALUES ('current_7d'), ('prior_7d')
  ),
  board_decisions AS (
    SELECT
      d.id,
      d.company_id,
      d.issue_id,
      d.created_at AS decided_at,
      i.created_at AS issue_created_at,
      CASE
        WHEN d.created_at >= ref.ref_now - interval '7 days' THEN 'current_7d'
        ELSE 'prior_7d'
      END AS window_name
    FROM issue_execution_decisions d
    JOIN issues i
      ON i.id = d.issue_id
      AND i.company_id = d.company_id
    CROSS JOIN ref
    WHERE i.hidden_at IS NULL
      AND d.stage_type = 'approval'
      AND d.outcome IN ('approved', 'changes_requested', 'rejected')
      AND d.created_at >= ref.ref_now - interval '14 days'
      AND d.created_at <= ref.ref_now
  ),
  attributed AS (
    SELECT
      bd.company_id,
      bd.window_name,
      CASE
        WHEN prev_dec.entered_at IS NOT NULL THEN 'prev_decision'
        WHEN act_entry.entered_at IS NOT NULL THEN 'activity_log'
        ELSE 'issue_or_run'
      END AS entry_source,
      greatest(
        extract(
          epoch FROM bd.decided_at - CASE
            WHEN prev_dec.entered_at IS NOT NULL THEN prev_dec.entered_at
            WHEN act_entry.entered_at IS NOT NULL THEN act_entry.entered_at
            ELSE greatest(coalesce(run_entry.last_run_finished_at, bd.issue_created_at), bd.issue_created_at)
          END
        ),
        0
      )::float8 AS wait_seconds
    FROM board_decisions bd
    LEFT JOIN LATERAL (
      SELECT pd.created_at AS entered_at
      FROM issue_execution_decisions pd
      WHERE pd.company_id = bd.company_id
        AND pd.issue_id = bd.issue_id
        AND pd.id <> bd.id
        AND pd.created_at < bd.decided_at
      ORDER BY pd.created_at DESC
      LIMIT 1
    ) prev_dec ON true
    LEFT JOIN LATERAL (
      SELECT al.created_at AS entered_at
      FROM activity_log al
      WHERE prev_dec.entered_at IS NULL
        AND al.company_id = bd.company_id
        AND al.entity_type = 'issue'
        AND al.entity_id = bd.issue_id::text
        AND al.created_at <= bd.decided_at
        AND (
          al.details->'executionState'->>'currentStageType' = 'approval'
          OR al.details->>'currentStageType' = 'approval'
          OR al.details->>'status' = 'in_review'
          OR al.details->>'toStatus' = 'in_review'
          OR al.details->'patch'->>'status' = 'in_review'
        )
      ORDER BY al.created_at DESC
      LIMIT 1
    ) act_entry ON true
    LEFT JOIN LATERAL (
      SELECT max(finished_at) AS last_run_finished_at
      FROM (
        SELECT r.finished_at
        FROM heartbeat_runs r
        WHERE prev_dec.entered_at IS NULL
          AND act_entry.entered_at IS NULL
          AND r.company_id = bd.company_id
          AND r.issue_id = bd.issue_id
          AND r.finished_at IS NOT NULL
          AND r.finished_at <= bd.decided_at
        UNION ALL
        SELECT r.finished_at
        FROM heartbeat_runs r
        WHERE prev_dec.entered_at IS NULL
          AND act_entry.entered_at IS NULL
          AND r.company_id = bd.company_id
          AND r.native_issue_id = bd.issue_id
          AND r.issue_id IS DISTINCT FROM bd.issue_id
          AND r.finished_at IS NOT NULL
          AND r.finished_at <= bd.decided_at
      ) rr
    ) run_entry ON true
  ),
  agg AS (
    SELECT
      company_id,
      window_name,
      coalesce(percentile_cont(0.5) WITHIN GROUP (ORDER BY wait_seconds), 0)::float8 AS p50_seconds,
      coalesce(percentile_cont(0.9) WITHIN GROUP (ORDER BY wait_seconds), 0)::float8 AS p90_seconds,
      count(*) FILTER (WHERE entry_source = 'prev_decision')::int AS prev_decision_count,
      count(*) FILTER (WHERE entry_source = 'activity_log')::int AS activity_log_count,
      count(*) FILTER (WHERE entry_source = 'issue_or_run')::int AS issue_or_run_count
    FROM attributed
    GROUP BY company_id, window_name
  )
  SELECT
    c.id::text AS company_id,
    c.name AS company,
    w.window_name AS window,
    coalesce(agg.p50_seconds, 0)::float8 AS p50_seconds,
    coalesce(agg.p90_seconds, 0)::float8 AS p90_seconds,
    coalesce(agg.prev_decision_count, 0)::int AS prev_decision_count,
    coalesce(agg.activity_log_count, 0)::int AS activity_log_count,
    coalesce(agg.issue_or_run_count, 0)::int AS issue_or_run_count
  FROM companies c
  CROSS JOIN windows w
  LEFT JOIN agg
    ON agg.company_id = c.id
    AND agg.window_name = w.window_name
`;

function normalizeApprovalPendingRows(rows: Record<string, unknown>[]): ApprovalPendingRow[] {
  return rows.map((r) => ({
    company_id: String(r.company_id),
    company: String(r.company),
    kind: boundedLabel(r.kind, APPROVAL_KINDS, "governance") as ApprovalKind,
    priority: boundedLabel(r.priority, APPROVAL_PRIORITIES, "none"),
    cnt: Number(r.cnt) || 0,
    oldest_waiting_seconds: Number(r.oldest_waiting_seconds) || 0,
  }));
}

function normalizeApprovalDecisionRows(rows: Record<string, unknown>[]): ApprovalDecisionRow[] {
  // Unknown kinds/outcomes are dropped rather than coerced so they never inflate
  // a real outcome series (e.g. counting an unrecognized decision as approved).
  return rows.filter(
    (r) => APPROVAL_KINDS.includes(String(r.kind) as ApprovalKind)
      && (APPROVAL_OUTCOMES as readonly string[]).includes(String(r.outcome)),
  ).map((r) => ({
    company_id: String(r.company_id),
    company: String(r.company),
    kind: boundedLabel(r.kind, APPROVAL_KINDS, "governance") as ApprovalKind,
    outcome: boundedLabel(r.outcome, APPROVAL_OUTCOMES, "approved"),
    cnt: Number(r.cnt) || 0,
    wait_count: Number(r.wait_count) || 0,
    wait_sum_seconds: Number(r.wait_sum_seconds) || 0,
    wait_buckets: APPROVAL_WAIT_BUCKETS.map((le) => Number(r[`le_${le}`]) || 0),
  }));
}

function normalizeDeliveryWindow(raw: unknown): DeliveryWindow {
  return String(raw) === "prior_7d" ? "prior_7d" : "current_7d";
}

export async function queryDeliveryLifecycleSnapshot(
  db: Db,
  now: () => Date = () => new Date(),
): Promise<DeliveryLifecycleSnapshot> {
  const [
    phaseRes,
    throughputRes,
    assigneeRes,
    runRes,
    agentRes,
    blockedAttentionRes,
    openAgeQuantilesRes,
    approvalsPendingRes,
    approvalDecisionsRes,
    blockedRootsWithoutWakeTargetRes,
    deliveryE2eRes,
    deliveryFlowRes,
    deliveryBoardWaitRes,
  ] = await Promise.all([
    db.execute(sql`
      SELECT
        c.id::text AS company_id,
        c.name AS company,
        coalesce(p.name, 'unassigned') AS project,
        i.status AS status,
        coalesce(i.execution_state->>'currentStageType', 'none') AS stage_type,
        count(*)::int AS cnt,
        coalesce(max(CASE WHEN i.status NOT IN ('done', 'cancelled')
          THEN greatest(extract(epoch FROM now() - i.created_at), 0) END), 0)::float8 AS oldest_age_seconds
      FROM issues i
      JOIN companies c ON c.id = i.company_id
      LEFT JOIN projects p ON p.id = i.project_id
      WHERE i.hidden_at IS NULL
      GROUP BY 1, 2, 3, 4, 5
    `),
    db.execute(ISSUE_THROUGHPUT_QUERY),
    db.execute(sql`
      SELECT
        c.id::text AS company_id,
        c.name AS company,
        CASE
          WHEN i.assignee_agent_id IS NOT NULL THEN coalesce(a.role, 'agent')
          WHEN i.assignee_user_id IS NOT NULL THEN 'board'
          ELSE 'unassigned'
        END AS role,
        CASE
          WHEN i.assignee_agent_id IS NOT NULL THEN coalesce(a.name, 'unknown')
          WHEN i.assignee_user_id IS NOT NULL THEN 'Board'
          ELSE 'Unassigned'
        END AS assignee,
        i.status AS status,
        count(*)::int AS cnt,
        coalesce(max(greatest(extract(epoch FROM now() - i.updated_at), 0)), 0)::float8 AS oldest_stale_seconds
      FROM issues i
      JOIN companies c ON c.id = i.company_id
      LEFT JOIN agents a ON a.id = i.assignee_agent_id
      WHERE i.hidden_at IS NULL
        AND i.status NOT IN ('done', 'cancelled')
      GROUP BY 1, 2, 3, 4, 5
    `),
    db.execute(RUN_STATUSES_QUERY),
    db.execute(sql`
      SELECT
        c.id::text AS company_id,
        c.name AS company,
        a.role AS role,
        a.name AS agent,
        a.status AS status,
        a.adapter_type AS adapter_type,
        a.adapter_config AS adapter_config,
        a.runtime_config AS runtime_config
      FROM agents a
      JOIN companies c ON c.id = a.company_id
      WHERE a.status <> 'terminated'
    `),
    db.execute(ISSUE_BLOCKED_ATTENTION_QUERY),
    db.execute(ISSUE_OPEN_AGE_QUANTILES_QUERY),
    db.execute(APPROVALS_PENDING_QUERY),
    db.execute(APPROVAL_DECISIONS_QUERY),
    db.execute(BLOCKED_ROOTS_WITHOUT_WAKE_TARGET_QUERY),
    db.execute(DELIVERY_E2E_QUERY),
    db.execute(DELIVERY_FLOW_EFFICIENCY_QUERY),
    db.execute(DELIVERY_BOARD_WAIT_QUERY),
  ]);
  const policyNow = now();

  return {
    issuePhases: extractRows<IssuePhaseRow>(phaseRes).map((r) => ({
      company_id: String(r.company_id),
      company: String(r.company),
      project: String(r.project),
      status: String(r.status),
      stage_type: String(r.stage_type),
      cnt: Number(r.cnt) || 0,
      oldest_age_seconds: Number(r.oldest_age_seconds) || 0,
    })),
    issueThroughput: extractRows<IssueThroughputRow>(throughputRes).map((r) => ({
      company_id: String(r.company_id),
      company: String(r.company),
      created_events: Number(r.created_events) || 0,
      completed_events: Number(r.completed_events) || 0,
    })),
    issueAssignees: extractRows<IssueAssigneeRow>(assigneeRes).map((r) => ({
      company_id: String(r.company_id),
      company: String(r.company),
      role: String(r.role),
      assignee: String(r.assignee),
      status: String(r.status),
      cnt: Number(r.cnt) || 0,
      oldest_stale_seconds: Number(r.oldest_stale_seconds) || 0,
    })),
    runStatuses: extractRows<RunStatusRow>(runRes).map((r) => ({
      company_id: String(r.company_id),
      company: String(r.company),
      role: String(r.role),
      agent: String(r.agent),
      status: String(r.status),
      cnt: Number(r.cnt) || 0,
      oldest_queued_age_seconds: Number(r.oldest_queued_age_seconds) || 0,
    })),
    agents: extractRows<AgentPolicyRow>(agentRes).map((r) => ({
      company_id: String(r.company_id),
      company: String(r.company),
      role: String(r.role),
      agent: String(r.agent),
      status: String(r.status),
      max_concurrent_runs: effectiveMaxConcurrentRunsFor(r, policyNow),
    })),
    blockedAttention: extractRows<IssueBlockedAttentionRow>(blockedAttentionRes).map((r) => {
      const rawState = String(r.state);
      const state: BlockedAttentionState = BLOCKED_ATTENTION_STATES.has(rawState)
        ? (rawState as BlockedAttentionState)
        : "self_blocked";
      return {
        company_id: String(r.company_id),
        company: String(r.company),
        state,
        tree_live: String(r.tree_live) === "true" ? "true" : "false",
        has_closed_blocker: String(r.has_closed_blocker) === "true" ? "true" : "false",
        cnt: Number(r.cnt) || 0,
      };
    }),
    openIssueAgeQuantiles: extractRows<OpenIssueAgeQuantileRow>(openAgeQuantilesRes).map((r) => ({
      company_id: String(r.company_id),
      company: String(r.company),
      p50_age_seconds: Number(r.p50_age_seconds) || 0,
      p90_age_seconds: Number(r.p90_age_seconds) || 0,
    })),
    approvalsPending: normalizeApprovalPendingRows(extractRows<Record<string, unknown>>(approvalsPendingRes)),
    approvalDecisions: normalizeApprovalDecisionRows(extractRows<Record<string, unknown>>(approvalDecisionsRes)),
    blockedRootsWithoutWakeTarget: normalizeBlockedRootsWithoutWakeTargetRows(
      extractRows<Record<string, unknown>>(blockedRootsWithoutWakeTargetRes),
    ),
    deliveryE2e: extractRows<DeliveryE2eRow>(deliveryE2eRes).map((r) => ({
      company_id: String(r.company_id),
      company: String(r.company),
      window: normalizeDeliveryWindow(r.window),
      verified_chain_p50_seconds: Number(r.verified_chain_p50_seconds) || 0,
      verified_chain_p90_seconds: Number(r.verified_chain_p90_seconds) || 0,
      verified_chain_count: Number(r.verified_chain_count) || 0,
      all_done_p50_seconds: Number(r.all_done_p50_seconds) || 0,
      all_done_p90_seconds: Number(r.all_done_p90_seconds) || 0,
      all_done_count: Number(r.all_done_count) || 0,
      verify_linked_count: Number(r.verify_linked_count) || 0,
      verify_unlinked_count: Number(r.verify_unlinked_count) || 0,
      verify_excluded_non_delivery_count: Number(r.verify_excluded_non_delivery_count) || 0,
    })),
    deliveryFlowEfficiency: extractRows<DeliveryFlowEfficiencyRow>(deliveryFlowRes).map((r) => {
      const rawRatio = Number(r.flow_efficiency_ratio) || 0;
      return {
        company_id: String(r.company_id),
        company: String(r.company),
        window: normalizeDeliveryWindow(r.window),
        flow_efficiency_ratio: Math.min(Math.max(rawRatio, 0), 1),
        active_seconds_sum: Number(r.active_seconds_sum) || 0,
        wall_seconds_sum: Number(r.wall_seconds_sum) || 0,
        issues_with_runs_count: Number(r.issues_with_runs_count) || 0,
        issues_without_runs_count: Number(r.issues_without_runs_count) || 0,
      };
    }),
    deliveryBoardWait: extractRows<DeliveryBoardWaitRow>(deliveryBoardWaitRes).map((r) => ({
      company_id: String(r.company_id),
      company: String(r.company),
      window: normalizeDeliveryWindow(r.window),
      p50_seconds: Number(r.p50_seconds) || 0,
      p90_seconds: Number(r.p90_seconds) || 0,
      prev_decision_count: Number(r.prev_decision_count) || 0,
      activity_log_count: Number(r.activity_log_count) || 0,
      issue_or_run_count: Number(r.issue_or_run_count) || 0,
    })),
  };
}

function textArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((entry) => String(entry));
  // Some drivers return Postgres arrays as their text literal: {a,b}.
  if (typeof value === "string" && value.startsWith("{") && value.endsWith("}")) {
    const body = value.slice(1, -1);
    return body ? body.split(",").map((entry) => entry.replace(/^"|"$/g, "")) : [];
  }
  return [];
}

function normalizeBlockedRootsWithoutWakeTargetRows(rows: Record<string, unknown>[]): BlockedRootsWithoutWakeTargetRow[] {
  return rows.map((r) => ({
    company_id: String(r.company_id),
    company: String(r.company),
    cnt: Number(r.cnt) || 0,
    oldest_age_seconds: Number(r.oldest_age_seconds) || 0,
    root_ids: textArray(r.root_ids),
    root_identifiers: textArray(r.root_identifiers).slice(0, BLOCKED_ROOT_BURST_MAX_IDENTIFIERS),
  }));
}

/**
 * Debounces the `blocked_roots_without_wake_target_burst` warn log: at most
 * once per interval per company for an unchanged set of roots, and at once
 * when a root joins the set.
 */
export function createBlockedRootBurstLogger(
  log: { warn: (obj: Record<string, unknown>, msg: string) => void },
  intervalMs: number = BLOCKED_ROOT_BURST_LOG_INTERVAL_MS,
) {
  const lastByCompany = new Map<string, { at: number; rootIds: Set<string> }>();
  return (rows: BlockedRootsWithoutWakeTargetRow[] | undefined, nowMs: number) => {
    const seen = new Set<string>();
    for (const row of rows ?? []) {
      if (row.cnt <= 0) continue;
      seen.add(row.company_id);
      const last = lastByCompany.get(row.company_id);
      const grew = !last || row.root_ids.some((id) => !last.rootIds.has(id));
      if (!grew && nowMs - last.at < intervalMs) continue;
      lastByCompany.set(row.company_id, { at: nowMs, rootIds: new Set(row.root_ids) });
      log.warn(
        {
          event: "blocked_roots_without_wake_target_burst",
          companyId: row.company_id,
          company: row.company,
          count: row.cnt,
          oldestSeconds: Math.round(row.oldest_age_seconds),
          rootIdentifiers: row.root_identifiers.slice(0, BLOCKED_ROOT_BURST_MAX_IDENTIFIERS),
        },
        "Agent-owned blocked roots have no wake target",
      );
    }
    // A company that cleared its dead roots starts fresh on the next burst.
    for (const companyId of lastByCompany.keys()) {
      if (!seen.has(companyId)) lastByCompany.delete(companyId);
    }
  };
}

export function registerDeliveryLifecycleMetrics(
  registry: Registry,
  db: Db | null,
  options: DeliveryLifecycleMetricsOptions = {},
): void {
  const load = options.loadSnapshot ?? (db ? () => queryDeliveryLifecycleSnapshot(db) : null);
  if (!load) return;

  const refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());
  let cached: DeliveryLifecycleSnapshot | null = null;
  let lastLoadedAt = -Infinity;
  let lastSuccessUnixSeconds: number | null = null;
  let inFlight: Promise<DeliveryLifecycleSnapshot | null> | null = null;
  const logBlockedRootBurst = createBlockedRootBurstLogger(options.logger ?? defaultLogger);

  const refreshFailures = new Counter({
    name: "paperclip_delivery_metrics_refresh_failures_total",
    help: "Count of failed delivery lifecycle metrics snapshot loads (the previous snapshot keeps being served).",
    registers: [registry],
    async collect() {
      // Trigger (or join) the refresh so a failure in this scrape is counted in this scrape.
      await getSnapshot();
    },
  });

  const getSnapshot = async (): Promise<DeliveryLifecycleSnapshot | null> => {
    const ts = now();
    if (cached && ts - lastLoadedAt < refreshIntervalMs) return cached;
    if (!inFlight) {
      inFlight = load()
        .then((snap) => {
          cached = snap;
          lastLoadedAt = now();
          lastSuccessUnixSeconds = lastLoadedAt / 1000;
          try {
            logBlockedRootBurst(snap.blockedRootsWithoutWakeTarget, lastLoadedAt);
          } catch (err) {
            options.onError?.(err);
          }
          return snap;
        })
        .catch((err) => {
          refreshFailures.inc();
          options.onError?.(err);
          return cached;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };

  const snapshotTimestamp = new Gauge({
    name: "paperclip_delivery_metrics_snapshot_timestamp_seconds",
    help: "Unix time in seconds of the last successful delivery lifecycle metrics snapshot load (0 until the first success).",
    registers: [registry],
    async collect() {
      await getSnapshot();
      this.set(lastSuccessUnixSeconds ?? 0);
    },
  });

  const agents = new Gauge({
    name: "paperclip_agents",
    help: "1 per non-terminated agent, labelled with its current status (active, idle, running, paused, error, ...).",
    labelNames: ["company_id", "company", "role", "agent", "status"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap?.agents) return;
      for (const row of snap.agents) {
        this.set(
          {
            company_id: row.company_id,
            company: row.company,
            role: row.role,
            agent: row.agent,
            status: row.status,
          },
          1,
        );
      }
    },
  });

  const issuesByPhase = new Gauge({
    name: "paperclip_issues_by_phase",
    help: "Current count of non-hidden Paperclip issues grouped by company, project, status, and execution stage type.",
    labelNames: ["company_id", "company", "project", "status", "stage_type"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap) return;
      for (const row of snap.issuePhases) {
        this.set(
          {
            company_id: row.company_id,
            company: row.company,
            project: row.project,
            status: row.status,
            stage_type: row.stage_type,
          },
          row.cnt,
        );
      }
    },
  });

  const oldestOpenAge = new Gauge({
    name: "paperclip_issues_oldest_open_age_seconds",
    help: "Age in seconds of the oldest open Paperclip issue in each lifecycle phase.",
    labelNames: ["company_id", "company", "project", "status", "stage_type"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap) return;
      for (const row of snap.issuePhases) {
        if (TERMINAL_ISSUE_STATUSES.has(row.status) || row.cnt <= 0) continue;
        this.set(
          {
            company_id: row.company_id,
            company: row.company,
            project: row.project,
            status: row.status,
            stage_type: row.stage_type,
          },
          row.oldest_age_seconds,
        );
      }
    },
  });

  const issuesCreatedTotal = new Gauge({
    name: "paperclip_issues_created_total",
    help: "Monotonic count of issue.created lifecycle events per company from activity_log.",
    labelNames: ["company_id", "company"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap) return;
      for (const row of snap.issueThroughput) {
        this.set({ company_id: row.company_id, company: row.company }, row.created_events);
      }
    },
  });

  const issuesCompletedTotal = new Gauge({
    name: "paperclip_issues_completed_total",
    help: "Monotonic count of transitions into done status per company from activity_log.",
    labelNames: ["company_id", "company"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap) return;
      for (const row of snap.issueThroughput) {
        this.set({ company_id: row.company_id, company: row.company }, row.completed_events);
      }
    },
  });

  const issuesOpenByAssignee = new Gauge({
    name: "paperclip_issues_open_by_assignee",
    help: "Current open Paperclip issues grouped by company, assignee role, assignee name, and status.",
    labelNames: ["company_id", "company", "role", "assignee", "status"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap) return;
      for (const row of snap.issueAssignees) {
        this.set(
          {
            company_id: row.company_id,
            company: row.company,
            role: row.role,
            assignee: row.assignee,
            status: row.status,
          },
          row.cnt,
        );
      }
    },
  });

  const assigneeOldestStale = new Gauge({
    name: "paperclip_issues_assignee_oldest_stale_seconds",
    help: "Seconds since last update of the stalest open issue per assignee and status.",
    labelNames: ["company_id", "company", "role", "assignee", "status"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap) return;
      for (const row of snap.issueAssignees) {
        this.set(
          {
            company_id: row.company_id,
            company: row.company,
            role: row.role,
            assignee: row.assignee,
            status: row.status,
          },
          row.oldest_stale_seconds,
        );
      }
    },
  });

  const runsActive = new Gauge({
    name: "paperclip_runs_active",
    help: "Current active or queued agent heartbeat runs by company, role, agent, and status.",
    labelNames: ["company_id", "company", "role", "agent", "status"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap) return;
      for (const row of snap.agents ?? []) {
        for (const status of ZERO_FILLED_RUN_STATUSES) {
          this.set(
            {
              company_id: row.company_id,
              company: row.company,
              role: row.role,
              agent: row.agent,
              status,
            },
            0,
          );
        }
      }
      for (const row of snap.runStatuses) {
        if (!ACTIVE_RUN_STATUSES.has(row.status)) continue;
        this.set(
          {
            company_id: row.company_id,
            company: row.company,
            role: row.role,
            agent: row.agent,
            status: row.status,
          },
          row.cnt,
        );
      }
    },
  });

  const terminalRunHighWater = new Map<
    string,
    { company_id: string; company: string; role: string; agent: string; status: string; value: number }
  >();

  const runsTotal = new Gauge({
    name: "paperclip_runs_total",
    help: "Count of agent heartbeat runs by company, role, agent, and status (monotonic for terminal statuses; pending native same-run retries are reported as scheduled_retry until final settlement).",
    labelNames: ["company_id", "company", "role", "agent", "status"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap) return;
      const seenTerminalKeys = new Set<string>();
      for (const row of snap.runStatuses) {
        const labels = {
          company_id: row.company_id,
          company: row.company,
          role: row.role,
          agent: row.agent,
          status: row.status,
        };
        if (TERMINAL_RUN_STATUSES.has(row.status)) {
          const key = `${row.company_id}\0${row.company}\0${row.role}\0${row.agent}\0${row.status}`;
          seenTerminalKeys.add(key);
          const prev = terminalRunHighWater.get(key)?.value ?? 0;
          const value = Math.max(prev, row.cnt);
          terminalRunHighWater.set(key, { ...labels, value });
          this.set(labels, value);
        } else {
          this.set(labels, row.cnt);
        }
      }
      for (const [key, entry] of terminalRunHighWater) {
        if (seenTerminalKeys.has(key)) continue;
        this.set(
          {
            company_id: entry.company_id,
            company: entry.company,
            role: entry.role,
            agent: entry.agent,
            status: entry.status,
          },
          entry.value,
        );
      }
    },
  });

  const runsOldestQueuedAge = new Gauge({
    name: "paperclip_runs_oldest_queued_age_seconds",
    help: "Seconds since the oldest queued heartbeat run per agent became runnable (0 when nothing is queued).",
    labelNames: ["company_id", "company", "role", "agent"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap) return;
      for (const row of snap.agents ?? []) {
        this.set({ company_id: row.company_id, company: row.company, role: row.role, agent: row.agent }, 0);
      }
      for (const row of snap.runStatuses) {
        if (row.status !== "queued" || row.cnt <= 0) continue;
        this.set(
          { company_id: row.company_id, company: row.company, role: row.role, agent: row.agent },
          row.oldest_queued_age_seconds ?? 0,
        );
      }
    },
  });

  const agentMaxConcurrentRuns = new Gauge({
    name: "paperclip_agent_max_concurrent_runs",
    help: "Effective concurrent heartbeat run cap per non-terminated agent now (concurrency windows and provider overrides applied).",
    labelNames: ["company_id", "company", "role", "agent"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap) return;
      for (const row of snap.agents ?? []) {
        if (row.max_concurrent_runs === undefined) continue;
        this.set(
          { company_id: row.company_id, company: row.company, role: row.role, agent: row.agent },
          row.max_concurrent_runs,
        );
      }
    },
  });

  const agentRunsQueued = new Gauge({
    name: "paperclip_agent_runs_queued",
    help: "Current count of queued and scheduled_retry heartbeat runs per non-terminated agent (0 when nothing is queued).",
    labelNames: ["company_id", "company", "role", "agent"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap) return;
      const counts = new Map<
        string,
        { company_id: string; company: string; role: string; agent: string; cnt: number }
      >();
      const keyOf = (r: { company_id: string; company: string; role: string; agent: string }) =>
        `${r.company_id}\0${r.company}\0${r.role}\0${r.agent}`;
      for (const row of snap.agents ?? []) {
        counts.set(keyOf(row), {
          company_id: row.company_id,
          company: row.company,
          role: row.role,
          agent: row.agent,
          cnt: 0,
        });
      }
      for (const row of snap.runStatuses) {
        if (!QUEUED_RUN_STATUSES.has(row.status)) continue;
        const key = keyOf(row);
        const entry = counts.get(key);
        if (entry) {
          entry.cnt += row.cnt;
        } else {
          counts.set(key, {
            company_id: row.company_id,
            company: row.company,
            role: row.role,
            agent: row.agent,
            cnt: row.cnt,
          });
        }
      }
      for (const entry of counts.values()) {
        this.set(
          { company_id: entry.company_id, company: entry.company, role: entry.role, agent: entry.agent },
          entry.cnt,
        );
      }
    },
  });

  const issuesBlockedByAttention = new Gauge({
    name: "paperclip_issues_blocked_by_attention",
    help: "Current count of open blocked Paperclip issues grouped by blocker attention state, blocker tree liveness, and closed-blocker status.",
    labelNames: ["company_id", "company", "state", "tree_live", "has_closed_blocker"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap?.blockedAttention) return;
      for (const row of snap.blockedAttention) {
        this.set(
          {
            company_id: row.company_id,
            company: row.company,
            state: row.state,
            tree_live: row.tree_live,
            has_closed_blocker: row.has_closed_blocker,
          },
          row.cnt,
        );
      }
    },
  });

  const issuesOpenAgeQuantile = new Gauge({
    name: "paperclip_issues_open_age_seconds_quantile",
    help: "Open Paperclip backlog age quantiles (p50 and p90) in seconds per company.",
    labelNames: ["company_id", "company", "quantile"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap?.openIssueAgeQuantiles) return;
      for (const row of snap.openIssueAgeQuantiles) {
        this.set({ company_id: row.company_id, company: row.company, quantile: "0.5" }, row.p50_age_seconds);
        this.set({ company_id: row.company_id, company: row.company, quantile: "0.9" }, row.p90_age_seconds);
      }
    },
  });

  const blockedRootsWithoutWakeTarget = new Gauge({
    name: "paperclip_blocked_roots_without_wake_target",
    help: "Agent-owned blocked root issues blocked over 4h with no open blocker, live tree, pending human path, monitor, or recognized unblockDescriptor wake target.",
    labelNames: ["company_id", "company"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap?.blockedRootsWithoutWakeTarget) return;
      for (const row of snap.blockedRootsWithoutWakeTarget) {
        this.set({ company_id: row.company_id, company: row.company }, row.cnt);
      }
    },
  });

  const blockedRootsWithoutWakeTargetOldest = new Gauge({
    name: "paperclip_blocked_roots_without_wake_target_oldest_seconds",
    help: "Seconds the oldest agent-owned blocked root without a wake target has been blocked (0 when none).",
    labelNames: ["company_id", "company"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap?.blockedRootsWithoutWakeTarget) return;
      for (const row of snap.blockedRootsWithoutWakeTarget) {
        this.set({ company_id: row.company_id, company: row.company }, row.cnt > 0 ? row.oldest_age_seconds : 0);
      }
    },
  });

  void snapshotTimestamp;
  void agents;
  void blockedRootsWithoutWakeTarget;
  void blockedRootsWithoutWakeTargetOldest;
  registerApprovalMetrics(registry, getSnapshot);

  void issuesByPhase;
  void oldestOpenAge;
  void issuesCreatedTotal;
  void issuesCompletedTotal;
  void issuesOpenByAssignee;
  void assigneeOldestStale;
  void runsActive;
  void runsTotal;
  void runsOldestQueuedAge;
  void agentMaxConcurrentRuns;
  void agentRunsQueued;
  void issuesBlockedByAttention;
  void issuesOpenAgeQuantile;
}

const APPROVAL_PENDING_LABELS = ["company_id", "company", "kind", "priority"] as const;
const APPROVAL_DECISION_LABELS = ["company_id", "company", "kind", "outcome"] as const;

export const APPROVAL_METRIC_NAMES = [
  "paperclip_approvals_pending",
  "paperclip_approvals_oldest_waiting_seconds",
  "paperclip_approvals_decisions_total",
  "paperclip_approvals_wait_duration_seconds",
] as const;

/**
 * Histogram whose buckets are materialized from a cached DB aggregate instead
 * of in-process `observe()` calls, so turnaround history survives restarts and
 * stays consistent across server replicas. Renders standard `_bucket`/`_sum`/
 * `_count` series with `# TYPE histogram`.
 */
class SnapshotHistogram {
  readonly type = "histogram";
  readonly aggregator = "sum";

  constructor(
    readonly name: string,
    readonly help: string,
    readonly labelNames: readonly string[],
    private readonly load: () => Promise<
      Array<{ labels: Record<string, string>; buckets: number[]; sum: number; count: number }>
    >,
    private readonly upperBounds: readonly number[],
  ) {}

  async get() {
    const series = await this.load();
    const values: Array<{ metricName: string; labels: Record<string, string | number>; value: number }> = [];
    for (const entry of series) {
      this.upperBounds.forEach((le, index) => {
        values.push({
          metricName: `${this.name}_bucket`,
          labels: { ...entry.labels, le },
          value: entry.buckets[index] ?? 0,
        });
      });
      values.push({ metricName: `${this.name}_bucket`, labels: { ...entry.labels, le: "+Inf" }, value: entry.count });
      values.push({ metricName: `${this.name}_sum`, labels: entry.labels, value: entry.sum });
      values.push({ metricName: `${this.name}_count`, labels: entry.labels, value: entry.count });
    }
    return { name: this.name, help: this.help, type: this.type, values, aggregator: this.aggregator };
  }

  reset(): void {}
}

function registerApprovalMetrics(
  registry: Registry,
  getSnapshot: () => Promise<DeliveryLifecycleSnapshot | null>,
): void {
  const pendingLabels = (row: ApprovalPendingRow) => ({
    company_id: row.company_id,
    company: row.company,
    kind: row.kind,
    priority: row.priority,
  });
  const decisionLabels = (row: ApprovalDecisionRow) => ({
    company_id: row.company_id,
    company: row.company,
    kind: row.kind,
    outcome: row.outcome,
  });

  new Gauge({
    name: "paperclip_approvals_pending",
    help: "Current pending approvals by company, kind (board_stage|governance), and priority (critical|high|medium|low|none).",
    labelNames: [...APPROVAL_PENDING_LABELS],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap) return;
      for (const row of snap.approvalsPending ?? []) {
        if (row.cnt <= 0) continue;
        this.set(pendingLabels(row), row.cnt);
      }
    },
  });

  new Gauge({
    name: "paperclip_approvals_oldest_waiting_seconds",
    help: "Seconds since the oldest pending approval entered the pending approval stage, by company, kind, and priority.",
    labelNames: [...APPROVAL_PENDING_LABELS],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap) return;
      for (const row of snap.approvalsPending ?? []) {
        if (row.cnt <= 0) continue;
        this.set(pendingLabels(row), row.oldest_waiting_seconds);
      }
    },
  });

  new Counter({
    name: "paperclip_approvals_decisions_total",
    help: "Monotonic approval decisions by company, kind (board_stage|governance), and outcome (approved|changes_requested|rejected).",
    labelNames: [...APPROVAL_DECISION_LABELS],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap) return;
      for (const row of snap.approvalDecisions ?? []) {
        this.inc(decisionLabels(row), row.cnt);
      }
    },
  });

  registry.registerMetric(
    new SnapshotHistogram(
      "paperclip_approvals_wait_duration_seconds",
      "Approval turnaround in seconds from entering the pending approval stage to decision, by company, kind, and outcome.",
      APPROVAL_DECISION_LABELS,
      async () => {
        const snap = await getSnapshot();
        return (snap?.approvalDecisions ?? [])
          .filter((row) => row.wait_count > 0)
          .map((row) => ({
            labels: decisionLabels(row),
            buckets: row.wait_buckets,
            sum: row.wait_sum_seconds,
            count: row.wait_count,
          }));
      },
      APPROVAL_WAIT_BUCKETS,
    ) as unknown as Parameters<Registry["registerMetric"]>[0],
  );

  new Gauge({
    name: "paperclip_delivery_e2e_duration_seconds_quantile",
    help: "Issue Created to Live Verified (and all-done) duration quantiles (p50 and p90) in seconds per company and 7-day window.",
    labelNames: ["company_id", "company", "window", "cohort", "quantile"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap?.deliveryE2e) return;
      for (const row of snap.deliveryE2e) {
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, cohort: "verified_chain", quantile: "0.5" },
          row.verified_chain_p50_seconds,
        );
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, cohort: "verified_chain", quantile: "0.9" },
          row.verified_chain_p90_seconds,
        );
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, cohort: "all_done", quantile: "0.5" },
          row.all_done_p50_seconds,
        );
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, cohort: "all_done", quantile: "0.9" },
          row.all_done_p90_seconds,
        );
      }
    },
  });

  new Gauge({
    name: "paperclip_delivery_e2e_sample_count",
    help: "Sample count backing E2E delivery duration quantiles per company, window, and cohort.",
    labelNames: ["company_id", "company", "window", "cohort"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap?.deliveryE2e) return;
      for (const row of snap.deliveryE2e) {
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, cohort: "verified_chain" },
          row.verified_chain_count,
        );
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, cohort: "all_done" },
          row.all_done_count,
        );
      }
    },
  });

  new Gauge({
    name: "paperclip_delivery_e2e_verify_count",
    help: "Completed Verifier issues grouped by upstream delivery linkage classification per company and window.",
    labelNames: ["company_id", "company", "window", "linkage"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap?.deliveryE2e) return;
      for (const row of snap.deliveryE2e) {
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, linkage: "linked" },
          row.verify_linked_count,
        );
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, linkage: "unlinked" },
          row.verify_unlinked_count,
        );
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, linkage: "excluded_non_delivery" },
          row.verify_excluded_non_delivery_count,
        );
      }
    },
  });

  new Gauge({
    name: "paperclip_delivery_flow_efficiency_ratio",
    help: "Deduplicated active run time divided by total issue wall time for completed issues per company and window (bounded [0, 1]).",
    labelNames: ["company_id", "company", "window"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap?.deliveryFlowEfficiency) return;
      for (const row of snap.deliveryFlowEfficiency) {
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window },
          row.flow_efficiency_ratio,
        );
      }
    },
  });

  new Gauge({
    name: "paperclip_delivery_flow_active_seconds_sum",
    help: "Sum of deduplicated active heartbeat run seconds clipped to issue lifetimes per company and window.",
    labelNames: ["company_id", "company", "window"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap?.deliveryFlowEfficiency) return;
      for (const row of snap.deliveryFlowEfficiency) {
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window },
          row.active_seconds_sum,
        );
      }
    },
  });

  new Gauge({
    name: "paperclip_delivery_flow_wall_seconds_sum",
    help: "Sum of completed issue wall-clock lifetime seconds per company and window.",
    labelNames: ["company_id", "company", "window"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap?.deliveryFlowEfficiency) return;
      for (const row of snap.deliveryFlowEfficiency) {
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window },
          row.wall_seconds_sum,
        );
      }
    },
  });

  new Gauge({
    name: "paperclip_delivery_flow_issues_count",
    help: "Completed issues in the Flow Efficiency population split by heartbeat run attribution coverage per company and window.",
    labelNames: ["company_id", "company", "window", "coverage"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap?.deliveryFlowEfficiency) return;
      for (const row of snap.deliveryFlowEfficiency) {
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, coverage: "with_runs" },
          row.issues_with_runs_count,
        );
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, coverage: "without_runs" },
          row.issues_without_runs_count,
        );
      }
    },
  });

  new Gauge({
    name: "paperclip_delivery_board_wait_seconds_quantile",
    help: "Completed Board-stage approval wait duration quantiles (p50 and p90) in seconds per company and window.",
    labelNames: ["company_id", "company", "window", "quantile"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap?.deliveryBoardWait) return;
      for (const row of snap.deliveryBoardWait) {
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, quantile: "0.5" },
          row.p50_seconds,
        );
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, quantile: "0.9" },
          row.p90_seconds,
        );
      }
    },
  });

  new Gauge({
    name: "paperclip_delivery_board_wait_decisions_count",
    help: "Completed Board-stage approval decisions grouped by wait-start entry attribution source per company and window.",
    labelNames: ["company_id", "company", "window", "entry_source"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap?.deliveryBoardWait) return;
      for (const row of snap.deliveryBoardWait) {
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, entry_source: "prev_decision" },
          row.prev_decision_count,
        );
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, entry_source: "activity_log" },
          row.activity_log_count,
        );
        this.set(
          { company_id: row.company_id, company: row.company, window: row.window, entry_source: "issue_or_run" },
          row.issue_or_run_count,
        );
      }
    },
  });
}
