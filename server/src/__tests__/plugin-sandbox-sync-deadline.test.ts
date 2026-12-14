import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockResolveEnvironmentDriverConfigForRuntime, mockResolvePluginSandboxProviderDriverById } =
  vi.hoisted(() => ({
    mockResolveEnvironmentDriverConfigForRuntime: vi.fn(),
    mockResolvePluginSandboxProviderDriverById: vi.fn(),
  }));

vi.mock("../services/environment-config.js", async (importActual) => ({
  ...(await importActual<typeof import("../services/environment-config.js")>()),
  resolveEnvironmentDriverConfigForRuntime: mockResolveEnvironmentDriverConfigForRuntime,
}));

// These tests carry no database: replace only the by-id declaration resolver,
// which the sync deadline reads; every other export stays real.
vi.mock("../services/plugin-environment-driver.js", async (importActual) => ({
  ...(await importActual<typeof import("../services/plugin-environment-driver.js")>()),
  resolvePluginSandboxProviderDriverById: mockResolvePluginSandboxProviderDriverById,
}));

import type { Environment, EnvironmentLease } from "@paperclipai/shared";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import {
  PLUGIN_SANDBOX_SYNC_DEFAULT_TIMEOUT_MS,
  pluginSandboxSyncDefaultTimeoutMs,
  resolvePluginSandboxSyncDefaultTimeoutMs,
} from "../services/plugin-sandbox-sync-deadline.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";

// The worker manager's generic RPC default that unconfigured sync calls used to get.
const GENERIC_RPC_DEFAULT_MS = 30_000;
const MAC_LANES_ACQUIRE_MS = 15 * 60_000;

const PLUGIN_LEASE = {
  id: "lease-1",
  companyId: "company-1",
  issueId: null,
  providerLeaseId: "provider-lease-1",
  expiresAt: null,
  metadata: { sandboxProviderPlugin: true, pluginId: "test.plugin", provider: "mac-lanes" },
} as unknown as EnvironmentLease;

const SANDBOX_ENVIRONMENT = { id: "env-1", driver: "sandbox" } as unknown as Environment;

function fakeWorkerManager() {
  const call = vi.fn(async (..._args: unknown[]) => ({ operations: [] }));
  const manager = {
    isRunning: vi.fn(() => true),
    call,
    getWorker: vi.fn(() => ({ supportedMethods: ["environmentSyncIn", "environmentSyncOut"] })),
  } as unknown as PluginWorkerManager;
  return { manager, call };
}

function declaredDriver(defaultAcquireTimeoutMs?: number) {
  return { plugin: {}, driver: { driverKey: "mac-lanes", kind: "sandbox_provider", defaultAcquireTimeoutMs } };
}

beforeEach(() => {
  mockResolveEnvironmentDriverConfigForRuntime.mockReset();
  mockResolveEnvironmentDriverConfigForRuntime.mockResolvedValue({
    driver: "sandbox",
    config: { provider: "mac-lanes" },
  });
  mockResolvePluginSandboxProviderDriverById.mockReset();
  mockResolvePluginSandboxProviderDriverById.mockResolvedValue(declaredDriver(MAC_LANES_ACQUIRE_MS));
});

describe("pluginSandboxSyncDefaultTimeoutMs", () => {
  it("uses the driver's acquire default when it is above the floor", () => {
    expect(pluginSandboxSyncDefaultTimeoutMs(MAC_LANES_ACQUIRE_MS)).toBe(MAC_LANES_ACQUIRE_MS);
  });

  it.each([undefined, 0, 60_000, Number.NaN])("falls back to the 5 minute floor for %s", (value) => {
    expect(pluginSandboxSyncDefaultTimeoutMs(value)).toBe(PLUGIN_SANDBOX_SYNC_DEFAULT_TIMEOUT_MS);
  });
});

