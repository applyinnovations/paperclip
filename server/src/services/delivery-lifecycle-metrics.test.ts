import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Registry } from "@prometheus-io/client";
import { eq } from "drizzle-orm";
import { activityLog, agents, companies, createDb, heartbeatRuns, issueRelations, issues, projects } from "@paperclipai/db";
import {
  BLOCKED_ROOTS_WITHOUT_WAKE_TARGET_QUERY,
  ISSUE_BLOCKED_ATTENTION_QUERY,
  ISSUE_OPEN_AGE_QUANTILES_QUERY,
  APPROVAL_DECISIONS_QUERY,
  APPROVAL_WAIT_BUCKETS,
  APPROVALS_PENDING_QUERY,
  ISSUE_THROUGHPUT_QUERY,
  OPERATOR_LIFECYCLE_CANCELLATION_SQL,
  RUN_STATUSES_QUERY,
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
    {
      company_id: "c1",
      company: "Acme Corp",
      role: "general",
      agent: "Code Reviewer",
      status: "cancelled",
      cnt: 7,
    },
  ],
  runCancellations: [
    {
      company_id: "c1",
      company: "Acme Corp",
      role: "general",
      agent: "Code Reviewer",
      reason_class: "operator_lifecycle",
      cnt: 5,
    },
    {
      company_id: "c1",
      company: "Acme Corp",
      role: "general",
      agent: "Code Reviewer",
      reason_class: "dispatcher",
      cnt: 2,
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

  it("exports paperclip_runs_cancelled_total with zero-fill, bounded reason_class, and monotonic high-water marks", async () => {
    let clock = 0;
    let current: DeliveryLifecycleSnapshot = SAMPLE_SNAPSHOT;
    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, null, {
      refreshIntervalMs: 1_000,
      now: () => clock,
      loadSnapshot: async () => current,
    });

    const first = await registry.metrics();
    assertValidPrometheusExposition(first);
    expect(first).toContain("# TYPE paperclip_runs_cancelled_total counter");
    // Existing paperclip_runs_total remains unchanged for backwards compatibility.
    expect(first).toContain('paperclip_runs_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="cancelled"} 7');
    // Real classified cancellation counts override the zero-fill.
    expect(first).toContain('paperclip_runs_cancelled_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",reason_class="operator_lifecycle"} 5');
    expect(first).toContain('paperclip_runs_cancelled_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",reason_class="dispatcher"} 2');
    // Non-terminated agent with zero cancellations gets explicit zeros for both reason classes.
    expect(first).toContain('paperclip_runs_cancelled_total{company_id="c1",company="Acme Corp",role="cto",agent="CTO",reason_class="operator_lifecycle"} 0');
    expect(first).toContain('paperclip_runs_cancelled_total{company_id="c1",company="Acme Corp",role="cto",agent="CTO",reason_class="dispatcher"} 0');

    // Simulate a snapshot dip and missing series (e.g. a cancelled run reopened or transient anomaly):
    // monotonic high-water marks hold both reason classes at their previous peaks.
    clock += 2_000;
    current = {
      ...SAMPLE_SNAPSHOT,
      runCancellations: [
        { company_id: "c1", company: "Acme Corp", role: "general", agent: "Code Reviewer", reason_class: "operator_lifecycle", cnt: 4 },
      ],
    };
    const second = await registry.metrics();
    assertValidPrometheusExposition(second);
    expect(second).toContain('paperclip_runs_cancelled_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",reason_class="operator_lifecycle"} 5');
    expect(second).toContain('paperclip_runs_cancelled_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",reason_class="dispatcher"} 2');

    // New cancellations advance past the high-water mark.
    clock += 2_000;
    current = {
      ...SAMPLE_SNAPSHOT,
      runCancellations: [
        { company_id: "c1", company: "Acme Corp", role: "general", agent: "Code Reviewer", reason_class: "operator_lifecycle", cnt: 8 },
        { company_id: "c1", company: "Acme Corp", role: "general", agent: "Code Reviewer", reason_class: "dispatcher", cnt: 3 },
      ],
    };
    const third = await registry.metrics();
    assertValidPrometheusExposition(third);
    expect(third).toContain('paperclip_runs_cancelled_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",reason_class="operator_lifecycle"} 8');
    expect(third).toContain('paperclip_runs_cancelled_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",reason_class="dispatcher"} 3');
  });

  it("derives runCancellations from RUN_STATUSES_QUERY without adding extra DB queries", async () => {
    const fakeDb = {
      execute: vi.fn(async (q: unknown) => {
        if (q === RUN_STATUSES_QUERY) {
          return [
            {
              company_id: "c1",
              company: "Acme Corp",
              role: "engineer",
              agent: "Engineer",
              status: "cancelled",
              cnt: 112,
              oldest_queued_age_seconds: 0,
              operator_lifecycle_cancelled_cnt: 108,
            },
            {
              company_id: "c1",
              company: "Acme Corp",
              role: "engineer",
              agent: "Engineer",
              status: "succeeded",
              cnt: 30,
              oldest_queued_age_seconds: 0,
              operator_lifecycle_cancelled_cnt: 0,
            },
          ];
        }
        return [];
      }),
    };
    const snap = await queryDeliveryLifecycleSnapshot(fakeDb as never);
    expect(fakeDb.execute).toHaveBeenCalledTimes(10);
    expect(snap.runStatuses).toContainEqual({
      company_id: "c1",
      company: "Acme Corp",
      role: "engineer",
      agent: "Engineer",
      status: "cancelled",
      cnt: 112,
      oldest_queued_age_seconds: 0,
    });
    expect(snap.runCancellations).toEqual([
      { company_id: "c1", company: "Acme Corp", role: "engineer", agent: "Engineer", reason_class: "operator_lifecycle", cnt: 108 },
      { company_id: "c1", company: "Acme Corp", role: "engineer", agent: "Engineer", reason_class: "dispatcher", cnt: 4 },
    ]);
    const predicateSql = sqlText(OPERATOR_LIFECYCLE_CANCELLATION_SQL);
    expect(predicateSql).toContain("r.error_code IN");
    expect(predicateSql).toContain("r.result_json->'cancellation'->>'source' = 'operator'");
    expect(predicateSql).toContain("r.result_json->>'cancelledByActorType' IN ('user', 'board')");
    expect(predicateSql).toContain("r.error LIKE 'Cancelled by a board operator%'");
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
    expect(fakeDb.execute).toHaveBeenCalledTimes(10);
    expect(snap.agents).toEqual([]);
    expect(snap.blockedAttention).toEqual([]);
    expect(snap.blockedRootsWithoutWakeTarget).toEqual([]);
    expect(snap.openIssueAgeQuantiles).toEqual([]);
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

  it("classifies operator/lifecycle cancellations separately from dispatcher cancellations in SQL and Prometheus output", async () => {
    const companyId = randomUUID();
    const engineerId = randomUUID();
    const idleAgentId = randomUUID();
    const reopenedRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Acme", issuePrefix: `C${companyId.slice(0, 6)}` });
    await db.insert(agents).values([
      { id: engineerId, companyId, name: "Engineer", role: "engineer", status: "idle", adapterType: "claude_local" },
      { id: idleAgentId, companyId, name: "Idle", role: "cto", status: "paused", adapterType: "claude_local" },
    ]);

    await db.insert(heartbeatRuns).values([
      // --- operator_lifecycle (12 runs) ---
      // 1. Direct agent pause route (79/108 in APP-4858).
      { companyId, agentId: engineerId, status: "cancelled", errorCode: "agent_paused", error: "Cancelled due to agent pause" },
      // 2. Agent lifecycle stop worker (29/108 in APP-4858).
      { companyId, agentId: engineerId, status: "cancelled", errorCode: "cancelled", error: "Agent lifecycle stop requested" },
      // 3. Budget pause hard stop.
      { companyId, agentId: engineerId, status: "cancelled", errorCode: "cancelled", error: "Cancelled due to budget pause" },
      // 4. Agent terminated stop.
      {
        companyId,
        agentId: engineerId,
        status: "cancelled",
        errorCode: "cancelled",
        error: "Cancelled because the agent was terminated or became invalid-org-chain under a terminated manager",
      },
      // 5. Company archived stop.
      { companyId, agentId: engineerId, status: "cancelled", errorCode: "cancelled", error: "Cancelled because the company was archived" },
      // 6. Claim-time paused agent stop.
      { companyId, agentId: engineerId, status: "cancelled", errorCode: "cancelled", error: "Cancelled because the agent is not invokable: paused" },
      // 7. Board operator explicit run cancel with structured attribution.
      {
        companyId,
        agentId: engineerId,
        status: "cancelled",
        errorCode: "cancelled",
        error: "Cancelled by a board operator",
        resultJson: { cancelledByActorType: "user", cancellation: { source: "operator", expected: true } },
      },
      // 8. Board operator subtree pause without resultJson (fallback LIKE match).
      { companyId, agentId: engineerId, status: "cancelled", errorCode: "cancelled", error: "Cancelled by a board operator's subtree pause" },
      // 9. Operator comment interrupt.
      { companyId, agentId: engineerId, status: "cancelled", errorCode: "operator_interrupted", error: "Interrupted by board comment" },
      // 10. Subtree pause hold refusal.
      { companyId, agentId: engineerId, status: "cancelled", errorCode: "issue_paused", error: "Cancelled because issue is held by an active subtree pause hold" },
      // 11. Slack session stop.
      { companyId, agentId: engineerId, status: "cancelled", errorCode: "slack_session_stopped", error: "Stopped from the bound Slack agent session" },
      // 12. Generic reason with explicit operator attribution in resultJson.
      {
        id: reopenedRunId,
        companyId,
        agentId: engineerId,
        status: "cancelled",
        errorCode: "cancelled",
        error: "Cancelled by control plane",
        resultJson: { cancelledByActorType: "board" },
      },

      // --- dispatcher (7 runs) ---
      // 1. Blocked dependency gate.
      { companyId, agentId: engineerId, status: "cancelled", errorCode: "issue_dependencies_blocked", error: "Waiting for blockers" },
      // 2. Terminal issue status.
      { companyId, agentId: engineerId, status: "cancelled", errorCode: "issue_terminal_status", error: "Issue already done" },
      // 3. Reassignment stop.
      { companyId, agentId: engineerId, status: "cancelled", errorCode: "issue_reassigned", error: "Cancelled before issue reassignment" },
      // 4. Closed before start.
      { companyId, agentId: engineerId, status: "cancelled", errorCode: "issue_closed_before_start", error: "Task closed" },
      // 5. Stalled queued run replacement.
      { companyId, agentId: engineerId, status: "cancelled", errorCode: "queued_run_stalled", error: "Replaced stalled queued run" },
      // 6. Generic "Cancelled by control plane" without operator attribution (e.g. superseded scheduled retry).
      {
        companyId,
        agentId: engineerId,
        status: "cancelled",
        errorCode: "cancelled",
        error: "Cancelled by control plane",
        resultJson: { cancellation: { source: "control_plane", expected: true, reason: "Cancelled by control plane" } },
      },
      // 7. NULL error_code / error / result_json (guards SQL three-valued NULL handling).
      { companyId, agentId: engineerId, status: "cancelled", errorCode: null, error: null, resultJson: null },

      // --- non-cancelled runs (must never count toward paperclip_runs_cancelled_total) ---
      { companyId, agentId: engineerId, status: "succeeded" },
      { companyId, agentId: engineerId, status: "failed", errorCode: "agent_paused" },
      { companyId, agentId: engineerId, status: "queued" },
    ]);

    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, db, { refreshIntervalMs: 0 });
    const engLabels = `company_id="${companyId}",company="Acme",role="engineer",agent="Engineer"`;
    const idleLabels = `company_id="${companyId}",company="Acme",role="cto",agent="Idle"`;

    const first = await registry.metrics();
    assertValidPrometheusExposition(first);
    // Backwards-compatible paperclip_runs_total still sums all 19 cancelled runs.
    expect(first).toContain(`paperclip_runs_total{${engLabels},status="cancelled"} 19`);
    expect(first).toContain(`paperclip_runs_total{${engLabels},status="succeeded"} 1`);
    expect(first).toContain(`paperclip_runs_total{${engLabels},status="failed"} 1`);
    // Classified cancellation counter partitions 19 = 12 operator_lifecycle + 7 dispatcher.
    expect(first).toContain(`paperclip_runs_cancelled_total{${engLabels},reason_class="operator_lifecycle"} 12`);
    expect(first).toContain(`paperclip_runs_cancelled_total{${engLabels},reason_class="dispatcher"} 7`);
    // Non-terminated agent with zero cancellations is zero-filled for both classes.
    expect(first).toContain(`paperclip_runs_cancelled_total{${idleLabels},reason_class="operator_lifecycle"} 0`);
    expect(first).toContain(`paperclip_runs_cancelled_total{${idleLabels},reason_class="dispatcher"} 0`);

    // Monotonicity: if a cancelled row transitions away, the exported counter holds at its high-water mark.
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, reopenedRunId));
    const afterReopen = await registry.metrics();
    assertValidPrometheusExposition(afterReopen);
    expect(afterReopen).toContain(`paperclip_runs_cancelled_total{${engLabels},reason_class="operator_lifecycle"} 12`);
    expect(afterReopen).toContain(`paperclip_runs_cancelled_total{${engLabels},reason_class="dispatcher"} 7`);
  });
});
