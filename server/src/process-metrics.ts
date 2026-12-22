/**
 * Opt-in Prometheus endpoint for the server's own process metrics.
 *
 * Set `PAPERCLIP_METRICS_PORT` to serve `GET /metrics` on a separate listener
 * (host `PAPERCLIP_METRICS_HOST`, default `0.0.0.0`). It is a separate port so
 * the scrape target never goes through the app's ingress, auth, or request
 * logging. With the port unset nothing listens and nothing is collected.
 *
 * What it exports, and why:
 * - Node default metrics (heap used/total, external, RSS, event-loop lag, GC,
 *   handles), so a memory step can be told apart as heap or off-heap.
 * - `nodejs_array_buffers_bytes`, the share of external memory held by
 *   `ArrayBuffer`s and `Buffer`s, where streamed transfer data shows up.
 * - `paperclip_plugin_worker_resident_memory_bytes`, the RSS of each plugin
 *   worker child process. Sandbox providers run transfers in those workers, so
 *   their memory counts against the container but not this process's RSS.
 * - `paperclip_plugin_worker_memory_bytes`, each running worker's own last
 *   `process.memoryUsage()` sample by `pool` (rss, heap_total, heap_used,
 *   external, array_buffers), so a growing worker shows which pool grows
 *   (APP-2077; the V8 heap cap does not bound external or array buffers).
 * - `paperclip_workspace_source_quarantine_persistent`, the sweep count by
 *   key and reason after three quarantined sweeps, until the next successful claim.
 * - `paperclip_sandbox_transfers_*`, the transfer limiter's active and queued
 *   counts and its cap.
 * - `paperclip_environment_acquire_duration_seconds`, duration in seconds of
 *   environment lease acquisition attempts by bounded `provider` and `outcome`
 *   (`succeeded`/`timeout`/`failed`), so p95 cold-start latency approaching the
 *   host RPC deadline is alertable before timeouts occur.
 * - `paperclip_environment_provider_unavailable_total`, environment provider
 *   refusals before any agent work, by outcome (`requeued`/`exhausted`) and a
 *   closed reason, so a provider outage (such as a Kubernetes API server
 *   restart) is visible and alertable while it lasts.
 * - `paperclip_plugin_status`, 1 for each installed plugin labelled by its key,
 *   its registry status and whether it ships as a bundled plugin. A bundled
 *   plugin held in `upgrade_pending` after a deploy has no worker, jobs or
 *   webhook route until an operator approves it (APP-1641), so this is what
 *   alerting watches.
 * - `paperclip_plugin_job_scheduler_*` and `paperclip_plugin_job_last_*`, the
 *   plugin job scheduler's tick liveness and each job's last start, finish and
 *   success in this process, so an alert can catch a scheduler that stopped
 *   dispatching instead of only one plugin's own gauges going stale.
 * - `paperclip_plugin_webhook_failures_total`, plugin webhook deliveries
 *   answered 502, by plugin, endpoint and reason (rpc_timeout, worker_error...).
 * - `paperclip_run_mcp_unavailable_total`, run-MCP servers found unavailable
 *   when a run started, by server name and reason (APP-2382).
 * - `paperclip_run_sandbox_endpoint_unreachable_total`, runs failed with
 *   `runtime_endpoint_unreachable` because sandbox endpoints were unreachable
 *   or could not be probed before agent start, by `endpoint_check` (APP-3731).
 * - `paperclip_build_info{commit,version,bootstrap_status,hosted_google_ai_login_supported}`,
 *   always 1, the non-secret build metadata `/api/health` reports, for
 *   release verifiers that cannot reach it (APP-6426, `build-info.ts`).
 * - `paperclip_auth_oidc_ready{provider_id}`, 1 when the configured OIDC provider is
 *   registered and 0 while discovery keeps failing (the server starts anyway
 *   and retries), so alerting catches a provider that stays down.
 * - `paperclip_ai_owner_report_*`, informational status-line observations from
 *   the connection owner, with the same bounded labels as quota readings.
 * - `paperclip_ai_usage_*`, unified AI provider quota utilization, reset time,
 *   freshness, check failure counts/state, and burn-rate projections labelled
 *   by `provider`, opaque `account_id` (never email), `company_slug`, and
 *   `window_id` (APP-6361).
 *
 * Process metrics avoid PII (no emails, user names, or issue titles); delivery
 * lifecycle and AI usage metrics carry low-cardinality company identifiers
 * (`company`/`company_slug`) and opaque account IDs.
 */
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { plugins, type Db } from "@paperclipai/db";
import { ne } from "drizzle-orm";
import { receiptRetentionDeleted } from "./services/run-usage-receipt-retention.js";
import { Counter, Gauge, Registry, collectDefaultMetrics } from "@prometheus-io/client";
import { persistentWorkspaceSourceQuarantines, workspaceSourceGateStats } from "./services/workspace-source-lock.js";
import { environmentProviderWaitCounts } from "./services/environment-provider-wait-metrics.js";
import { registerEnvironmentAcquireMetrics } from "./services/environment-acquire-metrics.js";
import { getSandboxTransferLimiter, type SandboxTransferLimiterSnapshot } from "./services/sandbox-transfer-limiter.js";
import { registerBlockerAttentionMetrics, type BlockerAttentionMetricsOptions } from "./services/blocker-attention-metrics.js";
import { registerConnectionInteractionMetrics } from "./services/connection-interaction-metrics.js";
import { registerDeliveryLifecycleMetrics, type DeliveryLifecycleMetricsOptions } from "./services/delivery-lifecycle-metrics.js";
import type { PluginMetricsBridge } from "./services/plugin-metrics-bridge.js";
import type { SchedulerDiagnostics } from "./services/plugin-job-scheduler.js";
import { registerPluginWebhookDeliveryRetentionMetrics } from "./services/plugin-webhook-delivery-retention.js";
import { registerPluginWebhookFailureMetrics } from "./services/plugin-webhook-failures.js";
import { registerRunMcpUnavailableMetrics } from "./services/run-mcp-availability.js";
import { nativeExportFallbackTotal } from "./services/workspace-recovery-metrics.js";
import { registerWorkspaceSourceRecoveryMetrics } from "./services/recovery/workspace-source-transient.js";
import { registerSandboxEndpointUnreachableMetrics } from "./services/sandbox-endpoint-unreachable.js";
import { registerAuthOidcMetrics } from "./auth/oidc-status.js";
import { registerBuildInfoMetrics, type BuildInfoSource } from "./build-info.js";
import { registerOwnerReportMetrics } from "./services/ai-owner-report.js";
import { registerAiUsageMetrics } from "./services/ai-usage-metrics.js";
import type { AiUsageStore } from "./services/ai-usage-store.js";

