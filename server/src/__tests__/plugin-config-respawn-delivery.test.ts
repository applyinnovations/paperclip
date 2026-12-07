/**
 * APP-329: a plugin worker that crashes is respawned by the worker manager,
 * not by the loader, so it bypasses the loader's startup config replay
 * (step 5b) and comes back with an empty bootstrap config. Plugins that set up
 * company-specific background work in `onConfigChanged` then stay inert until
 * an operator saves config or the server reloads.
 *
 * The loader now holds one worker-ready listener for its lifetime and replays
 * every configured company's freshly read config to each worker process it did
 * not start itself. These tests cover that listener against a fake manager and,
 * end to end, a real worker process that is killed and respawned.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";

const mockRegistry = vi.hoisted(() => ({
  getById: vi.fn(),
  listConfigs: vi.fn(),
  update: vi.fn(),
  updateStatus: vi.fn(),
}));

const mockLog = vi.hoisted(() => {
  const log: Record<string, ReturnType<typeof vi.fn>> = {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
  };
  log.child = vi.fn(() => log);
  return log;
});

vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => mockRegistry,
}));

vi.mock("../middleware/logger.js", () => ({ logger: mockLog }));

import { pluginLoader, type PluginRuntimeServices } from "../services/plugin-loader.js";
import { createPluginWorkerManager, type PluginWorkerManager } from "../services/plugin-worker-manager.js";

const PLUGIN_ID = "plugin-1";
const COMPANY_A = "company-a";
const COMPANY_B = "company-b";

const manifest = {
  id: "example.respawn-config",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "Respawn Config Plugin",
  description: "Fixture",
  author: "Test",
  categories: ["automation"],
  capabilities: ["issues.read"],
  entrypoints: { worker: "dist/worker.mjs" },
};

type Row = { companyId: string; configJson: Record<string, unknown> };
let rows: Row[] = [];
const setRows = (next: Row[]) => { rows = next.map((row) => ({ ...row })); };

function writePackage(root: string, workerSource: string) {
  const packageRoot = path.join(root, "example");
  mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
  writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({
    name: "@example/respawn-config",
    version: "1.0.0",
    type: "module",
    paperclipPlugin: { manifest: "dist/manifest.js", worker: "dist/worker.mjs" },
  }));
  writeFileSync(path.join(packageRoot, "dist/manifest.js"), `export default ${JSON.stringify(manifest)};`);
  writeFileSync(path.join(packageRoot, "dist/worker.mjs"), workerSource);
  mockRegistry.getById.mockResolvedValue({
    id: PLUGIN_ID,
    pluginKey: manifest.id,
    packageName: "@example/respawn-config",
    packagePath: packageRoot,
    version: "1.0.0",
    apiVersion: 1,
    categories: manifest.categories,
    status: "ready",
    lastError: null,
    installOrder: 1,
    manifestJson: manifest,
  });
  return packageRoot;
}

function runtimeWith(workerManager: unknown) {
  return {
    lifecycleManager: { markError: vi.fn(async () => undefined) },
    workerManager,
    eventBus: { forPlugin: vi.fn(() => ({})), subscriptionCount: vi.fn(() => 0) },
    jobScheduler: { registerPlugin: vi.fn(async () => undefined), stop: vi.fn() },
    jobStore: { syncJobDeclarations: vi.fn(async () => undefined) },
    toolDispatcher: { registerPluginTools: vi.fn() },
    buildHostHandlers: vi.fn(() => ({})),
    instanceInfo: { instanceId: "test", hostVersion: "0.0.0-test" },
  } as unknown as PluginRuntimeServices;
}

function makeLoader(root: string, workerManager: unknown) {
  return pluginLoader({} as Db, {
    localPluginDir: root,
    enableLocalFilesystem: false,
    enableNpmDiscovery: false,
  }, runtimeWith(workerManager));
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

/**
 * Stands in for the worker manager: `ready` fires from inside `startWorker`
 * like a real handle's, and `respawn()` fires it again the way crash recovery
 * does, without the loader.
 */
