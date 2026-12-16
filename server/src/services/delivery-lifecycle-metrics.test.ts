import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Registry } from "@prometheus-io/client";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueExecutionDecisions,
  issueRelations,
  issues,
  projects,
} from "@paperclipai/db";
import {
  BLOCKED_ROOTS_WITHOUT_WAKE_TARGET_QUERY,
  DELIVERY_BOARD_WAIT_QUERY,
  DELIVERY_E2E_QUERY,
  DELIVERY_FLOW_EFFICIENCY_QUERY,
  ISSUE_BLOCKED_ATTENTION_QUERY,
  ISSUE_OPEN_AGE_QUANTILES_QUERY,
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
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres delivery lifecycle metrics tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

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
    {
      company_id: "c1",
      company: "Acme Corp",
      role: "general",
      agent: "Code Reviewer",
      status: "queued",
      cnt: 3,
      oldest_queued_age_seconds: 5400,
    },
    {
      company_id: "c1",
      company: "Acme Corp",
      role: "general",
      agent: "Code Reviewer",
      status: "scheduled_retry",
      cnt: 4,
    },
  ],
  agents: [
    { company_id: "c1", company: "Acme Corp", role: "general", agent: "Code Reviewer", status: "running", max_concurrent_runs: 2 },
    { company_id: "c1", company: "Acme Corp", role: "cto", agent: "CTO", status: "paused", max_concurrent_runs: 1 },
  ],
  blockedAttention: [
    { company_id: "c1", company: "Acme Corp", state: "zombie", tree_live: "false", has_closed_blocker: "true", cnt: 2 },
    { company_id: "c1", company: "Acme Corp", state: "covered", tree_live: "true", has_closed_blocker: "false", cnt: 3 },
    { company_id: "c1", company: "Acme Corp", state: "dead_tree", tree_live: "false", has_closed_blocker: "false", cnt: 1 },
    { company_id: "c1", company: "Acme Corp", state: "self_blocked", tree_live: "false", has_closed_blocker: "false", cnt: 4 },
  ],
  openIssueAgeQuantiles: [
    { company_id: "c1", company: "Acme Corp", p50_age_seconds: 1800, p90_age_seconds: 14400 },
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
  deliveryE2e: [
    {
      company_id: "c1",
      company: "Acme Corp",
      window: "current_7d",
      verified_chain_p50_seconds: 10_800,
      verified_chain_p90_seconds: 28_800,
      verified_chain_count: 5,
      all_done_p50_seconds: 3_600,
      all_done_p90_seconds: 18_000,
      all_done_count: 20,
      verify_linked_count: 5,
      verify_unlinked_count: 1,
      verify_excluded_non_delivery_count: 2,
    },
    {
      company_id: "c1",
      company: "Acme Corp",
      window: "prior_7d",
      verified_chain_p50_seconds: 0,
      verified_chain_p90_seconds: 0,
      verified_chain_count: 0,
      all_done_p50_seconds: 0,
      all_done_p90_seconds: 0,
      all_done_count: 0,
      verify_linked_count: 0,
      verify_unlinked_count: 0,
      verify_excluded_non_delivery_count: 0,
    },
  ],
  deliveryFlowEfficiency: [
    {
      company_id: "c1",
      company: "Acme Corp",
      window: "current_7d",
      flow_efficiency_ratio: 0.4,
      active_seconds_sum: 4_000,
      wall_seconds_sum: 10_000,
      issues_with_runs_count: 8,
      issues_without_runs_count: 2,
    },
    {
      company_id: "c1",
      company: "Acme Corp",
      window: "prior_7d",
      flow_efficiency_ratio: 0,
      active_seconds_sum: 0,
      wall_seconds_sum: 0,
      issues_with_runs_count: 0,
      issues_without_runs_count: 0,
    },
  ],
  deliveryBoardWait: [
    {
      company_id: "c1",
      company: "Acme Corp",
      window: "current_7d",
      p50_seconds: 900,
      p90_seconds: 5_400,
      prev_decision_count: 4,
      activity_log_count: 2,
      issue_or_run_count: 1,
    },
    {
      company_id: "c1",
      company: "Acme Corp",
      window: "prior_7d",
      p50_seconds: 0,
      p90_seconds: 0,
      prev_decision_count: 0,
      activity_log_count: 0,
      issue_or_run_count: 0,
    },
  ],
};

