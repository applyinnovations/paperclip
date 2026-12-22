import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  createProcessMetricsRegistry,
  processMetricsConfigFromEnv,
  readProcRssBytes,
  startProcessMetricsServer,
} from "./process-metrics.js";
import { recordNativeExportFallback } from "./services/workspace-recovery-metrics.js";
import { setOidcProviderReady } from "./auth/oidc-status.js";
import {
  environmentProviderWaitReason,
  recordEnvironmentProviderWait,
  resetEnvironmentProviderWaitCounts,
} from "./services/environment-provider-wait-metrics.js";
import {
  ENVIRONMENT_ACQUIRE_DURATION_BUCKETS,
  recordEnvironmentAcquireDuration,
  resetEnvironmentAcquireMetricsForTest,
} from "./services/environment-acquire-metrics.js";

describe("process metrics", () => {
  it("counts native export fallback attempts with only the outcome label", async () => {
    const registry = createProcessMetricsRegistry();
    recordNativeExportFallback({ runId: "run", actionId: "action" }, "native_workspace_sync_out_retry_exhausted", "continued");
    expect(await registry.metrics()).toContain('paperclip_workspace_recovery_native_export_fallback_total{outcome="continued"} 1');
  });

  it("is off unless PAPERCLIP_METRICS_PORT is set", () => {
    expect(processMetricsConfigFromEnv({})).toBeNull();
    expect(processMetricsConfigFromEnv({ PAPERCLIP_METRICS_PORT: "9464" })).toEqual({ port: 9464, host: "0.0.0.0" });
    expect(processMetricsConfigFromEnv({ PAPERCLIP_METRICS_PORT: "9464", PAPERCLIP_METRICS_HOST: "127.0.0.1" }))
      .toEqual({ port: 9464, host: "127.0.0.1" });
    expect(() => processMetricsConfigFromEnv({ PAPERCLIP_METRICS_PORT: "nope" })).toThrow(/PAPERCLIP_METRICS_PORT/);
    expect(() => processMetricsConfigFromEnv({ PAPERCLIP_METRICS_PORT: "70000" })).toThrow(/PAPERCLIP_METRICS_PORT/);
  });

  it("exports Node memory, plugin worker RSS and transfer limiter metrics", async () => {
    const registry = createProcessMetricsRegistry({
      pluginWorkers: () => [
        { pluginId: "kubernetes", pid: 101 },
        { pluginId: "stopped", pid: null },
        { pluginId: "exited", pid: 103 },
      ],
      readProcessRssBytes: async (pid) => (pid === 101 ? 256 * 1024 * 1024 : null),
      sandboxTransfers: () => ({ concurrency: 4, active: 3, queued: 9 }),
    });
    const text = await registry.metrics();

    for (const name of [
      "process_resident_memory_bytes",
      "nodejs_heap_size_used_bytes",
      "nodejs_heap_size_total_bytes",
      "nodejs_external_memory_bytes",
      "nodejs_eventloop_lag_seconds",
      "nodejs_array_buffers_bytes",
    ]) {
      expect(text).toMatch(new RegExp(`^${name} \\d`, "m"));
    }
    expect(text).toContain(`paperclip_plugin_worker_resident_memory_bytes{plugin_id="kubernetes"} ${256 * 1024 * 1024}`);
    expect(text).not.toContain('plugin_id="stopped"');
    expect(text).not.toContain('plugin_id="exited"');
    expect(text).toMatch(/^paperclip_sandbox_transfers_active 3$/m);
    expect(text).toMatch(/^paperclip_sandbox_transfers_queued 9$/m);
    expect(text).toMatch(/^paperclip_sandbox_transfers_limit 4$/m);
  });

  it("exports OIDC provider readiness only when OIDC is configured", async () => {
    const registry = createProcessMetricsRegistry();
    try {
      setOidcProviderReady(null);
      expect(await registry.metrics()).not.toMatch(/^paperclip_auth_oidc_ready\{/m);
      setOidcProviderReady({ providerId: "team", ready: false });
      expect(await registry.metrics()).toMatch(/^paperclip_auth_oidc_ready\{provider_id="team"\} 0$/m);
      setOidcProviderReady({ providerId: "team", ready: true });
      expect(await registry.metrics()).toMatch(/^paperclip_auth_oidc_ready\{provider_id="team"\} 1$/m);
    } finally {
      setOidcProviderReady(null);
    }
  });

  it("exports each running worker's self-reported memory pools", async () => {
    const memory = { rss: 500, heapTotal: 400, heapUsed: 300, external: 200, arrayBuffers: 100 };
    const registry = createProcessMetricsRegistry({
      pluginWorkers: () => [
        { pluginId: "mac-lanes", pid: 101, memory },
        { pluginId: "no-sample", pid: 102, memory: null },
        { pluginId: "stopped", pid: null, memory },
      ],
      readProcessRssBytes: async () => null,
    });
    const text = await registry.metrics();
    for (const [pool, value] of [["rss", 500], ["heap_total", 400], ["heap_used", 300], ["external", 200], ["array_buffers", 100]]) {
      expect(text).toContain(`paperclip_plugin_worker_memory_bytes{plugin_id="mac-lanes",pool="${pool}"} ${value}`);
    }
    expect(text).not.toContain('plugin_id="no-sample"');
    expect(text).not.toContain('plugin_id="stopped"');
  });

  it("counts environment provider waits by outcome and closed reason, across scrapes", async () => {
    resetEnvironmentProviderWaitCounts();
    const registry = createProcessMetricsRegistry();
    expect(await registry.metrics()).not.toMatch(/^paperclip_environment_provider_unavailable_total\{/m);
    const refused = environmentProviderWaitReason({ httpStatus: null, errorCode: "ECONNREFUSED" });
    recordEnvironmentProviderWait("requeued", refused);
    recordEnvironmentProviderWait("requeued", refused);
    recordEnvironmentProviderWait("exhausted", environmentProviderWaitReason({ httpStatus: 503, errorCode: null }));
    const first = await registry.metrics();
    expect(first).toContain('paperclip_environment_provider_unavailable_total{outcome="requeued",reason="ECONNREFUSED"} 2');
    expect(first).toContain('paperclip_environment_provider_unavailable_total{outcome="exhausted",reason="http_503"} 1');
    recordEnvironmentProviderWait("requeued", refused);
    // A scrape reports the running total, never a delta.
    expect(await registry.metrics()).toContain('paperclip_environment_provider_unavailable_total{outcome="requeued",reason="ECONNREFUSED"} 3');
    expect(environmentProviderWaitReason({ httpStatus: null, errorCode: "free text" })).toBe("unknown");
    resetEnvironmentProviderWaitCounts();
  });

  it("exports environment acquire duration histogram by bounded provider and outcome across scrapes", async () => {
    resetEnvironmentAcquireMetricsForTest();
    const registry = createProcessMetricsRegistry();
    try {
      const initial = await registry.metrics();
      expect(initial).toContain("# TYPE paperclip_environment_acquire_duration_seconds histogram");
      expect(initial).not.toMatch(/^paperclip_environment_acquire_duration_seconds_count\{/m);

      recordEnvironmentAcquireDuration("kubernetes", "succeeded", 1.25);
      recordEnvironmentAcquireDuration("kubernetes", "succeeded", 42);
      recordEnvironmentAcquireDuration("kubernetes", "timeout", 310);
      recordEnvironmentAcquireDuration("mac-lanes", "failed", 0.4);

      const first = await registry.metrics();
      expect(first).toContain('paperclip_environment_acquire_duration_seconds_count{provider="kubernetes",outcome="succeeded"} 2');
      expect(first).toContain('paperclip_environment_acquire_duration_seconds_sum{provider="kubernetes",outcome="succeeded"} 43.25');
      expect(first).toContain('paperclip_environment_acquire_duration_seconds_bucket{le="2",provider="kubernetes",outcome="succeeded"} 1');
      expect(first).toContain('paperclip_environment_acquire_duration_seconds_bucket{le="45",provider="kubernetes",outcome="succeeded"} 2');
      expect(first).toContain('paperclip_environment_acquire_duration_seconds_count{provider="kubernetes",outcome="timeout"} 1');
      expect(first).toContain('paperclip_environment_acquire_duration_seconds_bucket{le="300",provider="kubernetes",outcome="timeout"} 0');
      expect(first).toContain('paperclip_environment_acquire_duration_seconds_bucket{le="+Inf",provider="kubernetes",outcome="timeout"} 1');
      expect(first).toContain('paperclip_environment_acquire_duration_seconds_count{provider="mac-lanes",outcome="failed"} 1');
      for (const bound of ENVIRONMENT_ACQUIRE_DURATION_BUCKETS) {
        expect(first).toContain(`paperclip_environment_acquire_duration_seconds_bucket{le="${bound}",provider="kubernetes",outcome="succeeded"}`);
      }

      // Subsequent scrapes report cumulative histogram totals, not deltas.
      recordEnvironmentAcquireDuration("kubernetes", "succeeded", 0.25);
      const second = await registry.metrics();
      expect(second).toContain('paperclip_environment_acquire_duration_seconds_count{provider="kubernetes",outcome="succeeded"} 3');
      expect(second).toContain('paperclip_environment_acquire_duration_seconds_sum{provider="kubernetes",outcome="succeeded"} 43.5');
    } finally {
      resetEnvironmentAcquireMetricsForTest();
    }
  });

  it("exports each installed plugin's status and marks bundled plugins", async () => {
    let rows = [
      { pluginKey: "example.github", status: "upgrade_pending" },
      { pluginKey: "paperclip.kubernetes-sandbox-provider", status: "ready" },
      { pluginKey: "acme.widget", status: "ready" },
    ];
    let fail = false;
    const registry = createProcessMetricsRegistry({
      pluginStatuses: async () => {
        if (fail) throw new Error("db down");
        return rows;
      },
      bundledPluginKeys: () => ["example.github", "paperclip.kubernetes-sandbox-provider"],
    });
    let text = await registry.metrics();
    expect(text).toContain('paperclip_plugin_status{plugin_key="example.github",status="upgrade_pending",bundled="true"} 1');
    expect(text).toContain('paperclip_plugin_status{plugin_key="paperclip.kubernetes-sandbox-provider",status="ready",bundled="true"} 1');
    expect(text).toContain('paperclip_plugin_status{plugin_key="acme.widget",status="ready",bundled="false"} 1');

    // An operator approval moves the plugin to ready; the pending series goes away.
    rows = [{ pluginKey: "example.github", status: "ready" }];
    text = await registry.metrics();
    expect(text).toContain('paperclip_plugin_status{plugin_key="example.github",status="ready",bundled="true"} 1');
    expect(text).not.toContain('status="upgrade_pending"');
    expect(text).not.toContain('plugin_key="acme.widget"');

    // A failed registry read keeps the last values and does not fail the scrape.
    fail = true;
    text = await registry.metrics();
    expect(text).toContain('paperclip_plugin_status{plugin_key="example.github",status="ready",bundled="true"} 1');
  });

  it("exports plugin job scheduler liveness and per-job timestamps", async () => {
    const started = "2026-12-02T00:00:00.000Z", succeeded = "2026-12-02T00:00:05.000Z";
    const registry = createProcessMetricsRegistry({
      pluginJobScheduler: () => ({
        running: true, activeJobCount: 1, activeJobIds: ["j1"], tickCount: 42,
        lastTickAt: "2026-12-02T00:01:00.000Z", lastTickCompletedAt: null,
        tickFailureCount: 2, tickTimeoutCount: 1,
        jobs: [
          { jobId: "j1", pluginId: "github", jobKey: "reconcile", lastStartedAt: started, lastFinishedAt: succeeded, lastSucceededAt: succeeded },
          { jobId: "j2", pluginId: "github", jobKey: "intake-wakes", lastStartedAt: started, lastFinishedAt: null, lastSucceededAt: null },
        ],
      }),
    });
    const text = await registry.metrics();
    expect(text).toMatch(/^paperclip_plugin_job_scheduler_running 1$/m);
    expect(text).toMatch(/^paperclip_plugin_job_scheduler_last_tick_timestamp_seconds 1796169660$/m);
    expect(text).toMatch(/^paperclip_plugin_job_scheduler_last_tick_completed_timestamp_seconds 0$/m);
    expect(text).toMatch(/^paperclip_plugin_job_scheduler_active_jobs 1$/m);
    expect(text).toMatch(/^paperclip_plugin_job_scheduler_ticks_total 42$/m);
    expect(text).toMatch(/^paperclip_plugin_job_scheduler_tick_failures_total 2$/m);
    expect(text).toMatch(/^paperclip_plugin_job_scheduler_tick_timeouts_total 1$/m);
    expect(text).toContain('paperclip_plugin_job_last_started_timestamp_seconds{plugin_id="github",job_key="reconcile"} 1796169600');
    expect(text).toContain('paperclip_plugin_job_last_succeeded_timestamp_seconds{plugin_id="github",job_key="reconcile"} 1796169605');
    expect(text).toContain('paperclip_plugin_job_last_started_timestamp_seconds{plugin_id="github",job_key="intake-wakes"} 1796169600');
    expect(text).not.toContain('paperclip_plugin_job_last_succeeded_timestamp_seconds{plugin_id="github",job_key="intake-wakes"}');
  });

  it("reports zero scheduler liveness and no job series before the scheduler starts", async () => {
    const text = await createProcessMetricsRegistry({ pluginJobScheduler: () => null }).metrics();
    expect(text).toMatch(/^paperclip_plugin_job_scheduler_running 0$/m);
    expect(text).toMatch(/^paperclip_plugin_job_scheduler_last_tick_timestamp_seconds 0$/m);
    expect(text).not.toMatch(/^paperclip_plugin_job_last_\w+\{/m);
  });

  it.runIf(process.platform === "linux")("reads this process's RSS from /proc", async () => {
    const rss = await readProcRssBytes(process.pid);
    expect(rss).toBeGreaterThan(0);
    expect(await readProcRssBytes(2 ** 22 + 12_345)).toBeNull();
  });

  it("serves /metrics on its own listener and nothing else", async () => {
    const server = await startProcessMetricsServer({
      config: { port: 0, host: "127.0.0.1" },
      sources: { sandboxTransfers: () => ({ concurrency: 2, active: 1, queued: 0 }) },
    });
    try {
      const { port } = server.address() as AddressInfo;
      const metrics = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(metrics.status).toBe(200);
      expect(metrics.headers.get("content-type")).toContain("text/plain");
      expect(await metrics.text()).toMatch(/^paperclip_sandbox_transfers_active 1$/m);

      expect((await fetch(`http://127.0.0.1:${port}/api/health`)).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${port}/metrics`, { method: "POST" })).status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
