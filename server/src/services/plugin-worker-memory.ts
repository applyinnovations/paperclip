/**
 * Memory containment for plugin worker processes (APP-2077).
 *
 * Plugin workers are child processes of the server and share its container
 * memory limit, so one runaway worker can push the whole server to an OOM kill.
 * This module gives each worker:
 *
 * - a V8 old-space cap (`--max-old-space-size`), so a heap leak ends in a V8
 *   heap-exhaustion abort of that worker alone;
 * - a host-owned preload that sends `process.memoryUsage()` (rss, heapTotal,
 *   heapUsed, external, arrayBuffers) to the host over IPC on an interval. The
 *   heap cap does not bound Buffers and ArrayBuffers (`external`), so the
 *   samples show which pool grows;
 * - an RSS ceiling the host enforces from those samples: a worker above it for
 *   {@link RSS_CEILING_CONSECUTIVE_SAMPLES} samples in a row is killed and goes
 *   through the normal crash restart and backoff;
 * - a distinct log line for an unexpected exit, saying whether it was V8 heap
 *   exhaustion, the host's RSS ceiling or a SIGKILL from outside the host (the
 *   kernel memcg OOM killer), with the last memory sample.
 *
 * Operator settings, each `<default>[,<plugin>=<value>...]`, where `<plugin>` is
 * the plugin key (manifest id) or the plugin's database id and `0` turns the
 * setting off:
 *
 * - `PAPERCLIP_PLUGIN_WORKER_MAX_OLD_SPACE_MB` (default 1024)
 * - `PAPERCLIP_PLUGIN_WORKER_MAX_RSS_MB` (default 2048)
 * - `PAPERCLIP_PLUGIN_WORKER_MEMORY_SAMPLE_MS` (default 30000; `0` also turns
 *   off the RSS ceiling, which needs samples)
 */

export const PLUGIN_WORKER_MAX_OLD_SPACE_ENV = "PAPERCLIP_PLUGIN_WORKER_MAX_OLD_SPACE_MB";
export const PLUGIN_WORKER_MAX_RSS_ENV = "PAPERCLIP_PLUGIN_WORKER_MAX_RSS_MB";
export const PLUGIN_WORKER_MEMORY_SAMPLE_ENV = "PAPERCLIP_PLUGIN_WORKER_MEMORY_SAMPLE_MS";

export const DEFAULT_PLUGIN_WORKER_MAX_OLD_SPACE_MB = 1024;
export const DEFAULT_PLUGIN_WORKER_MAX_RSS_MB = 2048;
export const DEFAULT_PLUGIN_WORKER_MEMORY_SAMPLE_MS = 30_000;
/** Samples in a row above the RSS ceiling before the host kills the worker. */
export const RSS_CEILING_CONSECUTIVE_SAMPLES = 2;

/** Env var carrying the sample interval into the worker's memory preload. */
export const MEMORY_SAMPLER_INTERVAL_ENV = "PAPERCLIP_PLUGIN_WORKER_MEMORY_SAMPLER_MS";
/** IPC message type the memory preload sends to the host. */
export const MEMORY_SAMPLE_MESSAGE_TYPE = "paperclip.memorySample";

const MIB = 1024 * 1024;

// Runs before plugin code. It takes its interval from the env and removes it,
// samples on an unref'd timer (so it never keeps the worker alive) and sends
// only while the IPC channel is connected, with a callback so a closing channel
// cannot raise an unhandled 'error' on the worker's process object.
const MEMORY_SAMPLER_SOURCE = `
const ms = Number(process.env.${MEMORY_SAMPLER_INTERVAL_ENV});
delete process.env.${MEMORY_SAMPLER_INTERVAL_ENV};
if (typeof process.send === "function" && Number.isFinite(ms) && ms > 0) {
  const sample = () => {
    if (!process.connected) return;
    try {
      const m = process.memoryUsage();
      process.send({ type: "${MEMORY_SAMPLE_MESSAGE_TYPE}", rss: m.rss, heapTotal: m.heapTotal, heapUsed: m.heapUsed, external: m.external, arrayBuffers: m.arrayBuffers }, () => {});
    } catch {}
  };
  setTimeout(sample, Math.min(ms, 1000)).unref();
  setInterval(sample, ms).unref();
}
`;
export const MEMORY_SAMPLER_URL = `data:text/javascript,${encodeURIComponent(MEMORY_SAMPLER_SOURCE)}`;