export interface PluginWorkerProcessInfo {
  pluginId: string;
  pid: number | null;
  /** The worker's last self-reported `process.memoryUsage()`, in bytes. */
  memory?: {
    rss: number;
    heapTotal: number;
    heapUsed: number;
    external: number;
    arrayBuffers: number;
  } | null;
}

export interface ProcessMetricsSources {
  pluginWorkers?: () => readonly PluginWorkerProcessInfo[];
  sandboxTransfers?: () => SandboxTransferLimiterSnapshot;
  /** Reads a process's resident set size in bytes, or null when it is gone. */
  readProcessRssBytes?: (pid: number) => Promise<number | null>;
  /** Optional database for cached issue/run lifecycle phase metrics. */
  db?: Db | null;
  blockerAttention?: BlockerAttentionMetricsOptions;
  deliveryLifecycle?: DeliveryLifecycleMetricsOptions;
  /** Optional bridge exposing plugin-written Prometheus gauges and counters. */
  pluginMetrics?: PluginMetricsBridge | null;
  /** Reads every installed plugin's key and registry status. */
  pluginStatuses?: () => Promise<readonly PluginStatusInfo[]>;
  /** Plugin keys this instance ships as bundled plugins. */
  bundledPluginKeys?: () => readonly string[];
  /** Diagnostics of the started plugin job scheduler, or null before it starts. */
  pluginJobScheduler?: () => SchedulerDiagnostics | null;
  /** Optional override for the unified AI usage store (defaults to the process-wide store). */
  aiUsageStore?: AiUsageStore;
  /** Deployment settings for `paperclip_build_info`; omitted means no series. */
  buildInfo?: BuildInfoSource;
}

