import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { Registry } from "@prometheus-io/client";
import {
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
};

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

    // Verify queryDeliveryLifecycleSnapshot wires all five SQL queries including ISSUE_THROUGHPUT_QUERY.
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
    expect(fakeDb.execute).toHaveBeenCalledTimes(5);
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
});
