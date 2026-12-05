import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { Registry } from "@prometheus-io/client";
import {
  APPROVAL_DECISIONS_QUERY,
  APPROVAL_WAIT_BUCKETS,
  APPROVALS_PENDING_QUERY,
  ISSUE_THROUGHPUT_QUERY,
  queryDeliveryLifecycleSnapshot,
  registerDeliveryLifecycleMetrics,
  type DeliveryLifecycleSnapshot,
} from "./delivery-lifecycle-metrics.js";
import { startProcessMetricsServer } from "../process-metrics.js";
import { PluginMetricsBridge } from "./plugin-metrics-bridge.js";
import { assertValidPrometheusExposition } from "./plugin-metrics-bridge.test.js";

const SAMPLE_SNAPSHOT: DeliveryLifecycleSnapshot = {
  issuePhases: [
    {
      company_id: "c1",
      company: "Acme Corp",
      project: "web",
      status: "in_review",
      stage_type: "review",
      cnt: 12,
      oldest_age_seconds: 7200,
    },
    {
      company_id: "c1",
      company: "Acme Corp",
      project: "web",
      status: "done",
      stage_type: "none",
      cnt: 40,
      oldest_age_seconds: 0,
    },
  ],
  issueThroughput: [
    {
      company_id: "c1",
      company: "Acme Corp",
      created_events: 52,
      completed_events: 40,
    },
  ],
  issueAssignees: [
    {
      company_id: "c1",
      company: "Acme Corp",
      role: "general",
      assignee: "Code Reviewer",
      status: "in_review",
      cnt: 12,
      oldest_stale_seconds: 3600,
    },
  ],
  runStatuses: [
    {
      company_id: "c1",
      company: "Acme Corp",
      role: "general",
      agent: "Code Reviewer",
      status: "running",
      cnt: 2,
    },
    {
      company_id: "c1",
      company: "Acme Corp",
      role: "general",
      agent: "Code Reviewer",
      status: "succeeded",
      cnt: 55,
    },
  ],
  agents: [
    { company_id: "c1", company: "Acme Corp", role: "general", agent: "Code Reviewer", status: "running" },
    { company_id: "c1", company: "Acme Corp", role: "cto", agent: "CTO", status: "paused" },
  ],
  approvalsPending: [
    { company_id: "c1", company: "Acme Corp", kind: "board_stage", priority: "high", cnt: 3, oldest_waiting_seconds: 5400 },
    { company_id: "c1", company: "Acme Corp", kind: "governance", priority: "none", cnt: 1, oldest_waiting_seconds: 120 },
  ],
  approvalDecisions: [
    {
      company_id: "c1",
      company: "Acme Corp",
      kind: "board_stage",
      outcome: "approved",
      cnt: 10,
      wait_count: 9,
      wait_sum_seconds: 50_000,
      // Cumulative counts for le=300,900,3600,14400,43200,86400,259200.
      wait_buckets: [1, 2, 4, 6, 8, 9, 9],
    },
    {
      company_id: "c1",
      company: "Acme Corp",
      kind: "board_stage",
      outcome: "changes_requested",
      cnt: 4,
      wait_count: 4,
      wait_sum_seconds: 4_000,
      wait_buckets: [0, 2, 4, 4, 4, 4, 4],
    },
    {
      company_id: "c1",
      company: "Acme Corp",
      kind: "governance",
      outcome: "rejected",
      cnt: 2,
      wait_count: 0,
      wait_sum_seconds: 0,
      wait_buckets: [0, 0, 0, 0, 0, 0, 0],
    },
  ],
};

function sqlText(query: { queryChunks: unknown[] }): string {
  return query.queryChunks
    .map((chunk) => {
      if (typeof chunk === "object" && chunk !== null && "value" in chunk) {
        return (chunk as { value: string[] }).value.join("");
      }
      if (typeof chunk === "object" && chunk !== null && "queryChunks" in chunk) {
        return sqlText(chunk as { queryChunks: unknown[] });
      }
      return "";
    })
    .join("");
}