export interface PluginWorkerMemoryPolicy {
  /** V8 old-space cap in MiB, or null when off (or set by the caller's execArgv). */
  maxOldSpaceMb: number | null;
  /** RSS ceiling in MiB the host enforces, or null when off. */
  maxRssMb: number | null;
  /** Memory sample interval in ms, or null when sampling is off. */
  sampleIntervalMs: number | null;
}

export interface PluginWorkerMemorySample {
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
  /** Host receive time, ms since epoch. */
  at: number;
}

export type PluginWorkerExitReason = "v8-heap-exhausted" | "rss-ceiling" | "external-sigkill" | "crash";

/**
 * Parse `<default>[,<plugin>=<value>...]`. Returns the value for this plugin:
 * its override when one matches its key or id, else the default part, else the
 * built-in default. `0` (or `off`) yields null. Unparseable parts are ignored.
 */
export function resolvePerPluginSetting(
  raw: string | undefined,
  builtInDefault: number,
  pluginIds: readonly string[],
): number | null {
  let fallback: number | null = builtInDefault;
  let override: number | null | undefined;
  for (const part of (raw ?? "").split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.lastIndexOf("=");
    const key = eq === -1 ? null : trimmed.slice(0, eq).trim();
    const value = parseSettingValue(eq === -1 ? trimmed : trimmed.slice(eq + 1));
    if (value === undefined) continue;
    if (key === null) fallback = value;
    else if (pluginIds.includes(key)) override = value;
  }
  return override !== undefined ? override : fallback;
}

function parseSettingValue(raw: string): number | null | undefined {
  const value = raw.trim().toLowerCase();
  if (value === "off" || value === "0") return null;
  if (!/^\d+$/.test(value)) return undefined;
  return Number(value);
}

export function resolvePluginWorkerMemoryPolicy(input: {
  pluginId: string;
  pluginKey?: string | null;
  /** The execArgv the worker already gets; an explicit heap cap there wins. */
  execArgv?: readonly string[];
  processEnv?: NodeJS.ProcessEnv;
}): PluginWorkerMemoryPolicy {
  const env = input.processEnv ?? process.env;
  const ids = [input.pluginId, ...(input.pluginKey ? [input.pluginKey] : [])];
  const callerSetsHeapCap = (input.execArgv ?? []).some((arg) => /^--max[-_]old[-_]space[-_]size(=|$)/.test(arg));
  const sampleIntervalMs = resolvePerPluginSetting(
    env[PLUGIN_WORKER_MEMORY_SAMPLE_ENV],
    DEFAULT_PLUGIN_WORKER_MEMORY_SAMPLE_MS,
    ids,
  );
  return {
    maxOldSpaceMb: callerSetsHeapCap
      ? null
      : resolvePerPluginSetting(env[PLUGIN_WORKER_MAX_OLD_SPACE_ENV], DEFAULT_PLUGIN_WORKER_MAX_OLD_SPACE_MB, ids),
    maxRssMb: sampleIntervalMs === null
      ? null
      : resolvePerPluginSetting(env[PLUGIN_WORKER_MAX_RSS_ENV], DEFAULT_PLUGIN_WORKER_MAX_RSS_MB, ids),
    sampleIntervalMs,
  };
}

/** The execArgv and env the policy adds to a worker's spawn. */
export function pluginWorkerMemorySpawnArgs(policy: PluginWorkerMemoryPolicy): {
  execArgv: string[];
  env: Record<string, string>;
} {
  const execArgv: string[] = [];
  const env: Record<string, string> = {};
  if (policy.maxOldSpaceMb !== null) execArgv.push(`--max-old-space-size=${policy.maxOldSpaceMb}`);
  if (policy.sampleIntervalMs !== null) {
    execArgv.push("--import", MEMORY_SAMPLER_URL);
    env[MEMORY_SAMPLER_INTERVAL_ENV] = String(policy.sampleIntervalMs);
  }
  return { execArgv, env };
}

const HEAP_EXHAUSTED_MARKERS = ["JavaScript heap out of memory", "Reached heap limit"];

function parseSample(message: unknown, now: number): PluginWorkerMemorySample | null {
  const m = message as Record<string, unknown> | null;
  if (!m || typeof m !== "object" || m.type !== MEMORY_SAMPLE_MESSAGE_TYPE) return null;
  const fields = ["rss", "heapTotal", "heapUsed", "external", "arrayBuffers"] as const;
  for (const f of fields) {
    if (typeof m[f] !== "number" || !Number.isFinite(m[f])) return null;
  }
  return {
    rss: m.rss as number,
    heapTotal: m.heapTotal as number,
    heapUsed: m.heapUsed as number,
    external: m.external as number,
    arrayBuffers: m.arrayBuffers as number,
    at: now,
  };
}

interface MonitorLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