export interface PluginStatusInfo {
  pluginKey: string;
  status: string;
}

/** Installed plugins' statuses from the registry table (excludes uninstalled rows). */
export async function readPluginStatuses(db: Db): Promise<PluginStatusInfo[]> {
  return db
    .select({ pluginKey: plugins.pluginKey, status: plugins.status })
    .from(plugins)
    .where(ne(plugins.status, "uninstalled"));
}

export interface ProcessMetricsServerConfig {
  port: number;
  host: string;
}

export function processMetricsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ProcessMetricsServerConfig | null {
  const raw = env.PAPERCLIP_METRICS_PORT?.trim();
  if (!raw) return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`PAPERCLIP_METRICS_PORT must be a TCP port number, got "${raw}"`);
  }
  return { port, host: env.PAPERCLIP_METRICS_HOST?.trim() || "0.0.0.0" };
}

/** Linux only: `VmRSS` from `/proc/<pid>/status`. */
export async function readProcRssBytes(pid: number): Promise<number | null> {
  try {
    const status = await readFile(`/proc/${pid}/status`, "utf8");
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    return match ? Number(match[1]) * 1024 : null;
  } catch {
    return null;
  }
}

export function createProcessMetricsRegistry(sources: ProcessMetricsSources = {}): Registry {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });

  new Gauge({
    name: "nodejs_array_buffers_bytes",
    help: "Memory allocated for ArrayBuffers and SharedArrayBuffers, including Node.js Buffers, in bytes.",
    registers: [registry],
    collect() {
      this.set(process.memoryUsage().arrayBuffers);
    },
  });

  const db = sources.db;
  if (db) {
    for (const [name, field, help] of [
      ["paperclip_workspace_source_gate_age_seconds", "ageSeconds", "Age of the current in-process gate for each workspace source."],
      ["paperclip_workspace_source_lock_waiters", "waiters", "Acquisitions queued at each in-process workspace source gate."],
    ] as const) {
      new Gauge({
        name, help, labelNames: ["key"], registers: [registry],
        collect() {
          this.reset();
          for (const gate of workspaceSourceGateStats(db)) this.set({ key: gate.key }, gate[field]);
        },
      });
    }
    new Gauge({
      name: "paperclip_workspace_source_quarantine_persistent",
      help: "Sweeps observing a quarantined workspace source since its last successful claim (at least three).",
      labelNames: ["key", "reason"],
      registers: [registry],
      collect() {
        this.reset();
        for (const { key, reason, sweeps } of persistentWorkspaceSourceQuarantines(db)) {
          this.set({ key, reason }, sweeps);
        }
      },
    });
  }

  const readRss = sources.readProcessRssBytes ?? readProcRssBytes;
  const pluginWorkers = sources.pluginWorkers;
  if (pluginWorkers) {
    new Gauge({
      name: "paperclip_plugin_worker_resident_memory_bytes",
      help: "Resident set size of each running plugin worker child process, in bytes.",
      labelNames: ["plugin_id"],
      registers: [registry],
      async collect() {
        this.reset();
        await Promise.all(pluginWorkers().map(async (worker) => {
          if (worker.pid === null) return;
          const rss = await readRss(worker.pid);
          if (rss !== null) this.set({ plugin_id: worker.pluginId }, rss);
        }));
      },
    });
    new Gauge({
      name: "paperclip_plugin_worker_memory_bytes",
      help: "Each running plugin worker's last self-reported process.memoryUsage(), in bytes, by pool.",
      labelNames: ["plugin_id", "pool"],
      registers: [registry],
      collect() {
        this.reset();
        for (const worker of pluginWorkers()) {
          const m = worker.memory;
          if (worker.pid === null || !m) continue;
          const pools = {
            rss: m.rss,
            heap_total: m.heapTotal,
            heap_used: m.heapUsed,
            external: m.external,
            array_buffers: m.arrayBuffers,
          };
          for (const [pool, value] of Object.entries(pools)) this.set({ plugin_id: worker.pluginId, pool }, value);
        }
      },
    });
  }

  const pluginStatuses = sources.pluginStatuses;
  if (pluginStatuses) {
    const bundledPluginKeys = sources.bundledPluginKeys ?? (() => []);
    new Gauge({
      name: "paperclip_plugin_status",
      help: "1 for each installed plugin, labelled by plugin key, registry status and whether it is a bundled plugin.",
      labelNames: ["plugin_key", "status", "bundled"],
      registers: [registry],
      async collect() {
        // A failed read keeps the previous values rather than failing the
        // whole scrape (or blanking the series an alert is watching).
        let rows: readonly PluginStatusInfo[];
        try {
          rows = await pluginStatuses();
        } catch {
          return;
        }
        const bundled = new Set(bundledPluginKeys());
        this.reset();
        for (const row of rows) {
          this.set({ plugin_key: row.pluginKey, status: row.status, bundled: bundled.has(row.pluginKey) ? "true" : "false" }, 1);
        }
      },
    });
  }

  const transfers = sources.sandboxTransfers;
  if (transfers) {
    const gauge = (name: string, help: string, pick: (snapshot: SandboxTransferLimiterSnapshot) => number) =>
      new Gauge({
        name,
        help,
        registers: [registry],
        collect() {
          this.set(pick(transfers()));
        },
      });
    gauge("paperclip_sandbox_transfers_active", "Native sandbox file transfers running now.", (s) => s.active);
    gauge("paperclip_sandbox_transfers_queued", "Native sandbox file transfers waiting for a slot.", (s) => s.queued);
    gauge("paperclip_sandbox_transfers_limit", "Maximum native sandbox file transfers that run at once.", (s) => s.concurrency);
  }

  new Counter({
    name: "paperclip_run_usage_receipt_retention_deleted_total",
    help: "Run usage receipts deleted by live retention sweeps.",
    labelNames: ["tier"],
    registers: [registry],
    collect() {
      this.reset();
      for (const tier of ["A", "B"] as const) this.inc({ tier }, receiptRetentionDeleted(tier));
    },
  });

  new Counter({
    name: "paperclip_environment_provider_unavailable_total",
    help: "Environment provider and database unavailability refusals before any agent work started, by retry outcome and closed reason.",
    labelNames: ["outcome", "reason"],
    registers: [registry],
    collect() {
      this.reset();
      for (const entry of environmentProviderWaitCounts()) {
        this.inc({ outcome: entry.outcome, reason: entry.reason }, entry.count);
      }
    },
  });

  registerEnvironmentAcquireMetrics(registry);
  if (sources.pluginJobScheduler) registerPluginJobSchedulerMetrics(registry, sources.pluginJobScheduler);
  registerPluginWebhookFailureMetrics(registry);
  registerPluginWebhookDeliveryRetentionMetrics(registry);
  registerRunMcpUnavailableMetrics(registry);
  registerWorkspaceSourceRecoveryMetrics(registry);
  registerSandboxEndpointUnreachableMetrics(registry);
  registry.registerMetric(nativeExportFallbackTotal);
  registerAuthOidcMetrics(registry);
  if (sources.buildInfo) registerBuildInfoMetrics(registry, sources.buildInfo);
  registerAiUsageMetrics(registry, sources.aiUsageStore);
  if (db) {
    registerOwnerReportMetrics(registry, db);
    registerConnectionInteractionMetrics(registry, db);
  }

  registerBlockerAttentionMetrics(registry, sources.db ?? null, sources.blockerAttention);
  if (sources.db || sources.deliveryLifecycle?.loadSnapshot) {
    registerDeliveryLifecycleMetrics(registry, sources.db ?? null, sources.deliveryLifecycle);
  }

  return registry;
}