describe("delivery lifecycle metrics", () => {
  it("exports issue phases, monotonic throughput, assignee queues, and run totals with caching", async () => {
    let clock = 10_000;
    const loadSnapshot = vi.fn(async () => SAMPLE_SNAPSHOT);
    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, null, {
      refreshIntervalMs: 30_000,
      now: () => clock,
      loadSnapshot,
    });

    const first = await registry.metrics();
    assertValidPrometheusExposition(first);
    expect(loadSnapshot).toHaveBeenCalledTimes(1);
    expect(first).toContain('paperclip_issues_by_phase{company_id="c1",company="Acme Corp",project="web",status="in_review",stage_type="review"} 12');
    expect(first).toContain('paperclip_issues_oldest_open_age_seconds{company_id="c1",company="Acme Corp",project="web",status="in_review",stage_type="review"} 7200');
    expect(first).toContain('paperclip_issues_created_total{company_id="c1",company="Acme Corp"} 52');
    expect(first).toContain('paperclip_issues_completed_total{company_id="c1",company="Acme Corp"} 40');
    expect(first).toContain('paperclip_issues_open_by_assignee{company_id="c1",company="Acme Corp",role="general",assignee="Code Reviewer",status="in_review"} 12');
    expect(first).toContain('paperclip_runs_active{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="running"} 2');
    expect(first).not.toContain('paperclip_runs_active{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="succeeded"}');
    expect(first).toContain('paperclip_runs_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="succeeded"} 55');

    clock += 5_000;
    await registry.metrics();
    expect(loadSnapshot).toHaveBeenCalledTimes(1);

    clock += 30_000;
    await registry.metrics();
    expect(loadSnapshot).toHaveBeenCalledTimes(2);
  });

  it("exports every non-terminated agent with its status and zero-fills per-agent queued/running runs", async () => {
    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, null, { loadSnapshot: async () => SAMPLE_SNAPSHOT });

    const body = await registry.metrics();
    assertValidPrometheusExposition(body);
    expect(body).toContain('paperclip_agents{company_id="c1",company="Acme Corp",role="cto",agent="CTO",status="paused"} 1');
    expect(body).toContain('paperclip_agents{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="running"} 1');
    // Paused agent with no runs: explicit zeros instead of absent series.
    expect(body).toContain('paperclip_runs_active{company_id="c1",company="Acme Corp",role="cto",agent="CTO",status="queued"} 0');
    expect(body).toContain('paperclip_runs_active{company_id="c1",company="Acme Corp",role="cto",agent="CTO",status="running"} 0');
    // Real counts still override the zero fill.
    expect(body).toContain('paperclip_runs_active{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="running"} 2');
    expect(body).toContain('paperclip_runs_active{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="queued"} 0');
  });

  it("keeps the snapshot timestamp at the last success and counts refresh failures", async () => {
    let clock = 1_700_000_000_000;
    let fail = false;
    const onError = vi.fn();
    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, null, {
      refreshIntervalMs: 30_000,
      now: () => clock,
      loadSnapshot: async () => {
        if (fail) throw new Error("db down");
        return SAMPLE_SNAPSHOT;
      },
      onError,
    });

    const ok = await registry.metrics();
    expect(ok).toContain("paperclip_delivery_metrics_snapshot_timestamp_seconds 1700000000");
    expect(ok).toContain("paperclip_delivery_metrics_refresh_failures_total 0");

    fail = true;
    clock += 60_000;
    const failed = await registry.metrics();
    assertValidPrometheusExposition(failed);
    expect(onError).toHaveBeenCalled();
    expect(failed).toContain("paperclip_delivery_metrics_snapshot_timestamp_seconds 1700000000");
    expect(failed).toMatch(/^paperclip_delivery_metrics_refresh_failures_total 1$/m);
    // Stale snapshot is still served.
    expect(failed).toContain('paperclip_agents{company_id="c1",company="Acme Corp",role="cto",agent="CTO",status="paused"} 1');

    fail = false;
    clock += 60_000;
    const recovered = await registry.metrics();
    expect(recovered).toContain("paperclip_delivery_metrics_snapshot_timestamp_seconds 1700000120");
  });

  it("exports a zero snapshot timestamp before the first successful load", async () => {
    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, null, {
      loadSnapshot: async () => {
        throw new Error("db down");
      },
    });
    const body = await registry.metrics();
    assertValidPrometheusExposition(body);
    expect(body).toMatch(/^paperclip_delivery_metrics_snapshot_timestamp_seconds 0$/m);
    expect(body).not.toMatch(/^paperclip_agents\{/m);
    expect(body).toMatch(/^paperclip_delivery_metrics_refresh_failures_total 1$/m);
  });

  it("keeps monotonic throughput stable across reopen, hide, and project moves", async () => {
    let clock = 0;
    let current: DeliveryLifecycleSnapshot = SAMPLE_SNAPSHOT;
    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, null, {
      refreshIntervalMs: 1_000,
      now: () => clock,
      loadSnapshot: async () => current,
    });

    const before = await registry.metrics();
    expect(before).toContain('paperclip_issues_created_total{company_id="c1",company="Acme Corp"} 52');
    expect(before).toContain('paperclip_issues_completed_total{company_id="c1",company="Acme Corp"} 40');

    // Simulate: 1 done issue reopened, 1 done issue hidden, 2 issues moved to project "api".
    // Current phase gauges reflect the live state, while event-backed totals never decrease.
    clock += 2_000;
    current = {
      ...SAMPLE_SNAPSHOT,
      issuePhases: [
        { company_id: "c1", company: "Acme Corp", project: "web", status: "in_review", stage_type: "review", cnt: 11, oldest_age_seconds: 7200 },
        { company_id: "c1", company: "Acme Corp", project: "api", status: "in_progress", stage_type: "none", cnt: 2, oldest_age_seconds: 100 },
        { company_id: "c1", company: "Acme Corp", project: "web", status: "done", stage_type: "none", cnt: 38, oldest_age_seconds: 0 },
      ],
      issueThroughput: [
        { company_id: "c1", company: "Acme Corp", created_events: 52, completed_events: 40 },
      ],
    };

    const after = await registry.metrics();
    assertValidPrometheusExposition(after);
    expect(after).toContain('paperclip_issues_by_phase{company_id="c1",company="Acme Corp",project="web",status="done",stage_type="none"} 38');
    expect(after).toContain('paperclip_issues_by_phase{company_id="c1",company="Acme Corp",project="api",status="in_progress",stage_type="none"} 2');
    expect(after).toContain('paperclip_issues_created_total{company_id="c1",company="Acme Corp"} 52');
    expect(after).toContain('paperclip_issues_completed_total{company_id="c1",company="Acme Corp"} 40');
  });

  it("throughput SQL includes genuine issue.child_created events and excludes reused children", async () => {
    // Extract the actual Drizzle SQL string executed by queryDeliveryLifecycleSnapshot.
    const sqlText = ISSUE_THROUGHPUT_QUERY.queryChunks
      .map((chunk) => (typeof chunk === "object" && chunk !== null && "value" in chunk ? (chunk as { value: string[] }).value.join("") : ""))
      .join("");
    expect(sqlText).toContain("al.action = 'issue.created'");
    expect(sqlText).toContain("al.action = 'issue.child_created'");
    expect(sqlText).toContain("coalesce(al.details->>'createdByRequest', 'true') <> 'false'");
    expect(sqlText).toContain("al.action IN ('issue.created', 'issue.child_created', 'issue.updated')");

    // Verify queryDeliveryLifecycleSnapshot wires all seven SQL queries, including ISSUE_THROUGHPUT_QUERY and the two approval queries.
    const executed: unknown[] = [];
    const fakeDb = {
      execute: vi.fn(async (q: unknown) => {
        executed.push(q);
        if (q === ISSUE_THROUGHPUT_QUERY) {
          return [{ company_id: "c1", company: "Acme Corp", created_events: 2, completed_events: 1 }];
        }
        return [];
      }),
    };
    const snap = await queryDeliveryLifecycleSnapshot(fakeDb as never);
    expect(executed).toContain(ISSUE_THROUGHPUT_QUERY);
    expect(snap.issueThroughput).toEqual([
      { company_id: "c1", company: "Acme Corp", created_events: 2, completed_events: 1 },
    ]);
    expect(executed).toContain(APPROVALS_PENDING_QUERY);
    expect(executed).toContain(APPROVAL_DECISIONS_QUERY);
    expect(fakeDb.execute).toHaveBeenCalledTimes(7);
    expect(snap.agents).toEqual([]);
  });

  it("serves valid combined /metrics and blocks plugin collisions with server-owned families", async () => {
    const bridge = new PluginMetricsBridge();
    bridge.record("example.github", "paperclip_github_prs_open", 9, { repository: "acme/web", draft: "false" });
    // Attempted collision with built-in server metrics recorded before server starts:
    bridge.record("example.github", "paperclip_runs_active", 999, { company: "spoof" });
    bridge.record("example.github", "paperclip_plugin_metrics_dropped_total", 77);

    const server = await startProcessMetricsServer({
      config: { port: 0, host: "127.0.0.1" },
      sources: {
        sandboxTransfers: () => ({ concurrency: 2, active: 0, queued: 0 }),
        deliveryLifecycle: { loadSnapshot: async () => SAMPLE_SNAPSHOT },
        pluginMetrics: bridge,
      },
    });
    try {
      const { port } = server.address() as AddressInfo;
      const body = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
      assertValidPrometheusExposition(body);
      expect(body).toContain('paperclip_issues_by_phase{company_id="c1",company="Acme Corp",project="web",status="in_review",stage_type="review"} 12');
      expect(body).toContain('paperclip_github_prs_open{draft="false",plugin_id="example.github",repository="acme/web"} 9');
      expect(body).not.toContain('company="spoof"');
      expect(body).toContain('paperclip_plugin_metrics_dropped_total{plugin_id="example.github"} 2');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("exports bounded approval queue gauges, monotonic decisions, and a wait histogram", async () => {
    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, null, { loadSnapshot: async () => SAMPLE_SNAPSHOT });

    const body = await registry.metrics();
    assertValidPrometheusExposition(body);
    expect(body).toContain("# TYPE paperclip_approvals_pending gauge");
    expect(body).toContain("# TYPE paperclip_approvals_oldest_waiting_seconds gauge");
    expect(body).toContain("# TYPE paperclip_approvals_decisions_total counter");
    expect(body).toContain("# TYPE paperclip_approvals_wait_duration_seconds histogram");

    expect(body).toContain('paperclip_approvals_pending{company_id="c1",company="Acme Corp",kind="board_stage",priority="high"} 3');
    expect(body).toContain('paperclip_approvals_pending{company_id="c1",company="Acme Corp",kind="governance",priority="none"} 1');
    expect(body).toContain('paperclip_approvals_oldest_waiting_seconds{company_id="c1",company="Acme Corp",kind="board_stage",priority="high"} 5400');
    expect(body).toContain('paperclip_approvals_decisions_total{company_id="c1",company="Acme Corp",kind="board_stage",outcome="approved"} 10');
    expect(body).toContain('paperclip_approvals_decisions_total{company_id="c1",company="Acme Corp",kind="board_stage",outcome="changes_requested"} 4');
    expect(body).toContain('paperclip_approvals_decisions_total{company_id="c1",company="Acme Corp",kind="governance",outcome="rejected"} 2');

    const approvedLabels = 'company_id="c1",company="Acme Corp",kind="board_stage",outcome="approved"';
    expect(body).toContain(`paperclip_approvals_wait_duration_seconds_bucket{${approvedLabels},le="300"} 1`);
    expect(body).toContain(`paperclip_approvals_wait_duration_seconds_bucket{${approvedLabels},le="3600"} 4`);
    expect(body).toContain(`paperclip_approvals_wait_duration_seconds_bucket{${approvedLabels},le="259200"} 9`);
    expect(body).toContain(`paperclip_approvals_wait_duration_seconds_bucket{${approvedLabels},le="+Inf"} 9`);
    expect(body).toContain(`paperclip_approvals_wait_duration_seconds_sum{${approvedLabels}} 50000`);
    expect(body).toContain(`paperclip_approvals_wait_duration_seconds_count{${approvedLabels}} 9`);
    // Decisions without a known stage-entry time are counted but never observed.
    expect(body).not.toContain('paperclip_approvals_wait_duration_seconds_count{company_id="c1",company="Acme Corp",kind="governance",outcome="rejected"}');

    // Bounded labels only: no issue, approval, PR, or user identifiers.
    for (const line of body.split("\n").filter((l) => l.startsWith("paperclip_approvals_"))) {
      const keys = [...line.matchAll(/([a-z_]+)="/g)].map((m) => m[1]);
      for (const key of keys) {
        expect(["company_id", "company", "kind", "priority", "outcome", "le"]).toContain(key);
      }
    }
  });

  it("drops stale approval gauge series when the queue drains", async () => {
    let clock = 0;
    let current: DeliveryLifecycleSnapshot = SAMPLE_SNAPSHOT;
    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, null, {
      refreshIntervalMs: 1_000,
      now: () => clock,
      loadSnapshot: async () => current,
    });
    expect(await registry.metrics()).toContain('kind="board_stage",priority="high"} 3');

    clock += 2_000;
    current = { ...SAMPLE_SNAPSHOT, approvalsPending: [] };
    const after = await registry.metrics();
    assertValidPrometheusExposition(after);
    expect(after).not.toContain("paperclip_approvals_pending{");
    expect(after).not.toContain("paperclip_approvals_oldest_waiting_seconds{");
    expect(after).toContain('paperclip_approvals_decisions_total{company_id="c1",company="Acme Corp",kind="board_stage",outcome="approved"} 10');
  });

  it("normalizes approval rows to bounded label values and aligned histogram buckets", async () => {
    const fakeDb = {
      execute: vi.fn(async (q: unknown) => {
        if (q === APPROVALS_PENDING_QUERY) {
          return [
            { company_id: "c1", company: "Acme Corp", kind: "board_stage", priority: "urgent", cnt: "2", oldest_waiting_seconds: "61.5" },
          ];
        }
        if (q === APPROVAL_DECISIONS_QUERY) {
          return {
            rows: [
              {
                company_id: "c1",
                company: "Acme Corp",
                kind: "governance",
                outcome: "changes_requested",
                cnt: "3",
                wait_count: "2",
                wait_sum_seconds: "1200",
                le_300: "1",
                le_900: "1",
                le_3600: "2",
                le_14400: "2",
                le_43200: "2",
                le_86400: "2",
                le_259200: "2",
              },
              // Unknown outcomes are dropped, never coerced into a real outcome series.
              { company_id: "c1", company: "Acme Corp", kind: "board_stage", outcome: "bogus", cnt: "5" },
            ],
          };
        }
        return [];
      }),
    };
    const snap = await queryDeliveryLifecycleSnapshot(fakeDb as never);
    expect(fakeDb.execute).toHaveBeenCalledWith(APPROVALS_PENDING_QUERY);
    expect(fakeDb.execute).toHaveBeenCalledWith(APPROVAL_DECISIONS_QUERY);
    expect(snap.approvalsPending).toEqual([
      { company_id: "c1", company: "Acme Corp", kind: "board_stage", priority: "none", cnt: 2, oldest_waiting_seconds: 61.5 },
    ]);
    expect(snap.approvalDecisions).toEqual([
      {
        company_id: "c1",
        company: "Acme Corp",
        kind: "governance",
        outcome: "changes_requested",
        cnt: 3,
        wait_count: 2,
        wait_sum_seconds: 1200,
        wait_buckets: [1, 1, 2, 2, 2, 2, 2],
      },
    ]);
    expect(APPROVAL_WAIT_BUCKETS).toEqual([300, 900, 3600, 14400, 43200, 86400, 259200]);
  });

  it("approval SQL measures waits from stage entry and uses append-only decision sources", () => {
    const pending = sqlText(APPROVALS_PENDING_QUERY as never);
    expect(pending).toContain("issues.status = 'in_review'");
    expect(pending).toContain("issues.execution_state->'currentParticipant'->>'type' = 'user'");
    expect(pending).toContain("'approval.resubmitted'");
    expect(pending).toContain("a.status = 'pending'");
    expect(pending).toContain("a.type <> 'issue_execution_stage'");
    expect(pending).toContain("entry.details->'executionState'->>'currentStageId'");
    expect(pending).not.toMatch(/issues\.created_at/);

    const decisions = sqlText(APPROVAL_DECISIONS_QUERY as never);
    expect(decisions).toContain("FROM issue_execution_decisions d");
    expect(decisions).toContain("d.actor_user_id IS NOT NULL");
    expect(decisions).toContain("al.action IN ('approval.approved', 'approval.rejected', 'approval.revision_requested')");
    expect(decisions).toContain("AS le_259200");
    expect(decisions).not.toMatch(/issues\.created_at/);
  });
});