function fakeManager() {
  const readyListeners = new Set<(pluginId: string) => void>();
  const delivered: Array<{ companyId: string; config: Record<string, unknown> }> = [];
  let handle = { id: 1 };
  let running = false;
  const emitReady = (pluginId: string) => { for (const listener of [...readyListeners]) listener(pluginId); };
  const manager = {
    readyListeners,
    delivered,
    onWorkerReady: vi.fn((listener: (pluginId: string) => void) => {
      readyListeners.add(listener);
      return () => { readyListeners.delete(listener); };
    }),
    startWorker: vi.fn(async (pluginId: string) => {
      running = true;
      emitReady(pluginId);
      return handle;
    }),
    call: vi.fn(async (_pluginId: string, method: string, params: { companyId: string; config: Record<string, unknown> }) => {
      if (method === "configChanged") delivered.push({ companyId: params.companyId, config: params.config });
      return undefined;
    }),
    getWorker: vi.fn(() => handle),
    isRunning: vi.fn(() => running),
    proactiveScopeGeneration: vi.fn(() => 0),
    stopAll: vi.fn(async () => { running = false; }),
    respawn(pluginId = PLUGIN_ID) { emitReady(pluginId); },
    replaceHandle() { handle = { id: handle.id + 1 }; },
  };
  return manager;
}