function sqlText(query: { queryChunks: unknown[] }): string {
  return query.queryChunks
    .map((chunk) => {
      if (typeof chunk === "object" && chunk !== null && "value" in chunk && Array.isArray(chunk.value)) {
        return chunk.value.join("");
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
    expect(body).toContain('paperclip_runs_active{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="queued"} 3');
  });

  it("exports per-agent oldest queued age (zero-filled) and the effective concurrency cap", async () => {
    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, null, { loadSnapshot: async () => SAMPLE_SNAPSHOT });

    const body = await registry.metrics();
    assertValidPrometheusExposition(body);
    expect(body).toContain('paperclip_runs_oldest_queued_age_seconds{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer"} 5400');
    // Agent with nothing queued: explicit 0, never a missing series.
    expect(body).toContain('paperclip_runs_oldest_queued_age_seconds{company_id="c1",company="Acme Corp",role="cto",agent="CTO"} 0');
    expect(body).toContain('paperclip_agent_max_concurrent_runs{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer"} 2');
    expect(body).toContain('paperclip_agent_max_concurrent_runs{company_id="c1",company="Acme Corp",role="cto",agent="CTO"} 1');
    // Queued + scheduled_retry summed per agent; idle/paused agents zero-filled.
    expect(body).toContain('paperclip_agent_runs_queued{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer"} 7');
    expect(body).toContain('paperclip_agent_runs_queued{company_id="c1",company="Acme Corp",role="cto",agent="CTO"} 0');
  });

  it("exports blocked attention breakdown and open backlog age quantiles", async () => {
    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, null, { loadSnapshot: async () => SAMPLE_SNAPSHOT });

    const body = await registry.metrics();
    assertValidPrometheusExposition(body);
    expect(body).toContain('paperclip_issues_blocked_by_attention{company_id="c1",company="Acme Corp",state="zombie",tree_live="false",has_closed_blocker="true"} 2');
    expect(body).toContain('paperclip_issues_blocked_by_attention{company_id="c1",company="Acme Corp",state="covered",tree_live="true",has_closed_blocker="false"} 3');
    expect(body).toContain('paperclip_issues_blocked_by_attention{company_id="c1",company="Acme Corp",state="dead_tree",tree_live="false",has_closed_blocker="false"} 1');
    expect(body).toContain('paperclip_issues_blocked_by_attention{company_id="c1",company="Acme Corp",state="self_blocked",tree_live="false",has_closed_blocker="false"} 4');
    expect(body).toContain('paperclip_issues_open_age_seconds_quantile{company_id="c1",company="Acme Corp",quantile="0.5"} 1800');
    expect(body).toContain('paperclip_issues_open_age_seconds_quantile{company_id="c1",company="Acme Corp",quantile="0.9"} 14400');
  });

  it("derives each agent's cap from parseHeartbeatPolicy, including concurrency windows and provider overrides", async () => {
    const fakeDb = {
      execute: vi.fn(async (q: { queryChunks: unknown[] }) => {
        if (!sqlText(q).includes("runtime_config")) return [];
        return [
          {
            company_id: "c1", company: "Acme Corp", role: "engineer", agent: "Engineer", status: "idle",
            adapter_type: "claude_local", adapter_config: {},
            runtime_config: {
              heartbeat: {
                maxConcurrentRuns: 4,
                concurrencySchedule: { timezone: "UTC", windows: [{ start: "18:00", end: "08:00", maxConcurrentRuns: 2 }] },
              },
            },
          },
          {
            company_id: "c1", company: "Acme Corp", role: "general", agent: "Reviewer", status: "idle",
            adapter_type: "paperclip_runner", adapter_config: { provider: "muse" },
            runtime_config: { heartbeat: { maxConcurrentRuns: 5 } },
          },
          {
            company_id: "c1", company: "Acme Corp", role: "cto", agent: "CTO", status: "idle",
            adapter_type: "codex_local", adapter_config: {}, runtime_config: { heartbeat: { maxConcurrentRuns: 3 } },
          },
        ];
      }),
    };
    const inWindow = await queryDeliveryLifecycleSnapshot(fakeDb as never, () => new Date("2026-12-04T21:18:00Z"));
    expect(inWindow.agents?.map((a) => [a.agent, a.max_concurrent_runs])).toEqual([
      ["Engineer", 2],
      ["Reviewer", 1],
      ["CTO", 3],
    ]);
    const outsideWindow = await queryDeliveryLifecycleSnapshot(fakeDb as never, () => new Date("2026-12-04T12:00:00Z"));
    expect(outsideWindow.agents?.find((a) => a.agent === "Engineer")?.max_concurrent_runs).toBe(4);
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

  it("never decreases terminal paperclip_runs_total series while letting active statuses fall", async () => {
    let clock = 0;
    let current: DeliveryLifecycleSnapshot = {
      ...SAMPLE_SNAPSHOT,
      runStatuses: [
        { company_id: "c1", company: "Acme Corp", role: "general", agent: "Code Reviewer", status: "running", cnt: 2 },
        { company_id: "c1", company: "Acme Corp", role: "general", agent: "Code Reviewer", status: "failed", cnt: 272 },
        { company_id: "c1", company: "Acme Corp", role: "general", agent: "Code Reviewer", status: "interrupted", cnt: 1 },
      ],
    };
    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, null, {
      refreshIntervalMs: 1_000,
      now: () => clock,
      loadSnapshot: async () => current,
    });

    const first = await registry.metrics();
    expect(first).toContain('paperclip_runs_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="running"} 2');
    expect(first).toContain('paperclip_runs_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="failed"} 272');
    expect(first).toContain('paperclip_runs_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="interrupted"} 1');

    // Simulate a terminal run being reopened (e.g. workspace export retry): failed dips 272 -> 271,
    // interrupted disappears (1 -> 0), while running rises 2 -> 3.
    clock += 2_000;
    current = {
      ...SAMPLE_SNAPSHOT,
      runStatuses: [
        { company_id: "c1", company: "Acme Corp", role: "general", agent: "Code Reviewer", status: "running", cnt: 3 },
        { company_id: "c1", company: "Acme Corp", role: "general", agent: "Code Reviewer", status: "failed", cnt: 271 },
      ],
    };
    const second = await registry.metrics();
    assertValidPrometheusExposition(second);
    expect(second).toContain('paperclip_runs_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="running"} 3');
    expect(second).toContain('paperclip_runs_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="failed"} 272');
    expect(second).toContain('paperclip_runs_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="interrupted"} 1');

    // Active statuses can decrease back down, and a new terminal failure still advances past the high-water mark.
    clock += 2_000;
    current = {
      ...SAMPLE_SNAPSHOT,
      runStatuses: [
        { company_id: "c1", company: "Acme Corp", role: "general", agent: "Code Reviewer", status: "running", cnt: 1 },
        { company_id: "c1", company: "Acme Corp", role: "general", agent: "Code Reviewer", status: "failed", cnt: 273 },
      ],
    };
    const third = await registry.metrics();
    assertValidPrometheusExposition(third);
    expect(third).toContain('paperclip_runs_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="running"} 1');
    expect(third).toContain('paperclip_runs_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="failed"} 273');
    expect(third).toContain('paperclip_runs_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="interrupted"} 1');
  });

  it("loads throughput and lifecycle queries into the delivery snapshot", async () => {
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
    expect(executed).toContain(ISSUE_BLOCKED_ATTENTION_QUERY);
    expect(executed).toContain(ISSUE_OPEN_AGE_QUANTILES_QUERY);
    expect(snap.issueThroughput).toEqual([
      { company_id: "c1", company: "Acme Corp", created_events: 2, completed_events: 1 },
    ]);
    expect(executed).toContain(APPROVALS_PENDING_QUERY);
    expect(executed).toContain(APPROVAL_DECISIONS_QUERY);
    expect(executed).toContain(BLOCKED_ROOTS_WITHOUT_WAKE_TARGET_QUERY);
    expect(executed).toContain(DELIVERY_E2E_QUERY);
    expect(executed).toContain(DELIVERY_FLOW_EFFICIENCY_QUERY);
    expect(executed).toContain(DELIVERY_BOARD_WAIT_QUERY);
    expect(fakeDb.execute).toHaveBeenCalledTimes(13);
    expect(snap.agents).toEqual([]);
    expect(snap.blockedAttention).toEqual([]);
    expect(snap.blockedRootsWithoutWakeTarget).toEqual([]);
    expect(snap.openIssueAgeQuantiles).toEqual([]);
    expect(snap.deliveryE2e).toEqual([]);
    expect(snap.deliveryFlowEfficiency).toEqual([]);
    expect(snap.deliveryBoardWait).toEqual([]);
  });

  it("exports cross-company E2E verified, deduplicated flow efficiency, and Board wait metrics for both windows", async () => {
    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, null, { loadSnapshot: async () => SAMPLE_SNAPSHOT });

    const body = await registry.metrics();
    assertValidPrometheusExposition(body);

    // E2E verified + all_done quantiles, sample counts, and verify linkage coverage
    expect(body).toContain('paperclip_delivery_e2e_duration_seconds_quantile{company_id="c1",company="Acme Corp",window="current_7d",cohort="verified_chain",quantile="0.5"} 10800');
    expect(body).toContain('paperclip_delivery_e2e_duration_seconds_quantile{company_id="c1",company="Acme Corp",window="current_7d",cohort="verified_chain",quantile="0.9"} 28800');
    expect(body).toContain('paperclip_delivery_e2e_duration_seconds_quantile{company_id="c1",company="Acme Corp",window="current_7d",cohort="all_done",quantile="0.5"} 3600');
    expect(body).toContain('paperclip_delivery_e2e_duration_seconds_quantile{company_id="c1",company="Acme Corp",window="current_7d",cohort="all_done",quantile="0.9"} 18000');
    expect(body).toContain('paperclip_delivery_e2e_sample_count{company_id="c1",company="Acme Corp",window="current_7d",cohort="verified_chain"} 5');
    expect(body).toContain('paperclip_delivery_e2e_sample_count{company_id="c1",company="Acme Corp",window="current_7d",cohort="all_done"} 20');
    expect(body).toContain('paperclip_delivery_e2e_verify_count{company_id="c1",company="Acme Corp",window="current_7d",linkage="linked"} 5');
    expect(body).toContain('paperclip_delivery_e2e_verify_count{company_id="c1",company="Acme Corp",window="current_7d",linkage="unlinked"} 1');
    expect(body).toContain('paperclip_delivery_e2e_verify_count{company_id="c1",company="Acme Corp",window="current_7d",linkage="excluded_non_delivery"} 2');
    // Zero-filled prior_7d series
    expect(body).toContain('paperclip_delivery_e2e_sample_count{company_id="c1",company="Acme Corp",window="prior_7d",cohort="verified_chain"} 0');
    expect(body).toContain('paperclip_delivery_e2e_verify_count{company_id="c1",company="Acme Corp",window="prior_7d",linkage="linked"} 0');

    // Deduplicated Flow Efficiency
    expect(body).toContain('paperclip_delivery_flow_efficiency_ratio{company_id="c1",company="Acme Corp",window="current_7d"} 0.4');
    expect(body).toContain('paperclip_delivery_flow_active_seconds_sum{company_id="c1",company="Acme Corp",window="current_7d"} 4000');
    expect(body).toContain('paperclip_delivery_flow_wall_seconds_sum{company_id="c1",company="Acme Corp",window="current_7d"} 10000');
    expect(body).toContain('paperclip_delivery_flow_issues_count{company_id="c1",company="Acme Corp",window="current_7d",coverage="with_runs"} 8');
    expect(body).toContain('paperclip_delivery_flow_issues_count{company_id="c1",company="Acme Corp",window="current_7d",coverage="without_runs"} 2');
    expect(body).toContain('paperclip_delivery_flow_efficiency_ratio{company_id="c1",company="Acme Corp",window="prior_7d"} 0');

    // Completed Board-stage wait
    expect(body).toContain('paperclip_delivery_board_wait_seconds_quantile{company_id="c1",company="Acme Corp",window="current_7d",quantile="0.5"} 900');
    expect(body).toContain('paperclip_delivery_board_wait_seconds_quantile{company_id="c1",company="Acme Corp",window="current_7d",quantile="0.9"} 5400');
    expect(body).toContain('paperclip_delivery_board_wait_decisions_count{company_id="c1",company="Acme Corp",window="current_7d",entry_source="prev_decision"} 4');
    expect(body).toContain('paperclip_delivery_board_wait_decisions_count{company_id="c1",company="Acme Corp",window="current_7d",entry_source="activity_log"} 2');
    expect(body).toContain('paperclip_delivery_board_wait_decisions_count{company_id="c1",company="Acme Corp",window="current_7d",entry_source="issue_or_run"} 1');
    expect(body).toContain('paperclip_delivery_board_wait_seconds_quantile{company_id="c1",company="Acme Corp",window="prior_7d",quantile="0.5"} 0');
    expect(body).toContain('paperclip_delivery_board_wait_decisions_count{company_id="c1",company="Acme Corp",window="prior_7d",entry_source="prev_decision"} 0');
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
    const pending = sqlText(APPROVALS_PENDING_QUERY);
    expect(pending).toContain("issues.status = 'in_review'");
    expect(pending).toContain("issues.execution_state->'currentParticipant'->>'type' = 'user'");
    expect(pending).toContain("'approval.resubmitted'");
    expect(pending).toContain("a.status = 'pending'");
    expect(pending).toContain("a.type <> 'issue_execution_stage'");
    expect(pending).toContain("entry.details->'executionState'->>'currentStageId'");
    expect(pending).not.toMatch(/issues\.created_at/);

    const decisions = sqlText(APPROVAL_DECISIONS_QUERY);
    expect(decisions).toContain("FROM issue_execution_decisions d");
    expect(decisions).toContain("d.actor_user_id IS NOT NULL");
    expect(decisions).toContain("al.action IN ('approval.approved', 'approval.rejected', 'approval.revision_requested')");
    expect(decisions).toContain("AS le_259200");
    expect(decisions).not.toMatch(/issues\.created_at/);
  });
});

