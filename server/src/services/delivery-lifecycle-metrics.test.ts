import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { Registry } from "@prometheus-io/client";
import { registerDeliveryLifecycleMetrics, type DeliveryLifecycleSnapshot } from "./delivery-lifecycle-metrics.js";
import { startProcessMetricsServer } from "../process-metrics.js";
import { PluginMetricsBridge } from "./plugin-metrics-bridge.js";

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
};

describe("delivery lifecycle metrics", () => {
  it("exports issue phases, assignee queues, and run totals with caching", async () => {
    let clock = 10_000;
    const loadSnapshot = vi.fn(async () => SAMPLE_SNAPSHOT);
    const registry = new Registry();
    registerDeliveryLifecycleMetrics(registry, null, {
      refreshIntervalMs: 30_000,
      now: () => clock,
      loadSnapshot,
    });

    const first = await registry.metrics();
    expect(loadSnapshot).toHaveBeenCalledTimes(1);
    expect(first).toContain('paperclip_issues_by_phase{company_id="c1",company="Acme Corp",project="web",status="in_review",stage_type="review"} 12');
    expect(first).toContain('paperclip_issues_oldest_open_age_seconds{company_id="c1",company="Acme Corp",project="web",status="in_review",stage_type="review"} 7200');
    expect(first).toContain('paperclip_issues_created_total{company_id="c1",company="Acme Corp",project="web"} 52');
    expect(first).toContain('paperclip_issues_completed_total{company_id="c1",company="Acme Corp",project="web"} 40');
    expect(first).toContain('paperclip_issues_open_by_assignee{company_id="c1",company="Acme Corp",role="general",assignee="Code Reviewer",status="in_review"} 12');
    expect(first).toContain('paperclip_runs_active{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="running"} 2');
    expect(first).not.toContain('paperclip_runs_active{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="succeeded"}');
    expect(first).toContain('paperclip_runs_total{company_id="c1",company="Acme Corp",role="general",agent="Code Reviewer",status="succeeded"} 55');

    // Second scrape within refresh interval hits cache.
    clock += 5_000;
    await registry.metrics();
    expect(loadSnapshot).toHaveBeenCalledTimes(1);

    // After interval elapses, reloads once.
    clock += 30_000;
    await registry.metrics();
    expect(loadSnapshot).toHaveBeenCalledTimes(2);
  });

  it("serves both delivery lifecycle metrics and bridged plugin metrics on /metrics", async () => {
    const bridge = new PluginMetricsBridge();
    bridge.record("example.github", "paperclip_github_prs_open", 9, { repository: "acme/web", draft: "false" });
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
      expect(body).toContain('paperclip_issues_by_phase{company_id="c1",company="Acme Corp",project="web",status="in_review",stage_type="review"} 12');
      expect(body).toContain('paperclip_github_prs_open{draft="false",plugin_id="example.github",repository="acme/web"} 9');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