describe("plugin loader: stored config replay to respawned workers", () => {
  let root: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "loader-respawn-config-")));
    writePackage(root, "");
    setRows([
      { companyId: COMPANY_A, configJson: { marker: "a1", token: "secret-a" } },
      { companyId: COMPANY_B, configJson: { marker: "b1", token: "secret-b" } },
    ]);
    mockRegistry.listConfigs.mockImplementation(async () => rows.map((row) => ({ ...row })));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("delivers stored config once per company on initial load, not again from the ready listener", async () => {
    const manager = fakeManager();
    const loader = makeLoader(root, manager);
    const result = await loader.loadSingle(PLUGIN_ID);
    expect(result.success).toBe(true);
    // Let any stray listener delivery settle before counting.
    await new Promise((r) => setTimeout(r, 20));
    expect(manager.delivered).toEqual([
      { companyId: COMPANY_A, config: { marker: "a1", token: "secret-a" } },
      { companyId: COMPANY_B, config: { marker: "b1", token: "secret-b" } },
    ]);
    expect(mockRegistry.listConfigs).toHaveBeenCalledTimes(1);
  });

  it("replays each company's current config, including saves made while the worker was down", async () => {
    const manager = fakeManager();
    const loader = makeLoader(root, manager);
    await loader.loadSingle(PLUGIN_ID);
    manager.delivered.length = 0;

    setRows([
      { companyId: COMPANY_A, configJson: { marker: "a2" } },
      { companyId: COMPANY_B, configJson: { marker: "b2" } },
    ]);
    manager.respawn();

    await expect.poll(() => manager.delivered.length).toBe(2);
    expect(manager.delivered).toEqual([
      { companyId: COMPANY_A, config: { marker: "a2" } },
      { companyId: COMPANY_B, config: { marker: "b2" } },
    ]);
  });

  it("keeps one listener across repeated loads and respawns, and drops it on shutdown", async () => {
    const manager = fakeManager();
    const loader = makeLoader(root, manager);
    await loader.loadSingle(PLUGIN_ID);
    await loader.loadSingle(PLUGIN_ID);
    expect(manager.onWorkerReady).toHaveBeenCalledTimes(1);
    expect(manager.readyListeners.size).toBe(1);

    manager.delivered.length = 0;
    manager.respawn();
    await expect.poll(() => manager.delivered.length).toBe(2);
    manager.respawn();
    await expect.poll(() => manager.delivered.length).toBe(4);
    await new Promise((r) => setTimeout(r, 20));
    expect(manager.delivered).toHaveLength(4);

    await loader.shutdownAll();
    expect(manager.readyListeners.size).toBe(0);
  });

  it("keeps delivering to other companies when one fails, and logs identity without config values", async () => {
    const manager = fakeManager();
    const loader = makeLoader(root, manager);
    await loader.loadSingle(PLUGIN_ID);
    manager.delivered.length = 0;
    mockLog.warn.mockClear();

    const realCall = manager.call.getMockImplementation()!;
    manager.call.mockImplementation(async (pluginId, method, params) => {
      if (params.companyId === COMPANY_A) throw new Error("worker rejected config");
      return realCall(pluginId, method, params);
    });
    manager.respawn();

    await expect.poll(() => manager.delivered.map((d) => d.companyId)).toEqual([COMPANY_B]);
    const failure = mockLog.warn.mock.calls.find(([, msg]) => msg === "plugin-loader: respawn config delivery failed for company");
    expect(failure?.[0]).toMatchObject({ pluginId: PLUGIN_ID, pluginKey: manifest.id, companyId: COMPANY_A, trigger: "respawn" });
    expect(JSON.stringify(mockLog.warn.mock.calls)).not.toContain("secret-");
  });

  it("does not warn for workers without onConfigChanged and keeps single-tenant rejection at warn", async () => {
    const manager = fakeManager();
    const loader = makeLoader(root, manager);
    await loader.loadSingle(PLUGIN_ID);
    mockLog.warn.mockClear();

    manager.call.mockImplementation(async (_pluginId, _method, params) => {
      const code = params.companyId === COMPANY_A
        ? PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED
        : PLUGIN_RPC_ERROR_CODES.CROSS_TENANT_CONFIG;
      throw Object.assign(new Error("rpc error"), { code });
    });
    manager.respawn();

    await expect.poll(() => mockLog.warn.mock.calls.length).toBe(1);
    expect(mockLog.warn.mock.calls[0]?.[0]).toMatchObject({ companyId: COMPANY_B, code: PLUGIN_RPC_ERROR_CODES.CROSS_TENANT_CONFIG });
  });

  it("redelivers a company whose config was saved while the respawn delivery was in flight", async () => {
    const manager = fakeManager();
    const loader = makeLoader(root, manager);
    await loader.loadSingle(PLUGIN_ID);
    manager.delivered.length = 0;

    const realCall = manager.call.getMockImplementation()!;
    let saved = false;
    manager.call.mockImplementation(async (pluginId, method, params) => {
      await realCall(pluginId, method, params);
      // An operator save lands after the respawn read the rows.
      if (!saved && params.companyId === COMPANY_A) {
        saved = true;
        setRows([
          { companyId: COMPANY_A, configJson: { marker: "a3" } },
          { companyId: COMPANY_B, configJson: { marker: "b1", token: "secret-b" } },
        ]);
      }
    });
    manager.respawn();

    await expect.poll(() => manager.delivered.length).toBe(3);
    expect(manager.delivered.at(-1)).toEqual({ companyId: COMPANY_A, config: { marker: "a3" } });
  });

  it("stops a stale delivery once a newer worker process is ready, so it cannot overwrite newer config", async () => {
    const manager = fakeManager();
    const loader = makeLoader(root, manager);
    await loader.loadSingle(PLUGIN_ID);
    manager.delivered.length = 0;

    const gate = deferred();
    const realCall = manager.call.getMockImplementation()!;
    let firstCall = true;
    manager.call.mockImplementation(async (pluginId, method, params) => {
      if (firstCall) { firstCall = false; await gate.promise; }
      return realCall(pluginId, method, params);
    });

    manager.respawn(); // stale: reads v1, blocks delivering company A
    await expect.poll(() => manager.call.mock.calls.length).toBeGreaterThan(0);
    setRows([
      { companyId: COMPANY_A, configJson: { marker: "a2" } },
      { companyId: COMPANY_B, configJson: { marker: "b2" } },
    ]);
    manager.replaceHandle();
    manager.respawn(); // newer process: reads v2
    await expect.poll(() => manager.delivered.length).toBe(2);

    gate.resolve();
    await new Promise((r) => setTimeout(r, 20));
    // The stale run finishes its in-flight call but goes no further: company B
    // keeps the newer config and nothing is re-sent after it.
    const forB = manager.delivered.filter((d) => d.companyId === COMPANY_B);
    expect(forB).toEqual([{ companyId: COMPANY_B, config: { marker: "b2" } }]);
    expect(manager.delivered).toHaveLength(3);
  });
});