describeEmbeddedPostgres("delivery lifecycle metrics SQL", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-delivery-lifecycle-metrics-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueExecutionDecisions);
    await db.delete(activityLog);
    await db.delete(issueRelations);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("counts completion events across writers while live phases follow reopen, hide and project moves", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const targetId = randomUUID();
    const rest = randomUUID();
    const native = randomUUID();
    const plugin = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Acme", issuePrefix: "ACM" });
    await db.insert(projects).values([
      { id: projectId, companyId, name: "Web" },
      { id: targetId, companyId, name: "Mobile" },
    ]);
    await db.insert(issues).values([rest, native, plugin].map((id) => ({
      id, companyId, projectId, title: id, status: "done",
    })));

    const event = { companyId, actorId: "test", entityType: "issue" };
    const update = (entityId: string, details: Record<string, unknown>) => ({
      ...event, entityId, action: "issue.updated", details,
    });
    await db.insert(activityLog).values([
      { ...event, entityId: rest, action: "issue.created" },
      { ...event, entityId: native, action: "issue.child_created", details: { createdByRequest: true } },
      { ...event, entityId: plugin, action: "issue.child_created", details: {} },
      { ...event, entityId: native, action: "issue.child_created", details: { createdByRequest: false } },
      update(rest, { status: "done", _previous: { status: "in_progress" } }),
      update(native, { source: "native_status_decision", fromStatus: "in_progress", toStatus: "done" }),
      update(plugin, { patch: { status: "done" }, _previous: { status: "in_progress" } }),
    ]);
    expect(await db.execute(ISSUE_THROUGHPUT_QUERY)).toMatchObject([
      { company_id: companyId, created_events: 3, completed_events: 3 },
    ]);

    const server = await startProcessMetricsServer({
      config: { port: 0, host: "127.0.0.1" },
      sources: { db, deliveryLifecycle: { refreshIntervalMs: 0 }, pluginMetrics: new PluginMetricsBridge() },
    });
    try {
      const { port } = server.address() as AddressInfo;
      const labels = `company_id="${companyId}",company="Acme"`;
      const phase = (project: string, status: string, count: number) =>
        `paperclip_issues_by_phase{${labels},project="${project}",status="${status}",stage_type="none"} ${count}`;
      const checkScrape = async (completed: number, phases: string[]) => {
        const response = await fetch(`http://127.0.0.1:${port}/metrics`);
        expect(response.status).toBe(200);
        const body = await response.text();
        assertValidPrometheusExposition(body);
        const lines = body.split("\n");
        expect(lines).toContain(`paperclip_issues_created_total{${labels}} 3`);
        expect(lines).toContain(`paperclip_issues_completed_total{${labels}} ${completed}`);
        expect(lines.filter((line) => line.startsWith("paperclip_issues_by_phase{")).sort()).toEqual(phases.sort());
      };
      await checkScrape(3, [phase("Web", "done", 3)]);

      await db.insert(activityLog).values([
        update(rest, { status: "done", _previous: { status: "done" } }),
        update(rest, { status: "done", previousStatus: "done" }),
        update(native, { fromStatus: "done", toStatus: "done" }),
        update(plugin, { patch: { status: "done" }, _previous: { status: "done" } }),
        update(rest, { status: "in_progress", _previous: { status: "done" } }),
      ]);
      await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, rest));
      await db.update(issues).set({ hiddenAt: new Date() }).where(eq(issues.id, native));
      await db.update(issues).set({ projectId: targetId }).where(eq(issues.id, plugin));
      await checkScrape(3, [phase("Web", "in_progress", 1), phase("Mobile", "done", 1)]);

        await db.update(issues).set({ status: "done" }).where(eq(issues.id, rest));
      await db.insert(activityLog).values(update(rest, {
        status: "done", previousStatus: "in_progress", toStatus: "done", fromStatus: "in_progress",
      }));
      await checkScrape(4, [phase("Web", "done", 1), phase("Mobile", "done", 1)]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("ages queued runs from when they became runnable, counting a promoted retry from scheduled_retry_at", async () => {
    const companyId = randomUUID();
    const engineerId = randomUUID();
    const retryAgentId = randomUUID();
    const idleAgentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Acme", issuePrefix: `D${companyId.slice(0, 6)}` });
    await db.insert(agents).values([
      { id: engineerId, companyId, name: "Engineer", role: "engineer", status: "idle", adapterType: "claude_local" },
      { id: retryAgentId, companyId, name: "Retrier", role: "general", status: "idle", adapterType: "claude_local" },
      { id: idleAgentId, companyId, name: "Idle", role: "cto", status: "idle", adapterType: "claude_local" },
    ]);
    const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);
    await db.insert(heartbeatRuns).values([
      { companyId, agentId: engineerId, status: "queued", createdAt: ago(7200) },
      { companyId, agentId: engineerId, status: "queued", createdAt: ago(60) },
      // Older running/succeeded runs never count toward the queued age.
      { companyId, agentId: engineerId, status: "running", createdAt: ago(90_000) },
      { companyId, agentId: engineerId, status: "succeeded", createdAt: ago(90_000) },
      // Retry created a day ago, became queued when its scheduled_retry_at came due 10 minutes ago.
      { companyId, agentId: retryAgentId, status: "queued", createdAt: ago(86_400), scheduledRetryAt: ago(600) },
      // Still waiting for its retry time: not queued, so not part of the queue age.
      { companyId, agentId: retryAgentId, status: "scheduled_retry", createdAt: ago(172_800), scheduledRetryAt: ago(-600) },
    ]);

    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, db);
    const body = await registry.metrics();
    assertValidPrometheusExposition(body);

    const age = (agent: string, role: string) => {
      const match = body.match(new RegExp(
        `^paperclip_runs_oldest_queued_age_seconds\\{company_id="${companyId}",company="Acme",role="${role}",agent="${agent}"\\} (\\S+)$`, "m"));
      expect(match, `${agent} series`).not.toBeNull();
      return Number(match![1]);
    };
    expect(age("Engineer", "engineer")).toBeGreaterThanOrEqual(7200);
    expect(age("Engineer", "engineer")).toBeLessThan(7260);
    expect(age("Retrier", "general")).toBeGreaterThanOrEqual(600);
    expect(age("Retrier", "general")).toBeLessThan(660);
    expect(age("Idle", "cto")).toBe(0);
    expect(body).toContain(
      `paperclip_agent_max_concurrent_runs{company_id="${companyId}",company="Acme",role="cto",agent="Idle"} 20`,
    );
    expect(body).toContain(
      `paperclip_agent_runs_queued{company_id="${companyId}",company="Acme",role="engineer",agent="Engineer"} 2`,
    );
    expect(body).toContain(
      `paperclip_agent_runs_queued{company_id="${companyId}",company="Acme",role="general",agent="Retrier"} 2`,
    );
    expect(body).toContain(
      `paperclip_agent_runs_queued{company_id="${companyId}",company="Acme",role="cto",agent="Idle"} 0`,
    );
  });

  it("classifies blocked issues by attention state and computes open backlog age quantiles", async () => {
    const companyId = randomUUID();
    const emptyCompanyId = randomUUID();
    const engineerId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "Acme", issuePrefix: `B${companyId.slice(0, 6)}` },
      { id: emptyCompanyId, name: "QuietCo", issuePrefix: `Q${emptyCompanyId.slice(0, 6)}` },
    ]);
    await db.insert(agents).values([
      { id: engineerId, companyId, name: "Engineer", role: "engineer", status: "idle", adapterType: "claude_local" },
    ]);

    const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);
    const doneBlockerId = randomUUID();
    const cancelledBlockerId = randomUUID();
    const inProgressBlockerId = randomUUID();
    const queuedBlockerId = randomUUID();
    const idleTodoBlockerId = randomUUID();

    const zombieIssueId = randomUUID();
    const coveredByStatusIssueId = randomUUID();
    const coveredByRunIssueId = randomUUID();
    const deadTreeIssueId = randomUUID();
    const selfBlockedIdleIssueId = randomUUID();
    const selfBlockedLiveIssueId = randomUUID();
    const hiddenBlockedIssueId = randomUUID();

    await db.insert(issues).values([
      // Blockers (various states and ages)
      { id: doneBlockerId, companyId, title: "Done blocker", status: "done", createdAt: ago(500_000) },
      { id: cancelledBlockerId, companyId, title: "Cancelled blocker", status: "cancelled", createdAt: ago(400_000) },
      { id: inProgressBlockerId, companyId, title: "Active blocker", status: "in_progress", createdAt: ago(100) },
      { id: queuedBlockerId, companyId, title: "Queued blocker", status: "todo", createdAt: ago(200) },
      { id: idleTodoBlockerId, companyId, title: "Idle blocker", status: "todo", createdAt: ago(300) },
      // Blocked issues
      { id: zombieIssueId, companyId, title: "Zombie blocked", status: "blocked", createdAt: ago(400) },
      { id: coveredByStatusIssueId, companyId, title: "Covered by status", status: "blocked", createdAt: ago(500) },
      { id: coveredByRunIssueId, companyId, title: "Covered by blocker run", status: "blocked", createdAt: ago(600) },
      { id: deadTreeIssueId, companyId, title: "Dead tree", status: "blocked", createdAt: ago(700) },
      { id: selfBlockedIdleIssueId, companyId, title: "Self blocked idle", status: "blocked", createdAt: ago(800) },
      { id: selfBlockedLiveIssueId, companyId, title: "Self blocked live", status: "blocked", createdAt: ago(900) },
      // Hidden blocked issue must be excluded from both attention and age quantiles
      { id: hiddenBlockedIssueId, companyId, title: "Hidden blocked", status: "blocked", hiddenAt: ago(10), createdAt: ago(999_999) },
    ]);

    await db.insert(issueRelations).values([
      // Zombie: all blockers closed (done + cancelled)
      { companyId, issueId: doneBlockerId, relatedIssueId: zombieIssueId, type: "blocks" },
      { companyId, issueId: cancelledBlockerId, relatedIssueId: zombieIssueId, type: "blocks" },
      // Covered by in_progress blocker
      { companyId, issueId: inProgressBlockerId, relatedIssueId: coveredByStatusIssueId, type: "blocks" },
      // Covered by todo blocker that has a queued run
      { companyId, issueId: queuedBlockerId, relatedIssueId: coveredByRunIssueId, type: "blocks" },
      // Dead tree: one done blocker + one idle todo blocker (not all closed, not live)
      { companyId, issueId: doneBlockerId, relatedIssueId: deadTreeIssueId, type: "blocks" },
      { companyId, issueId: idleTodoBlockerId, relatedIssueId: deadTreeIssueId, type: "blocks" },
    ]);

    await db.insert(heartbeatRuns).values([
      { companyId, agentId: engineerId, scopeKind: "issue", issueId: queuedBlockerId, status: "queued" },
      { companyId, agentId: engineerId, scopeKind: "issue", issueId: selfBlockedLiveIssueId, status: "running" },
    ]);

    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, db);
    const body = await registry.metrics();
    assertValidPrometheusExposition(body);

    expect(body).toContain(
      `paperclip_issues_blocked_by_attention{company_id="${companyId}",company="Acme",state="zombie",tree_live="false",has_closed_blocker="true"} 1`,
    );
    expect(body).toContain(
      `paperclip_issues_blocked_by_attention{company_id="${companyId}",company="Acme",state="covered",tree_live="true",has_closed_blocker="false"} 2`,
    );
    expect(body).toContain(
      `paperclip_issues_blocked_by_attention{company_id="${companyId}",company="Acme",state="dead_tree",tree_live="false",has_closed_blocker="false"} 1`,
    );
    expect(body).toContain(
      `paperclip_issues_blocked_by_attention{company_id="${companyId}",company="Acme",state="self_blocked",tree_live="false",has_closed_blocker="false"} 1`,
    );
    expect(body).toContain(
      `paperclip_issues_blocked_by_attention{company_id="${companyId}",company="Acme",state="self_blocked",tree_live="true",has_closed_blocker="false"} 1`,
    );

    // 9 non-hidden open issues with ages 100..900s => p50 ~ 500s, p90 ~ 820s.
    const readQuantile = (cid: string, company: string, q: "0.5" | "0.9") => {
      const match = body.match(
        new RegExp(`^paperclip_issues_open_age_seconds_quantile\\{company_id="${cid}",company="${company}",quantile="${q}"\\} (\\S+)$`, "m"),
      );
      expect(match, `${company} q=${q}`).not.toBeNull();
      return Number(match![1]);
    };
    expect(readQuantile(companyId, "Acme", "0.5")).toBeGreaterThanOrEqual(495);
    expect(readQuantile(companyId, "Acme", "0.5")).toBeLessThan(560);
    expect(readQuantile(companyId, "Acme", "0.9")).toBeGreaterThanOrEqual(815);
    expect(readQuantile(companyId, "Acme", "0.9")).toBeLessThan(880);
    // Company with zero open issues reports explicit 0 for both quantiles.
    expect(readQuantile(emptyCompanyId, "QuietCo", "0.5")).toBe(0);
    expect(readQuantile(emptyCompanyId, "QuietCo", "0.9")).toBe(0);
  });

  it("keeps paperclip_runs_total terminal counts monotonic across native same-run resumes", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const resumingRunId = randomUUID();
    const recoveringRunId = randomUUID();
    const finalizingRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Acme", issuePrefix: `R${companyId.slice(0, 6)}` });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Product Owner", role: "pm", status: "running", adapterType: "paperclip_runner" },
    ]);
    await db.insert(heartbeatRuns).values([
      // Prior terminal failures: one native terminal_failure, one legacy failed.
      { companyId, agentId, runtimeMode: "native", status: "failed", nativePhase: "terminal_failure" },
      { companyId, agentId, runtimeMode: "legacy", status: "failed" },
      // Active native run about to hit a same-run resume loop.
      { id: resumingRunId, companyId, agentId, runtimeMode: "native", status: "running", nativePhase: "observed" },
    ]);

    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, db, { refreshIntervalMs: 0 });
    const labels = `company_id="${companyId}",company="Acme",role="pm",agent="Product Owner"`;
    const readRunCount = (body: string, metric: "paperclip_runs_total" | "paperclip_runs_active", status: string): number => {
      const match = body.match(new RegExp(`^${metric}\\{${labels},status="${status}"\\} (\\S+)$`, "m"));
      return match ? Number(match[1]) : 0;
    };

    const scrape = async () => {
      const body = await registry.metrics();
      assertValidPrometheusExposition(body);
      return {
        failed: readRunCount(body, "paperclip_runs_total", "failed"),
        succeeded: readRunCount(body, "paperclip_runs_total", "succeeded"),
        running: readRunCount(body, "paperclip_runs_active", "running"),
        scheduledRetry: readRunCount(body, "paperclip_runs_active", "scheduled_retry"),
      };
    };

    // Baseline: 2 terminal failures, 1 running.
    expect(await scrape()).toEqual({ failed: 2, succeeded: 0, running: 1, scheduledRetry: 0 });

    // Attempt 1 transport interruption writes status="failed", nativePhase="retryable_failure".
    // This is a pending same-run retry, NOT a terminal failure.
    await db.update(heartbeatRuns)
      .set({ status: "failed", nativePhase: "retryable_failure", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, resumingRunId));
    expect(await scrape()).toEqual({ failed: 2, succeeded: 0, running: 0, scheduledRetry: 1 });

    // Even a fresh registry (simulating a server restart mid-retry) must not count it as failed.
    const restartedRegistry = new Registry();
    registerDeliveryLifecycleMetrics(restartedRegistry, db, { refreshIntervalMs: 0 });
    const restartedBody = await restartedRegistry.metrics();
    expect(readRunCount(restartedBody, "paperclip_runs_total", "failed")).toBe(2);

    // Attempt 2 resumes the same run (failed -> running): failed stays 2, no dip.
    await db.update(heartbeatRuns)
      .set({ status: "running", nativePhase: "observed", finishedAt: null })
      .where(eq(heartbeatRuns.id, resumingRunId));
    expect(await scrape()).toEqual({ failed: 2, succeeded: 0, running: 1, scheduledRetry: 0 });

    // Attempt 2 exhausts retries and reaches terminal_failure: failed advances +1 total (2 -> 3).
    await db.update(heartbeatRuns)
      .set({ status: "failed", nativePhase: "terminal_failure", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, resumingRunId));
    expect(await scrape()).toEqual({ failed: 3, succeeded: 0, running: 0, scheduledRetry: 0 });

    // A same-run resume that eventually succeeds never bumps or dips failed.
    await db.insert(heartbeatRuns).values({
      id: recoveringRunId, companyId, agentId, runtimeMode: "native", status: "failed", nativePhase: "retryable_failure",
    });
    expect(await scrape()).toEqual({ failed: 3, succeeded: 0, running: 0, scheduledRetry: 1 });
    await db.update(heartbeatRuns)
      .set({ status: "running", nativePhase: "observed" })
      .where(eq(heartbeatRuns.id, recoveringRunId));
    expect(await scrape()).toEqual({ failed: 3, succeeded: 0, running: 1, scheduledRetry: 0 });
    await db.update(heartbeatRuns)
      .set({ status: "succeeded", nativePhase: "committed" })
      .where(eq(heartbeatRuns.id, recoveringRunId));
    expect(await scrape()).toEqual({ failed: 3, succeeded: 1, running: 0, scheduledRetry: 0 });

    // A native run in succeeded + retryable_failure (transient finalization failure) that later
    // settles as failed/terminal_failure never bumps or dips succeeded.
    await db.insert(heartbeatRuns).values({
      id: finalizingRunId, companyId, agentId, runtimeMode: "native", status: "succeeded", nativePhase: "retryable_failure",
    });
    expect(await scrape()).toEqual({ failed: 3, succeeded: 1, running: 0, scheduledRetry: 1 });
    await db.update(heartbeatRuns)
      .set({ status: "failed", nativePhase: "terminal_failure" })
      .where(eq(heartbeatRuns.id, finalizingRunId));
    expect(await scrape()).toEqual({ failed: 4, succeeded: 1, running: 0, scheduledRetry: 0 });
  });

  it("computes cross-company E2E verified cycle time with parent_id walk, blocks fallback, exclusions, and zero-fill", async () => {
    const alphaId = randomUUID();
    const betaId = randomUUID();
    const gammaId = randomUUID();
    const alphaVerifierId = randomUUID();
    const alphaEngineerId = randomUUID();
    const betaVerifierId = randomUUID();
    await db.insert(companies).values([
      { id: alphaId, name: "AlphaCo", issuePrefix: `A${alphaId.slice(0, 6)}` },
      { id: betaId, name: "BetaCo", issuePrefix: `B${betaId.slice(0, 6)}` },
      { id: gammaId, name: "GammaCo", issuePrefix: `G${gammaId.slice(0, 6)}` },
    ]);
    await db.insert(agents).values([
      { id: alphaVerifierId, companyId: alphaId, name: "Verifier", role: "qa", status: "idle", adapterType: "claude_local" },
      { id: alphaEngineerId, companyId: alphaId, name: "Engineer", role: "engineer", status: "idle", adapterType: "claude_local" },
      { id: betaVerifierId, companyId: betaId, name: "Verifier", role: "qa", status: "idle", adapterType: "claude_local" },
    ]);

    const nowMs = Date.now();
    const at = (secondsAgo: number) => new Date(nowMs - secondsAgo * 1000);
    const DAY = 86_400;

    // AlphaCo current_7d:
    // 1) parent_id chain: shaped (created 10_000s ago) -> build -> verify (completed 1_000s ago) => E2E = 9_000s
    const aShapedId = randomUUID();
    const aBuildId = randomUUID();
    const aVerifyParentId = randomUUID();
    // 2) blocks fallback (no parent_id): build (created 20_000s ago) -blocks-> release -blocks-> verify (completed 2_000s ago) => E2E = 18_000s
    //    Also attach a routine issue blocking build to confirm routine upstream is excluded from min(created_at).
    const aRoutineBlockerId = randomUUID();
    const aBlocksBuildId = randomUUID();
    const aBlocksReleaseId = randomUUID();
    const aVerifyBlocksId = randomUUID();
    // 3) Unlinked verify (no parent_id, no non-routine blocks) => linkage="unlinked", excluded from verified_chain
    const aUnlinkedVerifyId = randomUUID();
    // 4) Excluded non-delivery verify issues: routine, routine_execution, Evidence title, Cycle time review title
    const aRoutineVerifyId = randomUUID();
    const aRoutineExecVerifyId = randomUUID();
    const aEvidenceVerifyId = randomUUID();
    const aCycleReviewVerifyId = randomUUID();
    // 5) Hidden verify issue (must be completely excluded)
    const aHiddenVerifyId = randomUUID();

    // BetaCo prior_7d:
    // 1) parent_id chain completed 10 days ago: shaped (10d + 5_000s ago) -> verify (10d ago) => E2E = 5_000s
    const bShapedId = randomUUID();
    const bVerifyPriorId = randomUUID();
    // 2) Too old (completed 20 days ago) => excluded from both windows
    const bTooOldVerifyId = randomUUID();

    await db.insert(issues).values([
      // AlphaCo parent chain
      { id: aShapedId, companyId: alphaId, title: "Shaped feature", status: "done", assigneeAgentId: alphaEngineerId, createdAt: at(10_000), completedAt: at(1_000) },
      { id: aBuildId, companyId: alphaId, parentId: aShapedId, title: "Build feature", status: "done", assigneeAgentId: alphaEngineerId, createdAt: at(6_000), completedAt: at(2_000) },
      { id: aVerifyParentId, companyId: alphaId, parentId: aBuildId, title: "Verify feature live", status: "done", assigneeAgentId: alphaVerifierId, createdAt: at(3_000), completedAt: at(1_000) },
      // AlphaCo blocks chain fallback
      { id: aRoutineBlockerId, companyId: alphaId, title: "Nightly sweep", originKind: "routine", status: "done", assigneeAgentId: alphaEngineerId, createdAt: at(90_000), completedAt: at(80_000) },
      { id: aBlocksBuildId, companyId: alphaId, title: "Standalone build", status: "done", assigneeAgentId: alphaEngineerId, createdAt: at(20_000), completedAt: at(5_000) },
      { id: aBlocksReleaseId, companyId: alphaId, title: "Release build", status: "done", assigneeAgentId: alphaEngineerId, createdAt: at(10_000), completedAt: at(3_000) },
      { id: aVerifyBlocksId, companyId: alphaId, title: "Verify release live", status: "done", assigneeAgentId: alphaVerifierId, createdAt: at(4_000), completedAt: at(2_000) },
      // AlphaCo unlinked verify
      { id: aUnlinkedVerifyId, companyId: alphaId, title: "Ad-hoc verify", status: "done", assigneeAgentId: alphaVerifierId, createdAt: at(1_500), completedAt: at(500) },
      // AlphaCo excluded non-delivery verify issues
      { id: aRoutineVerifyId, companyId: alphaId, title: "Scheduled check", originKind: "routine", status: "done", assigneeAgentId: alphaVerifierId, createdAt: at(2_000), completedAt: at(1_000) },
      { id: aRoutineExecVerifyId, companyId: alphaId, title: "Scheduled exec check", originKind: "routine_execution", status: "done", assigneeAgentId: alphaVerifierId, createdAt: at(2_000), completedAt: at(1_000) },
      { id: aEvidenceVerifyId, companyId: alphaId, title: "Evidence: weekly metrics pull", status: "done", assigneeAgentId: alphaVerifierId, createdAt: at(2_000), completedAt: at(1_000) },
      { id: aCycleReviewVerifyId, companyId: alphaId, title: "Cycle time review follow-up", status: "done", assigneeAgentId: alphaVerifierId, createdAt: at(2_000), completedAt: at(1_000) },
      // AlphaCo hidden verify
      { id: aHiddenVerifyId, companyId: alphaId, parentId: aShapedId, title: "Hidden verify", status: "done", assigneeAgentId: alphaVerifierId, hiddenAt: at(100), createdAt: at(1_000), completedAt: at(500) },

      // BetaCo prior_7d
      { id: bShapedId, companyId: betaId, title: "Beta shaped", status: "done", createdAt: at(10 * DAY + 5_000), completedAt: at(10 * DAY) },
      { id: bVerifyPriorId, companyId: betaId, parentId: bShapedId, title: "Beta verify", status: "done", assigneeAgentId: betaVerifierId, createdAt: at(10 * DAY + 1_000), completedAt: at(10 * DAY) },
      // BetaCo outside 14d window
      { id: bTooOldVerifyId, companyId: betaId, parentId: bShapedId, title: "Too old verify", status: "done", assigneeAgentId: betaVerifierId, createdAt: at(20 * DAY + 500), completedAt: at(20 * DAY) },
    ]);

    await db.insert(issueRelations).values([
      { companyId: alphaId, issueId: aRoutineBlockerId, relatedIssueId: aBlocksBuildId, type: "blocks" },
      { companyId: alphaId, issueId: aBlocksBuildId, relatedIssueId: aBlocksReleaseId, type: "blocks" },
      { companyId: alphaId, issueId: aBlocksReleaseId, relatedIssueId: aVerifyBlocksId, type: "blocks" },
      // Introduce a blocks cycle (release <-> build) to prove cycle guard terminates cleanly
      { companyId: alphaId, issueId: aBlocksReleaseId, relatedIssueId: aBlocksBuildId, type: "blocks" },
    ]);

    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, db);
    const body = await registry.metrics();
    assertValidPrometheusExposition(body);

    const metric = (name: string, labels: Record<string, string>) => {
      const pair = Object.entries(labels).map(([k, v]) => `${k}="${v}"`).join(",");
      const escaped = pair.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = body.match(new RegExp(`^${name}\\{${escaped}\\} (\\S+)$`, "m"));
      expect(match, `${name}{${pair}}`).not.toBeNull();
      return Number(match![1]);
    };

    // AlphaCo current_7d verified_chain: samples = [9_000, 18_000] => p50 = 13_500, p90 = 17_100
    expect(metric("paperclip_delivery_e2e_sample_count", { company_id: alphaId, company: "AlphaCo", window: "current_7d", cohort: "verified_chain" })).toBe(2);
    expect(metric("paperclip_delivery_e2e_duration_seconds_quantile", { company_id: alphaId, company: "AlphaCo", window: "current_7d", cohort: "verified_chain", quantile: "0.5" })).toBeCloseTo(13_500, 1);
    expect(metric("paperclip_delivery_e2e_duration_seconds_quantile", { company_id: alphaId, company: "AlphaCo", window: "current_7d", cohort: "verified_chain", quantile: "0.9" })).toBeCloseTo(17_100, 1);
    expect(metric("paperclip_delivery_e2e_verify_count", { company_id: alphaId, company: "AlphaCo", window: "current_7d", linkage: "linked" })).toBe(2);
    expect(metric("paperclip_delivery_e2e_verify_count", { company_id: alphaId, company: "AlphaCo", window: "current_7d", linkage: "unlinked" })).toBe(1);
    expect(metric("paperclip_delivery_e2e_verify_count", { company_id: alphaId, company: "AlphaCo", window: "current_7d", linkage: "excluded_non_delivery" })).toBe(4);
    // AlphaCo current_7d all_done: 12 non-hidden completed issues (hidden excluded)
    expect(metric("paperclip_delivery_e2e_sample_count", { company_id: alphaId, company: "AlphaCo", window: "current_7d", cohort: "all_done" })).toBe(12);
    // AlphaCo prior_7d is zero-filled
    expect(metric("paperclip_delivery_e2e_sample_count", { company_id: alphaId, company: "AlphaCo", window: "prior_7d", cohort: "verified_chain" })).toBe(0);
    expect(metric("paperclip_delivery_e2e_duration_seconds_quantile", { company_id: alphaId, company: "AlphaCo", window: "prior_7d", cohort: "verified_chain", quantile: "0.5" })).toBe(0);

    // BetaCo isolated to prior_7d (5_000s); current_7d is zero-filled; 20d-old verify excluded
    expect(metric("paperclip_delivery_e2e_sample_count", { company_id: betaId, company: "BetaCo", window: "current_7d", cohort: "verified_chain" })).toBe(0);
    expect(metric("paperclip_delivery_e2e_sample_count", { company_id: betaId, company: "BetaCo", window: "prior_7d", cohort: "verified_chain" })).toBe(1);
    expect(metric("paperclip_delivery_e2e_duration_seconds_quantile", { company_id: betaId, company: "BetaCo", window: "prior_7d", cohort: "verified_chain", quantile: "0.5" })).toBeCloseTo(5_000, 1);
    expect(metric("paperclip_delivery_e2e_duration_seconds_quantile", { company_id: betaId, company: "BetaCo", window: "prior_7d", cohort: "verified_chain", quantile: "0.9" })).toBeCloseTo(5_000, 1);
    expect(metric("paperclip_delivery_e2e_sample_count", { company_id: betaId, company: "BetaCo", window: "prior_7d", cohort: "all_done" })).toBe(2);

    // GammaCo zero-filled across both windows
    for (const win of ["current_7d", "prior_7d"] as const) {
      expect(metric("paperclip_delivery_e2e_sample_count", { company_id: gammaId, company: "GammaCo", window: win, cohort: "verified_chain" })).toBe(0);
      expect(metric("paperclip_delivery_e2e_sample_count", { company_id: gammaId, company: "GammaCo", window: win, cohort: "all_done" })).toBe(0);
      expect(metric("paperclip_delivery_e2e_verify_count", { company_id: gammaId, company: "GammaCo", window: win, linkage: "linked" })).toBe(0);
      expect(metric("paperclip_delivery_e2e_verify_count", { company_id: gammaId, company: "GammaCo", window: win, linkage: "unlinked" })).toBe(0);
      expect(metric("paperclip_delivery_e2e_verify_count", { company_id: gammaId, company: "GammaCo", window: win, linkage: "excluded_non_delivery" })).toBe(0);
    }

    // No issue titles leaked into exposition
    expect(body).not.toContain("Shaped feature");
    expect(body).not.toContain("Evidence: weekly metrics pull");
  });

  it("computes deduplicated flow efficiency with overlapping issue_id/native_issue_id runs, clipping, and zero-fill", async () => {
    const alphaId = randomUUID();
    const emptyId = randomUUID();
    const engId = randomUUID();
    await db.insert(companies).values([
      { id: alphaId, name: "AlphaCo", issuePrefix: `F${alphaId.slice(0, 6)}` },
      { id: emptyId, name: "QuietCo", issuePrefix: `Q${emptyId.slice(0, 6)}` },
    ]);
    await db.insert(agents).values([
      { id: engId, companyId: alphaId, name: "Engineer", role: "engineer", status: "idle", adapterType: "claude_local" },
    ]);

    const nowMs = Date.now();
    const at = (secondsAgo: number) => new Date(nowMs - secondsAgo * 1000);
    const DAY = 86_400;

    // Issue 1 (current_7d): lifetime [t-1000, t-0] => wall = 1000s
    // Runs:
    //  - issue_id run [t-1200, t-700] -> clipped to [t-1000, t-700] (300s)
    //  - native_issue_id run [t-850, t-600] -> overlaps above! Union = [t-1000, t-600] (400s)
    //  - nested run with both issue_id & native_issue_id [t-900, t-800] -> fully inside union (0 extra)
    //  - disjoint native_issue_id run [t-200, null] -> clipped to [t-200, t-0] (200s)
    //  - post-completion run [t+10, t+50] -> dropped (e <= s after clip)
    // Total dedup active for Issue 1 = 400 + 200 = 600s (naive sum would be >1000s!)
    const issue1Id = randomUUID();
    // Issue 2 (current_7d): lifetime [t-500, t-0] => wall = 500s, NO runs => without_runs
    const issue2Id = randomUUID();
    // Issue 3 (prior_7d): lifetime [10d+400, 10d] => wall = 400s
    // Identical & overlapping runs covering entire lifetime and beyond => clipped & deduped = 400s (ratio = 1.0, never > 1.0)
    const issue3Id = randomUUID();
    // Hidden done issue: excluded
    const hiddenIssueId = randomUUID();

    await db.insert(issues).values([
      { id: issue1Id, companyId: alphaId, title: "Parallel runs issue", status: "done", createdAt: at(1_000), completedAt: at(0) },
      { id: issue2Id, companyId: alphaId, title: "Human closed issue", status: "done", createdAt: at(500), completedAt: at(0) },
      { id: issue3Id, companyId: alphaId, title: "Prior week clipped issue", status: "done", createdAt: at(10 * DAY + 400), completedAt: at(10 * DAY) },
      { id: hiddenIssueId, companyId: alphaId, title: "Hidden done", status: "done", hiddenAt: at(10), createdAt: at(2_000), completedAt: at(100) },
    ]);

    await db.insert(heartbeatRuns).values([
      // Issue 1 runs
      { companyId: alphaId, agentId: engId, scopeKind: "issue", issueId: issue1Id, status: "succeeded", startedAt: at(1_200), finishedAt: at(700) },
      { companyId: alphaId, agentId: engId, scopeKind: "company", nativeIssueId: issue1Id, status: "succeeded", startedAt: at(850), finishedAt: at(600) },
      { companyId: alphaId, agentId: engId, scopeKind: "issue", issueId: issue1Id, nativeIssueId: issue1Id, status: "succeeded", startedAt: at(900), finishedAt: at(800) },
      { companyId: alphaId, agentId: engId, scopeKind: "company", nativeIssueId: issue1Id, status: "running", startedAt: at(200), finishedAt: null },
      { companyId: alphaId, agentId: engId, scopeKind: "issue", issueId: issue1Id, status: "succeeded", startedAt: at(-10), finishedAt: at(-50) },
      // Cancelled run with startedAt = null on Issue 2 (must not count as with_runs)
      { companyId: alphaId, agentId: engId, scopeKind: "issue", issueId: issue2Id, status: "cancelled", startedAt: null, finishedAt: null },
      // Issue 3 overlapping runs exceeding wall time (including two identical intervals to prove deterministic sweep-line tie-breaking)
      { companyId: alphaId, agentId: engId, scopeKind: "issue", issueId: issue3Id, status: "succeeded", startedAt: at(10 * DAY + 600), finishedAt: at(10 * DAY - 200) },
      { companyId: alphaId, agentId: engId, scopeKind: "issue", issueId: issue3Id, status: "succeeded", startedAt: at(10 * DAY + 600), finishedAt: at(10 * DAY - 200) },
      { companyId: alphaId, agentId: engId, scopeKind: "company", nativeIssueId: issue3Id, status: "succeeded", startedAt: at(10 * DAY + 500), finishedAt: at(10 * DAY - 100) },
    ]);

    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, db);
    const body = await registry.metrics();
    assertValidPrometheusExposition(body);

    const metric = (name: string, labels: Record<string, string>) => {
      const pair = Object.entries(labels).map(([k, v]) => `${k}="${v}"`).join(",");
      const escaped = pair.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = body.match(new RegExp(`^${name}\\{${escaped}\\} (\\S+)$`, "m"));
      expect(match, `${name}{${pair}}`).not.toBeNull();
      return Number(match![1]);
    };

    // AlphaCo current_7d: active = 600, wall = 1000 + 500 = 1500 => ratio = 0.4
    expect(metric("paperclip_delivery_flow_active_seconds_sum", { company_id: alphaId, company: "AlphaCo", window: "current_7d" })).toBeCloseTo(600, 1);
    expect(metric("paperclip_delivery_flow_wall_seconds_sum", { company_id: alphaId, company: "AlphaCo", window: "current_7d" })).toBeCloseTo(1_500, 1);
    expect(metric("paperclip_delivery_flow_efficiency_ratio", { company_id: alphaId, company: "AlphaCo", window: "current_7d" })).toBeCloseTo(0.4, 4);
    expect(metric("paperclip_delivery_flow_issues_count", { company_id: alphaId, company: "AlphaCo", window: "current_7d", coverage: "with_runs" })).toBe(1);
    expect(metric("paperclip_delivery_flow_issues_count", { company_id: alphaId, company: "AlphaCo", window: "current_7d", coverage: "without_runs" })).toBe(1);

    // AlphaCo prior_7d: clipped & deduped active = 400, wall = 400 => ratio = 1.0 (never > 1.0)
    expect(metric("paperclip_delivery_flow_active_seconds_sum", { company_id: alphaId, company: "AlphaCo", window: "prior_7d" })).toBeCloseTo(400, 1);
    expect(metric("paperclip_delivery_flow_wall_seconds_sum", { company_id: alphaId, company: "AlphaCo", window: "prior_7d" })).toBeCloseTo(400, 1);
    expect(metric("paperclip_delivery_flow_efficiency_ratio", { company_id: alphaId, company: "AlphaCo", window: "prior_7d" })).toBeLessThanOrEqual(1);
    expect(metric("paperclip_delivery_flow_efficiency_ratio", { company_id: alphaId, company: "AlphaCo", window: "prior_7d" })).toBeCloseTo(1, 4);
    expect(metric("paperclip_delivery_flow_issues_count", { company_id: alphaId, company: "AlphaCo", window: "prior_7d", coverage: "with_runs" })).toBe(1);
    expect(metric("paperclip_delivery_flow_issues_count", { company_id: alphaId, company: "AlphaCo", window: "prior_7d", coverage: "without_runs" })).toBe(0);

    // QuietCo zero-filled across both windows
    for (const win of ["current_7d", "prior_7d"] as const) {
      expect(metric("paperclip_delivery_flow_efficiency_ratio", { company_id: emptyId, company: "QuietCo", window: win })).toBe(0);
      expect(metric("paperclip_delivery_flow_active_seconds_sum", { company_id: emptyId, company: "QuietCo", window: win })).toBe(0);
      expect(metric("paperclip_delivery_flow_wall_seconds_sum", { company_id: emptyId, company: "QuietCo", window: win })).toBe(0);
      expect(metric("paperclip_delivery_flow_issues_count", { company_id: emptyId, company: "QuietCo", window: win, coverage: "with_runs" })).toBe(0);
      expect(metric("paperclip_delivery_flow_issues_count", { company_id: emptyId, company: "QuietCo", window: win, coverage: "without_runs" })).toBe(0);
    }
  });

  it("computes completed Board-stage wait across prev_decision, activity_log, and issue_or_run paths in both windows", async () => {
    const alphaId = randomUUID();
    const emptyId = randomUUID();
    const reviewerId = randomUUID();
    const engId = randomUUID();
    await db.insert(companies).values([
      { id: alphaId, name: "AlphaCo", issuePrefix: `W${alphaId.slice(0, 6)}` },
      { id: emptyId, name: "QuietCo", issuePrefix: `Z${emptyId.slice(0, 6)}` },
    ]);
    await db.insert(agents).values([
      { id: reviewerId, companyId: alphaId, name: "Code Reviewer", role: "reviewer", status: "idle", adapterType: "claude_local" },
      { id: engId, companyId: alphaId, name: "Engineer", role: "engineer", status: "idle", adapterType: "claude_local" },
    ]);

    const nowMs = Date.now();
    const at = (secondsAgo: number) => new Date(nowMs - secondsAgo * 1000);
    const DAY = 86_400;

    // 1) prev_decision path (current_7d): review decision at t-4000, approval decision at t-3000 => wait = 1_000s
    const issuePrevDecId = randomUUID();
    // 2) activity_log path (current_7d): no prior decision; activity_log status='in_review' at t-5000, decision at t-2000 => wait = 3_000s
    const issueActivityId = randomUUID();
    // 3) issue_or_run path via finished run (current_7d): no prior decision, no matching activity_log;
    //    issue created t-10_000, native run finished t-6_000, approval changes_requested at t-1_000 => wait = 5_000s
    const issueRunFallbackId = randomUUID();
    // 4) issue_or_run path via issue.created_at (prior_7d): no prior decision, no activity_log, no runs;
    //    issue created 10d+2_400s ago, approval rejected 10d ago => wait = 2_400s
    const issueCreatedFallbackId = randomUUID();
    // 5) activity_log path via executionState.currentStageType='approval' (prior_7d):
    //    activity_log at 10d+600s, approval approved at 10d => wait = 600s
    const issueApprovalStageLogId = randomUUID();
    // 6) Hidden issue approval decision: must be excluded
    const hiddenIssueId = randomUUID();
    // 7) Old issue (>14d ago) approval decision: must be excluded from both windows
    const oldDecisionIssueId = randomUUID();

    await db.insert(issues).values([
      { id: issuePrevDecId, companyId: alphaId, title: "Prev decision issue", status: "done", createdAt: at(10_000) },
      { id: issueActivityId, companyId: alphaId, title: "Activity log issue", status: "done", createdAt: at(10_000) },
      { id: issueRunFallbackId, companyId: alphaId, title: "Run fallback issue", status: "in_progress", createdAt: at(10_000) },
      { id: issueCreatedFallbackId, companyId: alphaId, title: "Issue created fallback", status: "cancelled", createdAt: at(10 * DAY + 2_400) },
      { id: issueApprovalStageLogId, companyId: alphaId, title: "Stage log prior week", status: "done", createdAt: at(10 * DAY + 8_000) },
      { id: hiddenIssueId, companyId: alphaId, title: "Hidden approval issue", status: "done", hiddenAt: at(50), createdAt: at(10_000) },
      { id: oldDecisionIssueId, companyId: alphaId, title: "Old approval issue", status: "done", createdAt: at(21 * DAY) },
    ]);

    const reviewStageId = randomUUID();
    const approvalStageId = randomUUID();

    await db.insert(issueExecutionDecisions).values([
      // Issue 1: prior review decision + Board approval decision
      {
        companyId: alphaId,
        issueId: issuePrevDecId,
        stageId: reviewStageId,
        stageType: "review",
        actorAgentId: reviewerId,
        outcome: "approved",
        body: "LGTM",
        createdAt: at(4_000),
      },
      {
        companyId: alphaId,
        issueId: issuePrevDecId,
        stageId: approvalStageId,
        stageType: "approval",
        actorUserId: "board-user",
        outcome: "approved",
        body: "Approved",
        createdAt: at(3_000),
      },
      // Issue 2: Board approval via activity_log
      {
        companyId: alphaId,
        issueId: issueActivityId,
        stageId: approvalStageId,
        stageType: "approval",
        actorUserId: "board-user",
        outcome: "approved",
        body: "Approved",
        createdAt: at(2_000),
      },
      // Issue 3: Board changes_requested via issue_or_run (finished run)
      {
        companyId: alphaId,
        issueId: issueRunFallbackId,
        stageId: approvalStageId,
        stageType: "approval",
        actorUserId: "board-user",
        outcome: "changes_requested",
        body: "Need edits",
        createdAt: at(1_000),
      },
      // Issue 4 (prior_7d): Board rejected via issue_or_run (issue.created_at)
      {
        companyId: alphaId,
        issueId: issueCreatedFallbackId,
        stageId: approvalStageId,
        stageType: "approval",
        actorUserId: "board-user",
        outcome: "rejected",
        body: "Rejected",
        createdAt: at(10 * DAY),
      },
      // Issue 5 (prior_7d): Board approved via activity_log executionState.currentStageType = 'approval'
      {
        companyId: alphaId,
        issueId: issueApprovalStageLogId,
        stageId: approvalStageId,
        stageType: "approval",
        actorUserId: "board-user",
        outcome: "approved",
        body: "Approved",
        createdAt: at(10 * DAY),
      },
      // Hidden issue decision (excluded)
      {
        companyId: alphaId,
        issueId: hiddenIssueId,
        stageId: approvalStageId,
        stageType: "approval",
        actorUserId: "board-user",
        outcome: "approved",
        body: "Hidden",
        createdAt: at(500),
      },
      // Decision older than 14 days (excluded)
      {
        companyId: alphaId,
        issueId: oldDecisionIssueId,
        stageId: approvalStageId,
        stageType: "approval",
        actorUserId: "board-user",
        outcome: "approved",
        body: "Old",
        createdAt: at(20 * DAY),
      },
    ]);

    await db.insert(activityLog).values([
      // Issue 2: earlier irrelevant event, matching in_review event at t-5000, and later event after decision (ignored)
      {
        companyId: alphaId,
        actorType: "agent",
        actorId: engId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueActivityId,
        details: { status: "in_progress" },
        createdAt: at(8_000),
      },
      {
        companyId: alphaId,
        actorType: "agent",
        actorId: engId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueActivityId,
        details: { status: "in_review" },
        createdAt: at(5_000),
      },
      {
        companyId: alphaId,
        actorType: "user",
        actorId: "board-user",
        action: "issue.updated",
        entityType: "issue",
        entityId: issueActivityId,
        details: { status: "in_review" },
        createdAt: at(1_500),
      },
      // Issue 5 (prior_7d): executionState.currentStageType = 'approval'
      {
        companyId: alphaId,
        actorType: "system",
        actorId: "system",
        action: "issue.updated",
        entityType: "issue",
        entityId: issueApprovalStageLogId,
        details: { executionState: { currentStageType: "approval" } },
        createdAt: at(10 * DAY + 600),
      },
    ]);

    await db.insert(heartbeatRuns).values([
      // Issue 3: native_issue_id run finishing at t-6000 (selected) and another finishing after decision at t-500 (ignored)
      { companyId: alphaId, agentId: engId, scopeKind: "company", nativeIssueId: issueRunFallbackId, status: "succeeded", startedAt: at(7_000), finishedAt: at(6_000) },
      { companyId: alphaId, agentId: engId, scopeKind: "issue", issueId: issueRunFallbackId, status: "succeeded", startedAt: at(800), finishedAt: at(500) },
    ]);

    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, db);
    const body = await registry.metrics();
    assertValidPrometheusExposition(body);

    const metric = (name: string, labels: Record<string, string>) => {
      const pair = Object.entries(labels).map(([k, v]) => `${k}="${v}"`).join(",");
      const escaped = pair.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = body.match(new RegExp(`^${name}\\{${escaped}\\} (\\S+)$`, "m"));
      expect(match, `${name}{${pair}}`).not.toBeNull();
      return Number(match![1]);
    };

    // AlphaCo current_7d waits: [1_000, 3_000, 5_000] => p50 = 3_000, p90 = 4_600
    expect(metric("paperclip_delivery_board_wait_seconds_quantile", { company_id: alphaId, company: "AlphaCo", window: "current_7d", quantile: "0.5" })).toBeCloseTo(3_000, 1);
    expect(metric("paperclip_delivery_board_wait_seconds_quantile", { company_id: alphaId, company: "AlphaCo", window: "current_7d", quantile: "0.9" })).toBeCloseTo(4_600, 1);
    expect(metric("paperclip_delivery_board_wait_decisions_count", { company_id: alphaId, company: "AlphaCo", window: "current_7d", entry_source: "prev_decision" })).toBe(1);
    expect(metric("paperclip_delivery_board_wait_decisions_count", { company_id: alphaId, company: "AlphaCo", window: "current_7d", entry_source: "activity_log" })).toBe(1);
    expect(metric("paperclip_delivery_board_wait_decisions_count", { company_id: alphaId, company: "AlphaCo", window: "current_7d", entry_source: "issue_or_run" })).toBe(1);

    // AlphaCo prior_7d waits: [600 (activity_log), 2_400 (issue_or_run)] => p50 = 1_500, p90 = 2_220
    expect(metric("paperclip_delivery_board_wait_seconds_quantile", { company_id: alphaId, company: "AlphaCo", window: "prior_7d", quantile: "0.5" })).toBeCloseTo(1_500, 1);
    expect(metric("paperclip_delivery_board_wait_seconds_quantile", { company_id: alphaId, company: "AlphaCo", window: "prior_7d", quantile: "0.9" })).toBeCloseTo(2_220, 1);
    expect(metric("paperclip_delivery_board_wait_decisions_count", { company_id: alphaId, company: "AlphaCo", window: "prior_7d", entry_source: "prev_decision" })).toBe(0);
    expect(metric("paperclip_delivery_board_wait_decisions_count", { company_id: alphaId, company: "AlphaCo", window: "prior_7d", entry_source: "activity_log" })).toBe(1);
    expect(metric("paperclip_delivery_board_wait_decisions_count", { company_id: alphaId, company: "AlphaCo", window: "prior_7d", entry_source: "issue_or_run" })).toBe(1);

    // QuietCo zero-filled across both windows
    for (const win of ["current_7d", "prior_7d"] as const) {
      expect(metric("paperclip_delivery_board_wait_seconds_quantile", { company_id: emptyId, company: "QuietCo", window: win, quantile: "0.5" })).toBe(0);
      expect(metric("paperclip_delivery_board_wait_seconds_quantile", { company_id: emptyId, company: "QuietCo", window: win, quantile: "0.9" })).toBe(0);
      expect(metric("paperclip_delivery_board_wait_decisions_count", { company_id: emptyId, company: "QuietCo", window: win, entry_source: "prev_decision" })).toBe(0);
      expect(metric("paperclip_delivery_board_wait_decisions_count", { company_id: emptyId, company: "QuietCo", window: win, entry_source: "activity_log" })).toBe(0);
      expect(metric("paperclip_delivery_board_wait_decisions_count", { company_id: emptyId, company: "QuietCo", window: win, entry_source: "issue_or_run" })).toBe(0);
    }

    // No user IDs or issue titles leaked into exposition
    expect(body).not.toContain("board-user");
    expect(body).not.toContain("Prev decision issue");
  });
});
