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
 */
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { Gauge, type Registry } from "@prometheus-io/client";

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
}

export interface DeliveryLifecycleSnapshot {
  issuePhases: IssuePhaseRow[];
  issueThroughput: IssueThroughputRow[];
  issueAssignees: IssueAssigneeRow[];
  runStatuses: RunStatusRow[];
}

export interface DeliveryLifecycleMetricsOptions {
  refreshIntervalMs?: number;
  now?: () => number;
  loadSnapshot?: () => Promise<DeliveryLifecycleSnapshot>;
  onError?: (error: unknown) => void;
}

const DEFAULT_REFRESH_INTERVAL_MS = 30_000;
const ACTIVE_RUN_STATUSES = new Set(["running", "queued", "scheduled_retry"]);
const TERMINAL_ISSUE_STATUSES = new Set(["done", "cancelled"]);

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

export async function queryDeliveryLifecycleSnapshot(db: Db): Promise<DeliveryLifecycleSnapshot> {
  const [phaseRes, throughputRes, assigneeRes, runRes] = await Promise.all([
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
        count(*)::int AS cnt
      FROM heartbeat_runs r
      JOIN companies c ON c.id = r.company_id
      LEFT JOIN agents a ON a.id = r.agent_id
      GROUP BY 1, 2, 3, 4, 5
    `),
  ]);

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
  let inFlight: Promise<DeliveryLifecycleSnapshot | null> | null = null;

  const getSnapshot = async (): Promise<DeliveryLifecycleSnapshot | null> => {
    const ts = now();
    if (cached && ts - lastLoadedAt < refreshIntervalMs) return cached;
    if (!inFlight) {
      inFlight = load()
        .then((snap) => {
          cached = snap;
          lastLoadedAt = now();
          return snap;
        })
        .catch((err) => {
          options.onError?.(err);
          return cached;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };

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

  void issuesByPhase;
  void oldestOpenAge;
  void issuesCreatedTotal;
  void issuesCompletedTotal;
  void issuesOpenByAssignee;
  void assigneeOldestStale;
  void runsActive;
  void runsTotal;
}
