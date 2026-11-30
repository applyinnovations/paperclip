import { describe, expect, it } from "vitest";
import { PluginMetricsBridge, sanitizeLabelKey, sanitizeMetricName } from "./plugin-metrics-bridge.js";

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
    // Negative counter increment and non-finite values are rejected.
    expect(bridge.record("example.github", "paperclip_github_prs_merged_total", -1, { _type: "counter" })).toBe(false);
    expect(bridge.record("example.github", "paperclip_github_prs_open", Number.NaN)).toBe(false);

    const out = bridge.renderPrometheus();
    expect(out).toContain("# TYPE paperclip_github_prs_open gauge");
    expect(out).toContain('paperclip_github_prs_open{draft="false",plugin_id="example.github",repository="acme/web"} 7');
    expect(out).toContain("# TYPE paperclip_github_prs_merged_total counter");
    expect(out).toContain('paperclip_github_prs_merged_total{plugin_id="example.github",repository="acme/web"} 3');
    expect(out).not.toContain("_sink");
    expect(out).not.toContain("_type");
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
    // Bucket full: third series is dropped and counted.
    expect(bridge.record("example.github", "g2", 2, { repo: "b" })).toBe(false);
    expect(bridge.renderPrometheus()).toContain('paperclip_plugin_metrics_dropped_total{plugin_id="example.github"} 1');

    // Advance past gauge TTL: g1 expires, freeing capacity for g2, while counter c1 stays.
    clock += 61_000;
    expect(bridge.record("example.github", "g2", 2, { repo: "b" })).toBe(true);
    const out = bridge.renderPrometheus();
    expect(out).not.toContain("paperclip_plugin_g1");
    expect(out).toContain('paperclip_plugin_g2{plugin_id="example.github",repo="b"} 2');
    expect(out).toContain('paperclip_plugin_c1{plugin_id="example.github",repo="a"} 1');
  });
});
