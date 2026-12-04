import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";

vi.mock("../middleware/logger.js", () => {
  const mockLogger: Record<string, unknown> = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(() => mockLogger),
  };
  return { logger: mockLogger, httpLogger: vi.fn() };
});

import { logger } from "../middleware/logger.js";
import { createPluginWorkerHandle } from "../services/plugin-worker-manager.js";
import {
  MEMORY_SAMPLE_MESSAGE_TYPE,
  MEMORY_SAMPLER_URL,
  PLUGIN_WORKER_MAX_OLD_SPACE_ENV,
  PLUGIN_WORKER_MAX_RSS_ENV,
  PLUGIN_WORKER_MEMORY_SAMPLE_ENV,
  PluginWorkerMemoryMonitor,
  pluginWorkerMemorySpawnArgs,
  resolvePerPluginSetting,
  resolvePluginWorkerMemoryPolicy,
} from "../services/plugin-worker-memory.js";

const MEMORY_WORKER_ENTRYPOINT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "plugin-worker-memory.cjs",
);
const MIB = 1024 * 1024;

const MANIFEST: PaperclipPluginManifestV1 = {
  id: "test.memory",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "Memory test plugin",
  description: "Memory test plugin",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: [],
  entrypoints: { worker: "dist/worker.js" },
};

function sample(rssMb: number) {
  return { type: MEMORY_SAMPLE_MESSAGE_TYPE, rss: rssMb * MIB, heapTotal: 1, heapUsed: 1, external: 1, arrayBuffers: 1 };
}

function silentLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

describe("plugin worker memory policy", () => {
  it("reads a default with per-plugin overrides by key or id, and 0/off turns a setting off", () => {
    expect(resolvePerPluginSetting(undefined, 1024, ["id-1", "acme.lanes"])).toBe(1024);
    expect(resolvePerPluginSetting("768", 1024, ["id-1", "acme.lanes"])).toBe(768);
    expect(resolvePerPluginSetting("768,acme.lanes=2048", 1024, ["id-1", "acme.lanes"])).toBe(2048);
    expect(resolvePerPluginSetting("acme.lanes=2048", 1024, ["id-1", "other"])).toBe(1024);
    expect(resolvePerPluginSetting("768, id-1 = off", 1024, ["id-1", "acme.lanes"])).toBeNull();
    expect(resolvePerPluginSetting("0,acme.lanes=512", 1024, ["id-1", "acme.lanes"])).toBe(512);
    expect(resolvePerPluginSetting("lots,acme.lanes=-5", 1024, ["acme.lanes"])).toBe(1024);
  });

  it("caps the heap by default and leaves a cap the caller already set alone", () => {
    expect(resolvePluginWorkerMemoryPolicy({ pluginId: "p", processEnv: {} })).toEqual({
      maxOldSpaceMb: 1024,
      maxRssMb: 2048,
      sampleIntervalMs: 30_000,
    });
    expect(
      resolvePluginWorkerMemoryPolicy({ pluginId: "p", execArgv: ["--max-old-space-size=4096"], processEnv: {} })
        .maxOldSpaceMb,
    ).toBeNull();
    // The RSS ceiling needs samples.
    expect(
      resolvePluginWorkerMemoryPolicy({ pluginId: "p", processEnv: { [PLUGIN_WORKER_MEMORY_SAMPLE_ENV]: "0" } }),
    ).toEqual({ maxOldSpaceMb: 1024, maxRssMb: null, sampleIntervalMs: null });
  });

  it("turns the policy into execArgv and env", () => {
    expect(pluginWorkerMemorySpawnArgs({ maxOldSpaceMb: 512, maxRssMb: 1024, sampleIntervalMs: 1000 })).toEqual({
      execArgv: ["--max-old-space-size=512", "--import", MEMORY_SAMPLER_URL],
      env: { PAPERCLIP_PLUGIN_WORKER_MEMORY_SAMPLER_MS: "1000" },
    });
    expect(pluginWorkerMemorySpawnArgs({ maxOldSpaceMb: null, maxRssMb: null, sampleIntervalMs: null })).toEqual({
      execArgv: [],
      env: {},
    });
  });
});

describe("PluginWorkerMemoryMonitor", () => {
  it("kills once after consecutive samples above the RSS ceiling", () => {
    const kill = vi.fn();
    const monitor = new PluginWorkerMemoryMonitor({
      pluginId: "p",
      policy: { maxOldSpaceMb: 1024, maxRssMb: 100, sampleIntervalMs: 1000 },
      log: silentLog(),
      killForRssCeiling: kill,
    });
    expect(monitor.handleMessage({ type: "something-else" })).toBe(false);
    monitor.handleMessage(sample(150));
    monitor.handleMessage(sample(50)); // a dip resets the count
    monitor.handleMessage(sample(150));
    expect(kill).not.toHaveBeenCalled();
    monitor.handleMessage(sample(150));
    monitor.handleMessage(sample(150));
    expect(kill).toHaveBeenCalledTimes(1);
    expect(monitor.sample?.rss).toBe(150 * MIB);
    monitor.noteExit(null, "SIGKILL", true);
    expect(monitor.classifyExit()).toBe("rss-ceiling");
  });

  it("tells heap exhaustion, an outside SIGKILL and a deliberate stop apart", () => {
    const make = () =>
      new PluginWorkerMemoryMonitor({
        pluginId: "p",
        policy: { maxOldSpaceMb: 1024, maxRssMb: null, sampleIntervalMs: null },
        log: silentLog(),
        killForRssCeiling: vi.fn(),
      });
    const heap = make();
    heap.noteStderrLine("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory");
    heap.noteExit(null, "SIGABRT", true);
    expect(heap.reportExit()).toBe("v8-heap-exhausted");

    const sigkill = make();
    sigkill.noteExit(null, "SIGKILL", true);
    expect(sigkill.classifyExit()).toBe("external-sigkill");

    const stopped = make();
    stopped.noteExit(null, "SIGKILL", false);
    expect(stopped.reportExit()).toBeNull();
  });
});

