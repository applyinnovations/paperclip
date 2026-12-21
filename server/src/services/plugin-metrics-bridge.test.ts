import { describe, expect, it } from "vitest";
import {
  BRIDGE_DROPPED_METRIC_NAME,
  GITHUB_APPROVAL_GATE_PRS_METRIC,
  GITHUB_APPROVAL_GATE_PR_STATES,
  PluginMetricsBridge,
  sanitizeLabelKey,
  sanitizeMetricName,
} from "./plugin-metrics-bridge.js";

/** Strict Prometheus text exposition validator for tests. */
export function assertValidPrometheusExposition(body: string): void {
  const seenTypes = new Map<string, string>();
  const seenSamples = new Set<string>();
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("# TYPE ")) {
      const match = /^# TYPE ([a-zA-Z_:][a-zA-Z0-9_:]*) (counter|gauge|histogram|summary|untyped)$/.exec(line);
      expect(match, `invalid TYPE line: ${line}`).not.toBeNull();
      const [, name, kind] = match!;
      expect(seenTypes.has(name!), `duplicate # TYPE for ${name}`).toBe(false);
      seenTypes.set(name!, kind!);
      continue;
    }
    if (line.startsWith("#")) continue;
    const sample = /^([a-zA-Z_:][a-zA-Z0-9_:]*(?:\{[^}]*\})?) ([-+]?(?:\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|NaN|Nan|\+Inf|-Inf))$/.exec(line);
    expect(sample, `invalid sample line: ${line}`).not.toBeNull();
    const seriesKey = sample![1]!;
    expect(seenSamples.has(seriesKey), `duplicate sample series: ${seriesKey}`).toBe(false);
    seenSamples.add(seriesKey);
  }
}