const toSeconds = (iso: string | null) => (iso === null ? null : Date.parse(iso) / 1000);

function registerPluginJobSchedulerMetrics(registry: Registry, read: () => SchedulerDiagnostics | null): void {
  // Unlabelled gauges always render a sample, so "not yet" reads as 0. A zero
  // timestamp makes `time() - x` large, which is what an alert should see when
  // the scheduler has not started or never finished a tick.
  const scalar = (name: string, help: string, pick: (d: SchedulerDiagnostics) => number | null) =>
    new Gauge({
      name,
      help,
      registers: [registry],
      collect() {
        this.reset();
        const diagnostics = read();
        const value = diagnostics ? pick(diagnostics) : null;
        if (value !== null) this.set(value);
      },
    });
  scalar("paperclip_plugin_job_scheduler_running", "1 while the plugin job scheduler is started in this process.",
    (d) => (d.running ? 1 : 0));
  scalar("paperclip_plugin_job_scheduler_last_tick_timestamp_seconds",
    "Unix time the plugin job scheduler last started a tick.", (d) => toSeconds(d.lastTickAt));
  scalar("paperclip_plugin_job_scheduler_last_tick_completed_timestamp_seconds",
    "Unix time a plugin job scheduler tick last finished without error.", (d) => toSeconds(d.lastTickCompletedAt));
  scalar("paperclip_plugin_job_scheduler_active_jobs", "Plugin jobs this process is running or settling now.",
    (d) => d.activeJobCount);
  const counter = (name: string, help: string, pick: (d: SchedulerDiagnostics) => number) =>
    new Counter({
      name,
      help,
      registers: [registry],
      collect() {
        this.reset();
        const diagnostics = read();
        if (diagnostics) this.inc(pick(diagnostics));
      },
    });
  counter("paperclip_plugin_job_scheduler_ticks_total", "Plugin job scheduler ticks started.", (d) => d.tickCount);
  counter("paperclip_plugin_job_scheduler_tick_failures_total", "Plugin job scheduler ticks that failed or timed out.",
    (d) => d.tickFailureCount);
  counter("paperclip_plugin_job_scheduler_tick_timeouts_total",
    "Plugin job scheduler ticks abandoned because they did not settle in time.", (d) => d.tickTimeoutCount);
  const perJob = (name: string, help: string, pick: (job: SchedulerDiagnostics["jobs"][number]) => string | null) =>
    new Gauge({
      name,
      help,
      labelNames: ["plugin_id", "job_key"],
      registers: [registry],
      collect() {
        this.reset();
        for (const job of read()?.jobs ?? []) {
          const value = toSeconds(pick(job));
          if (value !== null) this.set({ plugin_id: job.pluginId, job_key: job.jobKey }, value);
        }
      },
    });
  perJob("paperclip_plugin_job_last_started_timestamp_seconds", "Unix time this process last started the plugin job.",
    (job) => job.lastStartedAt);
  perJob("paperclip_plugin_job_last_finished_timestamp_seconds", "Unix time the plugin job last finished, in any outcome.",
    (job) => job.lastFinishedAt);
  perJob("paperclip_plugin_job_last_succeeded_timestamp_seconds", "Unix time the plugin job last finished successfully.",
    (job) => job.lastSucceededAt);
}