describe("plugin worker memory containment (real worker process)", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const setEnv = (name: string, value: string) => {
    if (!(name in savedEnv)) savedEnv[name] = process.env[name];
    process.env[name] = value;
  };

  beforeEach(() => {
    vi.mocked(logger.error).mockClear();
    vi.mocked(logger.info).mockClear();
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      delete savedEnv[name];
    }
  });

  function makeHandle() {
    return createPluginWorkerHandle("plugin-db-id", {
      entrypointPath: MEMORY_WORKER_ENTRYPOINT,
      manifest: MANIFEST,
      config: {},
      instanceInfo: { instanceId: "instance-1", hostVersion: "1.0.0" },
      apiVersion: 1,
      hostHandlers: {},
      crashRecovery: { minBackoffMs: 20 },
    });
  }

  function errorMessages(): string[] {
    return vi.mocked(logger.error).mock.calls.map((call) => String(call[1]));
  }

  it("passes the heap cap to the worker, samples its memory, and restarts it after heap exhaustion", async () => {
    setEnv(PLUGIN_WORKER_MAX_OLD_SPACE_ENV, "1024,test.memory=48");
    setEnv(PLUGIN_WORKER_MEMORY_SAMPLE_ENV, "100");
    const handle = makeHandle();
    try {
      await handle.start();
      const firstPid = handle.diagnostics().pid;
      const health = (await handle.call("health", {} as never)) as unknown as {
        details: { execArgv: string[]; heapSizeLimit: number; samplerEnvVisible: boolean };
      };
      expect(health.details.execArgv).toContain("--max-old-space-size=48");
      // heap_size_limit adds young-generation space to old space; uncapped it is gigabytes.
      expect(health.details.heapSizeLimit).toBeLessThan(512 * MIB);
      // The preload removes its env var before plugin code runs.
      expect(health.details.samplerEnvVisible).toBe(false);

      await vi.waitFor(() => expect(handle.diagnostics().memory?.heapUsed).toBeGreaterThan(0), { timeout: 5_000 });
      const memory = handle.diagnostics().memory!;
      for (const pool of ["rss", "heapTotal", "heapUsed", "external", "arrayBuffers"] as const) {
        expect(typeof memory[pool]).toBe("number");
      }
      expect(vi.mocked(logger.info).mock.calls.some((call) => call[1] === "plugin worker memory sample")).toBe(true);

      const crashes: Array<{ signal: string | null; willRestart: boolean }> = [];
      handle.on("crash", (payload) => crashes.push(payload));
      await handle.call("configChanged", { config: { leakHeap: true } } as never);

      await vi.waitFor(() => expect(crashes).toHaveLength(1), { timeout: 20_000 });
      expect(crashes[0]).toMatchObject({ signal: "SIGABRT", willRestart: true });
      await vi.waitFor(
        () => expect(errorMessages()).toContain("plugin worker exited: V8 heap exhausted (--max-old-space-size)"),
        { timeout: 5_000 },
      );
      const exitLog = vi.mocked(logger.error).mock.calls.find(
        (call) => call[1] === "plugin worker exited: V8 heap exhausted (--max-old-space-size)",
      )![0] as Record<string, unknown>;
      expect(exitLog).toMatchObject({ exitReason: "v8-heap-exhausted", signal: "SIGABRT", maxOldSpaceMb: 48 });
      expect(exitLog.lastMemory).toMatchObject({ heapUsedMb: expect.any(Number), externalMb: expect.any(Number) });

      await vi.waitFor(() => expect(handle.status).toBe("running"), { timeout: 10_000 });
      expect(handle.diagnostics().pid).not.toBe(firstPid);
    } finally {
      await handle.stop().catch(() => undefined);
    }
  }, 40_000);

  it("kills and restarts a worker whose RSS stays above the ceiling", async () => {
    setEnv(PLUGIN_WORKER_MAX_RSS_ENV, "4096,test.memory=1");
    setEnv(PLUGIN_WORKER_MEMORY_SAMPLE_ENV, "400");
    const handle = makeHandle();
    try {
      const crashes: Array<{ signal: string | null; willRestart: boolean }> = [];
      handle.on("crash", (payload) => crashes.push(payload));
      await handle.start();
      await vi.waitFor(() => expect(crashes.length).toBeGreaterThanOrEqual(1), { timeout: 10_000 });
      expect(crashes[0]).toMatchObject({ signal: "SIGKILL", willRestart: true });
      await vi.waitFor(
        () => expect(errorMessages()).toContain("plugin worker exited: killed by the host for RSS above its ceiling"),
        { timeout: 5_000 },
      );
      expect(errorMessages()).toContain("plugin worker RSS above its ceiling; killing it so it restarts");
      expect(errorMessages()).not.toContain(
        "plugin worker exited: SIGKILL not sent by the host (likely the kernel OOM killer)",
      );
    } finally {
      await handle.stop().catch(() => undefined);
    }
  }, 30_000);
});