/** In MiB with one decimal, for log fields a person reads. */
function toMib(sample: PluginWorkerMemorySample | null) {
  if (!sample) return null;
  const mib = (n: number) => Math.round((n / MIB) * 10) / 10;
  return {
    rssMb: mib(sample.rss),
    heapTotalMb: mib(sample.heapTotal),
    heapUsedMb: mib(sample.heapUsed),
    externalMb: mib(sample.external),
    arrayBuffersMb: mib(sample.arrayBuffers),
    sampledAt: new Date(sample.at).toISOString(),
  };
}

/**
 * Watches one worker process: takes its memory samples, enforces the RSS
 * ceiling and classifies its exit. One monitor per spawned process.
 */
export class PluginWorkerMemoryMonitor {
  private lastSample: PluginWorkerMemorySample | null = null;
  private samplesOverCeiling = 0;
  private rssCeilingKill = false;
  private heapMarkerSeen = false;
  private exit: { code: number | null; signal: NodeJS.Signals | null; unexpected: boolean } | null = null;

  constructor(
    private readonly opts: {
      pluginId: string;
      pluginKey?: string | null;
      policy: PluginWorkerMemoryPolicy;
      log: MonitorLogger;
      /** Kill the process; its exit then goes through the crash restart path. */
      killForRssCeiling: () => void;
      now?: () => number;
    },
  ) {}

  get sample(): PluginWorkerMemorySample | null {
    return this.lastSample ? { ...this.lastSample } : null;
  }

  /** Returns true when the message was a memory sample. */
  handleMessage(message: unknown): boolean {
    const sample = parseSample(message, (this.opts.now ?? Date.now)());
    if (!sample) return false;
    if (this.exit) return true;
    this.lastSample = sample;
    const { maxRssMb, maxOldSpaceMb } = this.opts.policy;
    this.opts.log.info(
      { pluginKey: this.opts.pluginKey, memory: toMib(sample), maxOldSpaceMb, maxRssMb },
      "plugin worker memory sample",
    );
    if (maxRssMb === null || this.rssCeilingKill) return true;
    this.samplesOverCeiling = sample.rss > maxRssMb * MIB ? this.samplesOverCeiling + 1 : 0;
    if (this.samplesOverCeiling >= RSS_CEILING_CONSECUTIVE_SAMPLES) {
      this.rssCeilingKill = true;
      this.opts.log.error(
        {
          pluginKey: this.opts.pluginKey,
          memory: toMib(sample),
          maxRssMb,
          consecutiveSamples: this.samplesOverCeiling,
        },
        "plugin worker RSS above its ceiling; killing it so it restarts",
      );
      this.opts.killForRssCeiling();
    }
    return true;
  }

  noteStderrLine(line: string): void {
    if (!this.heapMarkerSeen && HEAP_EXHAUSTED_MARKERS.some((m) => line.includes(m))) this.heapMarkerSeen = true;
  }

  /** Record the exit. `unexpected` is false for a deliberate stop or retirement. */
  noteExit(code: number | null, signal: NodeJS.Signals | null, unexpected: boolean): void {
    this.exit ??= { code, signal, unexpected };
  }

  classifyExit(): PluginWorkerExitReason | null {
    if (!this.exit?.unexpected) return null;
    if (this.heapMarkerSeen) return "v8-heap-exhausted";
    if (this.rssCeilingKill) return "rss-ceiling";
    if (this.exit.signal === "SIGKILL") return "external-sigkill";
    return "crash";
  }

  /**
   * Log the distinct exit line. Call it on the child's `close`, after its stderr
   * has been read: Node can emit `exit` before the heap-exhaustion message is in.
   */
  reportExit(): PluginWorkerExitReason | null {
    const reason = this.classifyExit();
    if (!reason || !this.exit) return reason;
    const fields = {
      pluginKey: this.opts.pluginKey,
      exitReason: reason,
      code: this.exit.code,
      signal: this.exit.signal,
      maxOldSpaceMb: this.opts.policy.maxOldSpaceMb,
      maxRssMb: this.opts.policy.maxRssMb,
      lastMemory: toMib(this.lastSample),
    };
    const message = {
      "v8-heap-exhausted": "plugin worker exited: V8 heap exhausted (--max-old-space-size)",
      "rss-ceiling": "plugin worker exited: killed by the host for RSS above its ceiling",
      "external-sigkill": "plugin worker exited: SIGKILL not sent by the host (likely the kernel OOM killer)",
      crash: "plugin worker exited unexpectedly",
    }[reason];
    this.opts.log.error(fields, message);
    return reason;
  }
}