describe("resolvePluginSandboxSyncDefaultTimeoutMs", () => {
  const input = { db: {} as never, pluginId: "test.plugin", driverKey: "mac-lanes" };

  it("reads the pinned plugin's declaration", async () => {
    await expect(resolvePluginSandboxSyncDefaultTimeoutMs(input)).resolves.toBe(MAC_LANES_ACQUIRE_MS);
    expect(mockResolvePluginSandboxProviderDriverById).toHaveBeenCalledWith(input);
  });

  it("uses the floor when the declaration is missing or the lookup fails", async () => {
    mockResolvePluginSandboxProviderDriverById.mockResolvedValueOnce(null);
    await expect(resolvePluginSandboxSyncDefaultTimeoutMs(input)).resolves.toBe(PLUGIN_SANDBOX_SYNC_DEFAULT_TIMEOUT_MS);
    mockResolvePluginSandboxProviderDriverById.mockRejectedValueOnce(new Error("db down"));
    await expect(resolvePluginSandboxSyncDefaultTimeoutMs(input)).resolves.toBe(PLUGIN_SANDBOX_SYNC_DEFAULT_TIMEOUT_MS);
  });
});

describe("plugin sandbox sync RPC deadline wiring", () => {
  it.each((["syncIn", "syncOut"] as const).flatMap((method) => [
    { method, defaultAcquireTimeoutMs: MAC_LANES_ACQUIRE_MS, atLeastMs: MAC_LANES_ACQUIRE_MS },
    { method, defaultAcquireTimeoutMs: undefined, atLeastMs: PLUGIN_SANDBOX_SYNC_DEFAULT_TIMEOUT_MS },
  ]))(
    "gives an unconfigured $method RPC the driver acquire default ($defaultAcquireTimeoutMs), not the 30 s RPC default",
    async ({ method, defaultAcquireTimeoutMs, atLeastMs }) => {
      mockResolvePluginSandboxProviderDriverById.mockResolvedValue(declaredDriver(defaultAcquireTimeoutMs));
      const { manager, call } = fakeWorkerManager();
      const runtime = environmentRuntimeService({} as never, { pluginWorkerManager: manager });

      await runtime[method]({ environment: SANDBOX_ENVIRONMENT, lease: PLUGIN_LEASE, operations: [] });

      expect(call).toHaveBeenCalledTimes(1);
      expect(call.mock.calls[0]?.[0]).toBe("test.plugin");
      expect(call.mock.calls[0]?.[1]).toBe(method === "syncIn" ? "environmentSyncIn" : "environmentSyncOut");
      // The default sets the RPC deadline only; it is not written into the provider config.
      expect(call.mock.calls[0]?.[2]).not.toHaveProperty("config.timeoutMs");
      expect(call.mock.calls[0]?.[3]).toBeGreaterThanOrEqual(atLeastMs);
      expect(call.mock.calls[0]?.[3]).toBeGreaterThan(GENERIC_RPC_DEFAULT_MS);
    },
  );

  it("keeps a configured timeoutMs ahead of the driver default", async () => {
    mockResolveEnvironmentDriverConfigForRuntime.mockResolvedValue({
      driver: "sandbox",
      config: { provider: "mac-lanes", timeoutMs: 45_000 },
    });
    const { manager, call } = fakeWorkerManager();
    const runtime = environmentRuntimeService({} as never, { pluginWorkerManager: manager });

    await runtime.syncOut({ environment: SANDBOX_ENVIRONMENT, lease: PLUGIN_LEASE, operations: [] });

    expect(call.mock.calls[0]?.[3]).toBeGreaterThanOrEqual(45_000);
    expect(call.mock.calls[0]?.[3]).toBeLessThan(PLUGIN_SANDBOX_SYNC_DEFAULT_TIMEOUT_MS);
  });

  it("still honours a per-call minimumTimeoutMs above the driver default", async () => {
    const { manager, call } = fakeWorkerManager();
    const runtime = environmentRuntimeService({} as never, { pluginWorkerManager: manager });
    const minimumTimeoutMs = MAC_LANES_ACQUIRE_MS * 2;

    await runtime.syncOut({ environment: SANDBOX_ENVIRONMENT, lease: PLUGIN_LEASE, operations: [], minimumTimeoutMs });

    expect(call.mock.calls[0]?.[3]).toBeGreaterThanOrEqual(minimumTimeoutMs);
  });
});