describe("PluginMetricsBridge", () => {
  it("sanitizes metric names and label keys and strips internal directives", () => {
    expect(sanitizeMetricName("github.prs-open")).toBe("paperclip_plugin_github_prs_open");
    expect(sanitizeMetricName("paperclip_github_prs_open")).toBe("paperclip_github_prs_open");
    expect(sanitizeMetricName("   ")).toBeNull();

    expect(sanitizeLabelKey("_type")).toBeNull();
    expect(sanitizeLabelKey("_sink")).toBeNull();
    expect(sanitizeLabelKey("plugin_id")).toBeNull();
    expect(sanitizeLabelKey("repo-name")).toBe("repo_name");
  });

  it("records gauges, accumulates counters, and renders valid Prometheus exposition", () => {
    let clock = 1_000_000;
    const bridge = new PluginMetricsBridge({ now: () => clock });

    bridge.record("example.github", "paperclip_github_prs_open", 5, {
      repository: "acme/web",
      draft: "false",
      _sink: "prometheus",
    });
    bridge.record("example.github", "paperclip_github_prs_open", 7, {
      repository: "acme/web",
      draft: "false",
    });
    bridge.record("example.github", "paperclip_github_prs_merged_total", 1, {
      repository: "acme/web",
      _type: "counter",
    });
    bridge.record("example.github", "paperclip_github_prs_merged_total", 2, {
      repository: "acme/web",
      _type: "counter",
    });
    expect(bridge.record("example.github", "paperclip_github_prs_merged_total", -1, { _type: "counter" })).toBe(false);
    expect(bridge.record("example.github", "paperclip_github_prs_open", Number.NaN)).toBe(false);

    const out = bridge.renderPrometheus();
    assertValidPrometheusExposition(out);
    expect(out).toContain("# TYPE paperclip_github_prs_open gauge");
    expect(out).toContain('paperclip_github_prs_open{draft="false",plugin_id="example.github",repository="acme/web"} 7');
    expect(out).toContain("# TYPE paperclip_github_prs_merged_total counter");
    expect(out).toContain('paperclip_github_prs_merged_total{plugin_id="example.github",repository="acme/web"} 3');
    expect(out).not.toContain("_sink");
    expect(out).not.toContain("_type");
  });

  it.each([
    "paperclip_pending_connection_interactions",
    "paperclip_pending_connection_interactions_newest_created_timestamp_seconds",
    "paperclip_connection_requests_suppressed_total",
    "paperclip_connection_interaction_metrics_snapshot_timestamp_seconds",
    "paperclip_connection_interaction_metrics_refresh_failures_total",
  ])("reserves %s before registration", name => {
    expect(new PluginMetricsBridge().record("example.github", name, 1)).toBe(false);
  });

  it("rejects bridge-owned and server-reserved metric names without corrupting exposition", () => {
    const bridge = new PluginMetricsBridge({ maxSeriesPerPlugin: 1 });

    // Repro: plugin attempts to overwrite the bridge-owned dropped counter as a gauge.
    expect(bridge.record("example.github", BRIDGE_DROPPED_METRIC_NAME, 5)).toBe(false);
    // Plugin attempts to collide with built-in server lifecycle / process metrics.
    expect(bridge.record("example.github", "paperclip_runs_active", 99)).toBe(false);
    expect(bridge.record("example.github", "paperclip_agent_runs_queued", 12)).toBe(false);
    expect(bridge.record("example.github", "paperclip_issues_blocked_by_attention", 4)).toBe(false);
    expect(bridge.record("example.github", "paperclip_issues_open_age_seconds_quantile", 500)).toBe(false);
    expect(bridge.record("example.github", "paperclip_delivery_e2e_duration_seconds_quantile", 120)).toBe(false);
    expect(bridge.record("example.github", "paperclip_delivery_e2e_sample_count", 3)).toBe(false);
    expect(bridge.record("example.github", "paperclip_delivery_e2e_verify_count", 3)).toBe(false);
    expect(bridge.record("example.github", "paperclip_delivery_flow_efficiency_ratio", 0.5)).toBe(false);
    expect(bridge.record("example.github", "paperclip_delivery_flow_active_seconds_sum", 100)).toBe(false);
    expect(bridge.record("example.github", "paperclip_delivery_flow_wall_seconds_sum", 200)).toBe(false);
    expect(bridge.record("example.github", "paperclip_delivery_flow_issues_count", 4)).toBe(false);
    expect(bridge.record("example.github", "paperclip_delivery_board_wait_seconds_quantile", 90)).toBe(false);
    expect(bridge.record("example.github", "paperclip_delivery_board_wait_decisions_count", 2)).toBe(false);
    expect(bridge.record("example.github", "nodejs_array_buffers_bytes", 123)).toBe(false);
    // Normal metric fits into the 1-series budget; second normal metric hits the cap.
    expect(bridge.record("example.github", "paperclip_github_prs_open", 3, { repo: "a" })).toBe(true);
    expect(bridge.record("example.github", "paperclip_github_prs_open", 4, { repo: "b" })).toBe(false);

    const out = bridge.renderPrometheus();
    assertValidPrometheusExposition(out);
    expect(out.match(/# TYPE paperclip_plugin_metrics_dropped_total /g)?.length).toBe(1);
    expect(out).toContain('paperclip_plugin_metrics_dropped_total{plugin_id="example.github"} 16');
    expect(out).not.toContain("paperclip_runs_active");
    expect(out).not.toContain("paperclip_agent_runs_queued");
    expect(out).not.toContain("paperclip_issues_blocked_by_attention");
    expect(out).not.toContain("paperclip_issues_open_age_seconds_quantile");
    expect(out).not.toContain("paperclip_delivery_e2e_");
    expect(out).not.toContain("paperclip_delivery_flow_");
    expect(out).not.toContain("paperclip_delivery_board_wait_");
  });

  it("enforces one metric type per family across plugins", () => {
    const bridge = new PluginMetricsBridge();
    expect(bridge.record("plugin.a", "paperclip_custom_items", 10)).toBe(true);
    expect(bridge.record("plugin.b", "paperclip_custom_items", 1, { _type: "counter" })).toBe(false);

    const out = bridge.renderPrometheus();
    assertValidPrometheusExposition(out);
    expect(out.match(/# TYPE paperclip_custom_items /g)?.length).toBe(1);
    expect(out).toContain("# TYPE paperclip_custom_items gauge");
    expect(out).toContain('paperclip_plugin_metrics_dropped_total{plugin_id="plugin.b"} 1');
  });

  it("expires stale gauges after TTL while preserving counters and capping series cardinality", () => {
    let clock = 1_000_000;
    const bridge = new PluginMetricsBridge({
      now: () => clock,
      maxSeriesPerPlugin: 2,
      gaugeTtlMs: 60_000,
    });

    expect(bridge.record("example.github", "g1", 1, { repo: "a" })).toBe(true);
    expect(bridge.record("example.github", "c1", 1, { repo: "a", _type: "counter" })).toBe(true);
    expect(bridge.record("example.github", "g2", 2, { repo: "b" })).toBe(false);
    expect(bridge.renderPrometheus()).toContain('paperclip_plugin_metrics_dropped_total{plugin_id="example.github"} 1');

    clock += 61_000;
    expect(bridge.record("example.github", "g2", 2, { repo: "b" })).toBe(true);
    const out = bridge.renderPrometheus();
    assertValidPrometheusExposition(out);
    expect(out).not.toContain("paperclip_plugin_g1");
    expect(out).toContain('paperclip_plugin_g2{plugin_id="example.github",repo="b"} 2');
    expect(out).toContain('paperclip_plugin_c1{plugin_id="example.github",repo="a"} 1');
  });

  it("reclaims familyKinds metadata when ephemeral gauges expire so memory stays bounded", () => {
    let clock = 1_000;
    const bridge = new PluginMetricsBridge({
      now: () => clock,
      maxSeriesPerPlugin: 1,
      gaugeTtlMs: 1,
    });

    for (let i = 0; i < 500; i++) {
      expect(bridge.record("example.github", `ephemeral_gauge_${i}`, i)).toBe(true);
      expect(bridge.getTrackedFamilyCount()).toBeLessThanOrEqual(1);
      clock += 2;
    }

    // After advancing past TTL and rendering, zero samples and zero family metadata remain.
    expect(bridge.renderPrometheus()).toBe("");
    expect(bridge.getTrackedFamilyCount()).toBe(0);

    // An expired family name may subsequently be reused without stale type conflicts.
    expect(bridge.record("example.github", "ephemeral_gauge_0", 1, { _type: "counter" })).toBe(true);
    expect(bridge.getTrackedFamilyCount()).toBe(1);
  });

  it("keeps paperclip_github_approval_gate_prs bounded to company and allowlisted states", () => {
    const bridge = new PluginMetricsBridge();
    for (const [index, state] of GITHUB_APPROVAL_GATE_PR_STATES.entries()) {
      expect(
        bridge.record("example.github", GITHUB_APPROVAL_GATE_PRS_METRIC, index, {
          company: "Acme Corp",
          company_id: "c1",
          state,
          // High-cardinality tags must be stripped, never exported as labels.
          pr: "123",
          repository: "acme/web",
          user: "u1",
          _sink: "prometheus",
        }),
      ).toBe(true);
    }

    // Unknown or missing states and counter typing are rejected outright.
    expect(bridge.record("example.github", GITHUB_APPROVAL_GATE_PRS_METRIC, 1, { company: "Acme Corp", state: "pr-123" })).toBe(false);
    expect(bridge.record("example.github", GITHUB_APPROVAL_GATE_PRS_METRIC, 1, { company: "Acme Corp" })).toBe(false);
    expect(
      bridge.record("example.github", GITHUB_APPROVAL_GATE_PRS_METRIC, 1, { company: "Acme Corp", state: "ready_for_board", _type: "counter" }),
    ).toBe(false);

    const body = bridge.renderPrometheus();
    assertValidPrometheusExposition(body);
    expect(body).toContain(`# TYPE ${GITHUB_APPROVAL_GATE_PRS_METRIC} gauge`);
    expect(body).toContain(
      'paperclip_github_approval_gate_prs{company="Acme Corp",company_id="c1",plugin_id="example.github",state="ready_for_board"} 0',
    );
    expect(body).toContain(
      'paperclip_github_approval_gate_prs{company="Acme Corp",company_id="c1",plugin_id="example.github",state="approved_awaiting_merge"} 5',
    );
    expect(body).not.toMatch(/repository=|pr=|user=|pr-123/);
    const series = body.split("\n").filter((line) => line.startsWith(`${GITHUB_APPROVAL_GATE_PRS_METRIC}{`));
    expect(series).toHaveLength(GITHUB_APPROVAL_GATE_PR_STATES.length);
    expect(body).toContain(`${BRIDGE_DROPPED_METRIC_NAME}{plugin_id="example.github"} 3`);
  });

  it("rejects plugin attempts to emit server-owned approval families", () => {
    const bridge = new PluginMetricsBridge();
    for (const name of [
      "paperclip_approvals_pending",
      "paperclip_approvals_oldest_waiting_seconds",
      "paperclip_approvals_decisions_total",
      "paperclip_approvals_wait_duration_seconds_bucket",
    ]) {
      expect(bridge.record("example.github", name, 1, { company: "spoof" })).toBe(false);
    }
    expect(bridge.renderPrometheus()).not.toContain("paperclip_approvals_");
  });
});
