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
 * non-terminated agent.
 *
 * Backlog health: `paperclip_issues_blocked_by_attention` classifies open
 * `blocked` issues by blocker attention state (`zombie`, `covered`,
 * `dead_tree`, `self_blocked`), blocker tree liveness, and whether all blocking
 * relations point to closed issues; `paperclip_issues_open_age_seconds_quantile`
 * tracks per-company open backlog p50 and p90 age.
 */
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { Counter, Gauge, type Registry } from "@prometheus-io/client";
import { parseHeartbeatPolicy } from "./heartbeat/timer-policy.js";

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

export interface OpenIssueAgeQuantileRow {
  company_id: string;
  company: string;
  p50_age_seconds: number;
  p90_age_seconds: number;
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
  /** Per-company open issue age quantiles (p50/p90). Optional for older snapshot sources. */
  openIssueAgeQuantiles?: OpenIssueAgeQuantileRow[];
}

export interface DeliveryLifecycleMetricsOptions {
  refreshIntervalMs?: number;
  now?: () => number;
  loadSnapshot?: () => Promise<DeliveryLifecycleSnapshot>;
  onError?: (error: unknown) => void;
}

const DEFAULT_REFRESH_INTERVAL_MS = 30_000;
const ACTIVE_RUN_STATUSES = new Set(["running", "queued", "scheduled_retry"]);
const QUEUED_RUN_STATUSES = new Set(["queued", "scheduled_retry"]);
const ZERO_FILLED_RUN_STATUSES = ["queued", "running"] as const;
const TERMINAL_ISSUE_STATUSES = new Set(["done", "cancelled"]);
const BLOCKED_ATTENTION_STATES: ReadonlySet<string> = new Set(["zombie", "covered", "dead_tree", "self_blocked"]);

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
        AND al.details->>'status' = 'done'
        AND coalesce(al.details->'_previous'->>'status', '') <> 'done'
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

export async function queryDeliveryLifecycleSnapshot(
  db: Db,
  now: () => Date = () => new Date(),
): Promise<DeliveryLifecycleSnapshot> {
  const [phaseRes, throughputRes, assigneeRes, runRes, agentRes, blockedAttentionRes, openAgeQuantilesRes] =
    await Promise.all([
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
      db.execute(sql`
        SELECT
          c.id::text AS company_id,
          c.name AS company,
          coalesce(a.role, 'agent') AS role,
          coalesce(a.name, 'unknown') AS agent,
          r.status AS status,
          count(*)::int AS cnt,
          coalesce(max(greatest(extract(epoch FROM now() - ${RUN_QUEUED_SINCE_SQL}), 0))
            FILTER (WHERE r.status = 'queued'), 0)::float8 AS oldest_queued_age_seconds
        FROM heartbeat_runs r
        JOIN companies c ON c.id = r.company_id
        LEFT JOIN agents a ON a.id = r.agent_id
        GROUP BY 1, 2, 3, 4, 5
      `),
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

  const runsTotal = new Gauge({
    name: "paperclip_runs_total",
    help: "Cumulative count of agent heartbeat runs by company, role, agent, and status.",
    labelNames: ["company_id", "company", "role", "agent", "status"],
    registers: [registry],
    async collect() {
      const snap = await getSnapshot();
      this.reset();
      if (!snap) return;
      for (const row of snap.runStatuses) {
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

  void snapshotTimestamp;
  void agents;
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
