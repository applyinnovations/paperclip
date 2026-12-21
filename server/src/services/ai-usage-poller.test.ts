import * as connections from "./ai-connections.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  aiUsagePollerConfigFromEnv,
  startConfiguredAiUsagePoller,
  createAiUsagePoller,
  DEFAULT_AI_USAGE_POLL_INITIAL_DELAY_MS,
  DEFAULT_AI_USAGE_POLL_INTERVAL_MS,
  type AiUsagePollTarget,
} from "./ai-usage-poller.js";
import { registerSubscriptionReader } from "./runner-subscription-reads.js";
import { logger } from "../middleware/logger.js";
import { aiUsageStore, createAiUsageStore } from "./ai-usage-store.js";

function target(overrides: Partial<AiUsagePollTarget> = {}): AiUsagePollTarget {
  return {
    companyId: "company-1",
    companySlug: "app",
    connectionId: "conn-1",
    grantId: "grant-1",
    provider: "openrouter",
    method: "api_key",
    enabled: true,
    status: "active",
    healthStatus: "ok",
    ...overrides,
  };
}

function mockInventory() {
  const db = {} as Parameters<typeof startConfiguredAiUsagePoller>[0];
  const service = connections.aiConnectionService(db);
  vi.spyOn(connections, "aiConnectionService").mockReturnValue(service);
  return { db, service };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("ai-usage-poller", () => {
  it("parses env config and disables polling in test environments or when set to 0", () => {
    expect(aiUsagePollerConfigFromEnv({ NODE_ENV: "test" })).toBeNull();
    expect(aiUsagePollerConfigFromEnv({ VITEST: "true" })).toBeNull();
    expect(aiUsagePollerConfigFromEnv({ PAPERCLIP_AI_USAGE_POLL_INTERVAL_MS: "0" })).toBeNull();
    expect(aiUsagePollerConfigFromEnv({ PAPERCLIP_AI_USAGE_POLL_INTERVAL_MS: "false" })).toBeNull();
    expect(aiUsagePollerConfigFromEnv({})).toEqual({
      intervalMs: DEFAULT_AI_USAGE_POLL_INTERVAL_MS,
      initialDelayMs: DEFAULT_AI_USAGE_POLL_INITIAL_DELAY_MS,
    });
    expect(
      aiUsagePollerConfigFromEnv({
        PAPERCLIP_AI_USAGE_POLL_INTERVAL_MS: "120000",
        PAPERCLIP_AI_USAGE_POLL_INITIAL_DELAY_MS: "5000",
      }),
    ).toEqual({ intervalMs: 120_000, initialDelayMs: 5_000 });
  });

  it("starts the scoped owner listener without a discovery scan and stops it with the poller", async () => {
    vi.useFakeTimers();
    const { db, service } = mockInventory();
    const companyId = "aaaa0000-0000-4000-8000-000000000001";
    const connectionId = "bbbb0000-0000-4000-8000-000000000002";
    const grantId = "cccc0000-0000-4000-8000-000000000003";
    const inventory = vi.spyOn(service, "listUsageTargets").mockResolvedValue([]);
    const read = vi.spyOn(service, "refreshActiveQuota").mockResolvedValue(null);
    const env = { PAPERCLIP_ACTIVE_QUOTA_SCOPES: ["openai", companyId, connectionId, grantId].join(":") };
    const binding = { provider: "openai" as const, companyId, accountIdentity: grantId + ":alice:session:2" };
    const release = registerSubscriptionReader(binding, {});
    try {
      expect(await startConfiguredAiUsagePoller(db, { ...env, PAPERCLIP_AI_USAGE_POLL_INTERVAL_MS: "0" })).toBeNull();
      const poller = await startConfiguredAiUsagePoller(db, env);
      try {
        await vi.advanceTimersByTimeAsync(3000);
        expect(read).toHaveBeenCalledOnce();
        expect(read).toHaveBeenCalledWith(expect.objectContaining({ ...binding, grantId, connectionId }));
        expect(inventory).not.toHaveBeenCalled();
      } finally { await poller?.stop(); }
      expect(read.mock.calls[0]![0].active()).toBe(false);
    } finally { release(); }
  });

  it("runs an initial poll after initialDelayMs and periodic polls every intervalMs", async () => {
    vi.useFakeTimers();
    const probeTarget = vi.fn(async () => undefined);
    const loadTargets = vi.fn(async () => [target({ connectionId: "conn-google" })]);

    const poller = createAiUsagePoller({
      loadTargets,
      probeTarget,
      initialDelayMs: 15_000,
      intervalMs: 600_000,
    });
    poller.start();

    await vi.advanceTimersByTimeAsync(14_999);
    expect(probeTarget).not.toHaveBeenCalled();

    // Initial poll fires at 15s.
    await vi.advanceTimersByTimeAsync(1);
    expect(probeTarget).toHaveBeenCalledTimes(1);

    // Next periodic poll fires 10m later.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(probeTarget).toHaveBeenCalledTimes(2);

    // Another 10m later.
    await vi.advanceTimersByTimeAsync(600_000);
    expect(probeTarget).toHaveBeenCalledTimes(3);

    await poller.stop();

    // No more polls after stop().
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(probeTarget).toHaveBeenCalledTimes(3);
  });

  it("only polls documented public APIs (openrouter api_key) and skips consumer OAuth and disconnected connections", async () => {
    const polled: string[] = [];
    const poller = createAiUsagePoller({
      loadTargets: async () => [
        target({ connectionId: "ok-openrouter", provider: "openrouter", method: "api_key" }),
        target({ connectionId: "skip-google-oauth", provider: "google", method: "subscription" }),
        target({ connectionId: "skip-anthropic-oauth", provider: "anthropic", method: "subscription" }),
        target({ connectionId: "skip-openai-oauth", provider: "openai", method: "subscription" }),
        target({ connectionId: "skip-xai-oauth", provider: "xai", method: "subscription" }),
        target({ connectionId: "skip-github", provider: "github", method: "api_key" }),
        target({ connectionId: "skip-openai-key", provider: "openai", method: "api_key" }),
        target({ connectionId: "skip-disabled", enabled: false }),
        target({ connectionId: "skip-revoked", status: "revoked" }),
        target({ connectionId: "skip-unhealthy", healthStatus: "error" }),
      ],
      probeTarget: async (t) => {
        polled.push(t.connectionId);
      },
    });

    await expect(poller.pollOnce()).resolves.toBe(true);
    expect(polled).toEqual(["ok-openrouter"]);
  });

  it("prevents overlapping poll ticks via re-entrancy guard", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const probeTarget = vi.fn(async () => {
      await firstGate;
    });

    const poller = createAiUsagePoller({
      loadTargets: async () => [target()],
      probeTarget,
    });

    const first = poller.pollOnce();
    expect(poller.isRunning).toBe(true);

    // Overlapping poll is skipped immediately without calling probeTarget again.
    await expect(poller.pollOnce()).resolves.toBe(false);
    expect(probeTarget).toHaveBeenCalledTimes(1);

    releaseFirst();
    await expect(first).resolves.toBe(true);
    expect(poller.isRunning).toBe(false);
  });

  it("logs safe inventory errors at startup and during polling", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const failure = Object.assign(new Error("Authorization: secret"), { code: "ECONNREFUSED" });
    const { db, service } = mockInventory();
    vi.spyOn(service, "listUsageTargets").mockRejectedValue(failure);
    await startConfiguredAiUsagePoller(db, { NODE_ENV: "test", PAPERCLIP_AI_USAGE_STATE_DIR: "unused" });
    await createAiUsagePoller({
      loadTargets: async () => { throw failure; }, probeTarget: async () => {},
    }).pollOnce();
    const fields = { causeName: "Error", causeCode: "ECONNREFUSED" };
    expect(warn).toHaveBeenCalledWith(fields, "AI usage inventory unavailable at startup");
    expect(warn).toHaveBeenCalledWith(fields, "background AI usage poll failed to list connections");
  });

  it("updates passive subscription activity from inventory without a provider request", async () => {
    vi.useFakeTimers();
    const { db, service } = mockInventory();
    const t = target({ provider: "openai", method: "subscription" });
    const metadata = { provider: t.provider, method: t.method };
    type Target = Awaited<ReturnType<typeof service.listUsageTargets>>[number];
    const row = {} as Target["row"];
    const lastActivitySeconds = Date.now() / 1000 - 60;
    vi.spyOn(service, "listUsageTargets")
      .mockResolvedValueOnce([{ ...t, metadata, row, lastActivitySeconds }])
      .mockResolvedValueOnce([{ ...t, metadata, row, lastActivitySeconds: null }]);
    const probe = vi.spyOn(service, "probeBackgroundUsageTarget");
    const poller = await startConfiguredAiUsagePoller(db, { PAPERCLIP_AI_USAGE_POLL_INITIAL_DELAY_MS: "0" });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(aiUsageStore.listActivity()).toEqual([
        { companySlug: t.companySlug, accountId: t.connectionId, provider: t.provider, lastActivitySeconds },
      ]);
      await vi.advanceTimersByTimeAsync(DEFAULT_AI_USAGE_POLL_INTERVAL_MS);
      expect(aiUsageStore.listActivity()).toEqual([]);
      expect(probe).not.toHaveBeenCalled();
    } finally {
      await poller?.stop();
      aiUsageStore.clear();
    }
  });

  it("leaves cached and fresh service results to the service logger", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { db, service } = mockInventory();
    const t = target();
    const metadata = { provider: t.provider, method: t.method };
    type Target = Awaited<ReturnType<typeof service.listUsageTargets>>[number];
    const row = {} as Target["row"]; // Only the mocked probe consumes the database row.
    vi.spyOn(service, "listUsageTargets").mockResolvedValue([{ ...t, metadata, row, lastActivitySeconds: null }]);
    const probe = vi.spyOn(service, "probeBackgroundUsageTarget").mockResolvedValue({
      ...t, status: "error", errorCode: "provider_unavailable", checkedAt: new Date().toISOString(),
      limits: [], overage: null, planType: null, source: null,
    });
    const poller = await startConfiguredAiUsagePoller(db, { PAPERCLIP_AI_USAGE_POLL_INITIAL_DELAY_MS: "0" });
    try {
      await vi.advanceTimersByTimeAsync(DEFAULT_AI_USAGE_POLL_INTERVAL_MS);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(warn).not.toHaveBeenCalled();
    } finally { await poller?.stop(); }
  });

  it("reports custom returned and thrown failures once each and ignores skipped checks", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const poller = createAiUsagePoller({
      store: createAiUsageStore(),
      loadTargets: async () => [target()],
      probeTarget: vi.fn().mockResolvedValueOnce({ status: "error", errorCode: "invalid_response", message: "secret" })
        .mockRejectedValueOnce(new TypeError("Authorization: secret"))
        .mockResolvedValueOnce({ status: "unsupported", errorCode: "unsupported" })
        .mockResolvedValueOnce({ status: "unavailable", errorCode: "connection_unavailable" })
        .mockResolvedValueOnce({ status: "unavailable", errorCode: "passive_telemetry_only" }),
    });
    for (let i = 0; i < 5; i++) await poller.pollOnce();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenNthCalledWith(1, expect.objectContaining({
      provider: "openrouter", method: "api_key", companySlug: "app", connectionId: "conn-1", grantId: "grant-1",
      checkKind: "background", status: "error", errorCode: "invalid_response",
    }), "AI usage check failed");
    expect(warn).toHaveBeenNthCalledWith(2, expect.objectContaining({ causeName: "TypeError", connectionId: "conn-1" }),
      "background AI usage poll failed for connection");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
  });

  it("isolates per-connection errors, logs them, and records failures in aiUsageStore", async () => {
    const t0 = Date.parse("2026-12-13T01:00:00Z");
    const store = createAiUsageStore({ now: () => t0 });
    const onError = vi.fn();
    const succeeded: string[] = [];

    const poller = createAiUsagePoller({
      store,
      now: () => t0,
      onError,
      loadTargets: async () => [
        target({ connectionId: "conn-broken", provider: "openrouter", method: "api_key", companySlug: "app" }),
        target({ connectionId: "conn-healthy", provider: "openrouter", method: "api_key", companySlug: "app" }),
      ],
      probeTarget: async (t) => {
        if (t.connectionId === "conn-broken") {
          throw new Error("secret decrypt failed");
        }
        succeeded.push(t.connectionId);
      },
    });

    await expect(poller.pollOnce()).resolves.toBe(true);
    expect(succeeded).toEqual(["conn-healthy"]);
    expect(onError).toHaveBeenCalledTimes(1);

    const failedAccount = store.getAccount("openrouter", "conn-broken", "app");
    expect(failedAccount).toMatchObject({
      status: "unavailable",
      lastCheckFailed: true,
      checkFailureCount: 1,
      unavailableReason: "provider_unavailable",
    });
  });

  it("stops cleanly mid-tick and cancels remaining targets", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const probed: string[] = [];

    const poller = createAiUsagePoller({
      loadTargets: async () => [
        target({ connectionId: "conn-1" }),
        target({ connectionId: "conn-2" }),
      ],
      probeTarget: async (t) => {
        probed.push(t.connectionId);
        if (t.connectionId === "conn-1") {
          await firstGate;
        }
      },
    });

    const tick = poller.pollOnce();
    // Wait a microtask so conn-1 has started.
    await Promise.resolve();
    const stopping = poller.stop();
    releaseFirst();
    await stopping;
    await tick;

    expect(probed).toEqual(["conn-1"]);
    await expect(poller.pollOnce()).resolves.toBe(false);
  });
});