export async function startProcessMetricsServer(input: {
  config: ProcessMetricsServerConfig;
  sources?: ProcessMetricsSources;
}): Promise<Server> {
  const registry = createProcessMetricsRegistry({
    sandboxTransfers: () => getSandboxTransferLimiter().snapshot(),
    ...input.sources,
  });
  const pluginMetrics = input.sources?.pluginMetrics ?? null;
  const reservedServerMetricNames = new Set(registry.getMetricsAsArray().map((m) => m.name));
  pluginMetrics?.reserveNames(reservedServerMetricNames);
  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (req.method !== "GET" || path !== "/metrics") {
      res.writeHead(404).end();
      return;
    }
    registry.metrics().then(
      (body) => {
        const extra = pluginMetrics ? pluginMetrics.renderPrometheus(reservedServerMetricNames) : "";
        const combined = extra ? (body.endsWith("\n") ? `${body}${extra}` : `${body}\n${extra}`) : body;
        res.writeHead(200, { "Content-Type": registry.contentType }).end(combined);
      },
      (error: unknown) => {
        res.writeHead(500, { "Content-Type": "text/plain" }).end(
          error instanceof Error ? error.message : "metrics collection failed",
        );
      },
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(input.config.port, input.config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  // The metrics listener never holds the process open during shutdown.
  server.unref();
  return server;
}