/**
 * A real worker process whose `onConfigChanged` starts per-company background
 * setup, recorded to a file with its pid. Killing it lets the real worker
 * manager respawn it through crash recovery; the replacement must resume each
 * company's setup without an operator save or reload.
 */
const sdkSrc = (file: string) =>
  pathToFileURL(fileURLToPath(new URL(`../../../packages/plugins/sdk/src/${file}`, import.meta.url))).href;
const tsxLoader = fileURLToPath(new URL("../../../cli/node_modules/tsx/dist/loader.mjs", import.meta.url));
const describeRealWorker = existsSync(tsxLoader) ? describe : describe.skip;

describeRealWorker("plugin loader: real worker crash and automatic respawn", () => {
  let root: string;
  let packageRoot: string;
  let manager: PluginWorkerManager | null = null;

  const setupLog = () => path.join(packageRoot, "setups.ndjson");
  const readSetups = (): Array<{ pid: number; companyId: string; marker: string }> => {
    if (!existsSync(setupLog())) return [];
    return readFileSync(setupLog(), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // The fixture imports SDK source from the repo and records to its package
    // dir; the filesystem sandbox is not under test here.
    vi.stubEnv("PAPERCLIP_PLUGIN_WORKER_SANDBOX", "off");
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "loader-respawn-real-")));
    packageRoot = writePackage(root, `
import { appendFileSync } from "node:fs";
const { definePlugin } = await import(${JSON.stringify(sdkSrc("define-plugin.ts"))});
const { startWorkerRpcHost } = await import(${JSON.stringify(sdkSrc("worker-rpc-host.ts"))});
const log = new URL("../setups.ndjson", import.meta.url);
startWorkerRpcHost({ plugin: definePlugin({
  multiCompanyConfig: true,
  async setup() {},
  async onConfigChanged(config, context) {
    appendFileSync(log, JSON.stringify({ pid: process.pid, companyId: context.companyId, marker: config.marker }) + "\\n");
  },
}) });
`);
    setRows([
      { companyId: COMPANY_A, configJson: { marker: "a1" } },
      { companyId: COMPANY_B, configJson: { marker: "b1" } },
    ]);
    mockRegistry.listConfigs.mockImplementation(async () => rows.map((row) => ({ ...row })));
  });

  afterEach(async () => {
    await manager?.stopAll();
    manager = null;
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("resumes each company's setup in the respawned process with config saved during the downtime", async () => {
    manager = createPluginWorkerManager();
    const loader = makeLoader(root, manager);
    const result = await loader.loadSingle(PLUGIN_ID);
    expect(result.success).toBe(true);

    await expect.poll(readSetups, { timeout: 10_000 }).toHaveLength(2);
    const first = readSetups();
    const firstPid = first[0]!.pid;
    expect(first).toEqual([
      { pid: firstPid, companyId: COMPANY_A, marker: "a1" },
      { pid: firstPid, companyId: COMPANY_B, marker: "b1" },
    ]);

    // Config saved while the worker is down must be what the replacement gets.
    setRows([
      { companyId: COMPANY_A, configJson: { marker: "a2" } },
      { companyId: COMPANY_B, configJson: { marker: "b2" } },
    ]);
    process.kill(firstPid, "SIGKILL");

    await expect.poll(() => readSetups().filter((s) => s.pid !== firstPid), { timeout: 15_000, interval: 100 })
      .toHaveLength(2);
    const respawned = readSetups().filter((s) => s.pid !== firstPid);
    expect(respawned.map(({ companyId, marker }) => ({ companyId, marker }))).toEqual([
      { companyId: COMPANY_A, marker: "a2" },
      { companyId: COMPANY_B, marker: "b2" },
    ]);
    expect(manager.isRunning(PLUGIN_ID)).toBe(true);
    expect(manager.getWorker(PLUGIN_ID)?.diagnostics().totalCrashes).toBe(1);

    await loader.shutdownAll();
  }, 30_000);
});
