import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROVIDER_RATE_LIMITS_SCHEMA } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startUsageCheckpoint } from "./ai-usage-checkpoint.js";
import { createAiUsageStore, type RunObservationInput } from "./ai-usage-store.js";

const account = { provider: "openai" as const, companySlug: "alpha", accountId: "conn-1" };
const start = Date.parse("2026-12-14T00:00:00Z");
const reset = new Date(start + 4 * 3600_000).toISOString();
function run(at: number, percent: number): RunObservationInput {
  return { ...account, snapshot: {
    schema: PROVIDER_RATE_LIMITS_SCHEMA, provider: account.provider, credits: null, limitReached: null,
    observedAt: new Date(at).toISOString(),
    windows: [{ id: "codex.primary", label: "Weekly", shortLabel: "7d", windowMinutes: 10080,
      usedPercent: percent, resetsAt: reset, status: null }],
  } };
}

describe("durable quota readings", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "quota-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("restores the measured plan age independently of newer window samples", async () => {
    let now = start;
    const store = createAiUsageStore({ now: () => now });
    const stop = await startUsageCheckpoint(dir, store, [account]);
    const initial = run(now, 4);
    initial.snapshot.planType = "promax";
    store.recordRunObservation(initial);
    now += 10 * 60_000;
    store.recordRunObservation(run(now, 5));
    await stop();
    const restored = createAiUsageStore({ now: () => now });
    const finish = await startUsageCheckpoint(dir, restored, [account]);
    expect(restored.listAccounts()[0]).toMatchObject({ planType: "promax", planObservedAt: initial.snapshot.observedAt });
    now += 21 * 60_000;
    expect(restored.listAccounts()[0]).toMatchObject({ planType: null, windows: [{ status: "ok" }] });
    await finish();
  });

  it("keeps the newest report, history, original age and failed checks across restart", async () => {
    let clock = start;
    const store = createAiUsageStore({ now: () => clock });
    const stop = await startUsageCheckpoint(dir, store, [account]);
    store.recordRunObservation(run(clock, 1));
    clock += 3600_000;
    store.recordRunObservation(run(clock, 5));
    store.recordCheckObservation({ ...account, usage: {
      checkedAt: new Date(clock).toISOString(), limits: [], status: "unavailable", errorCode: "authentication_required",
    } });
    await stop();
    expect(await readdir(dir)).toEqual(["usage-v1.json"]);
    if (process.platform !== "win32") expect((await stat(join(dir, "usage-v1.json"))).mode & 0o777).toBe(0o600);
    const other = createAiUsageStore({ now: () => clock });
    const finish = await startUsageCheckpoint(dir, other, [account]);
    expect(other.listAccounts()).toEqual(store.listAccounts());
    expect(other.listAccounts()[0]).toMatchObject({
      lastCheckFailed: true, checkFailureCount: 1, unavailableReason: "authentication_required",
      windows: [{ usedPercent: 5, status: "ok", forecast: { burnRatePercentPerHour1h: 4 } }],
    });
    clock += 31 * 60_000;
    expect(other.listAccounts()[0]!.windows[0]!.status).toBe("stale");
    await finish();
  });

  it("retains zero counts and disabled buckets without percentages after restart", async () => {
    const google = { ...account, provider: "google" as const };
    const store = createAiUsageStore({ now: () => start });
    const stop = await startUsageCheckpoint(dir, store, [google]);
    const snapshot = run(start, 90).snapshot;
    snapshot.provider = "google";
    const entry = { ...snapshot.windows[0]!, usedPercent: null, resetsAt: null };
    snapshot.windows = [
      { ...entry, id: "google.gemini-5h", remainingAmount: 0 },
      { ...entry, id: "google.3p-weekly", disabled: true },
    ];
    store.recordRunObservation({ ...google, snapshot });
    await stop();
    const restored = createAiUsageStore({ now: () => start });
    const finish = await startUsageCheckpoint(dir, restored, [google]);
    expect(restored.listAccounts()[0]?.windows).toMatchObject([
      { remainingAmount: 0, usedPercent: null }, { disabled: true, usedPercent: null },
    ]);
    await finish();
  });

  it("does not restore a removed connection to a different company or a new provider", async () => {
    const store = createAiUsageStore({ now: () => start });
    const stop = await startUsageCheckpoint(dir, store, [account]);
    store.recordRunObservation(run(start, 25));
    await stop();
    const restored = createAiUsageStore({ now: () => start });
    const finish = await startUsageCheckpoint(dir, restored, [
      { ...account, companySlug: "beta" }, { ...account, provider: "google" },
    ]);
    for (const row of restored.listAccounts()) {
      expect(row.windows).toEqual([]);
      expect(row.lastObservedAt).toBeNull();
    }
    expect(restored.getAccount("openai", account.accountId, "alpha")).toBeNull();
    await finish();
  });

  it("recovers from an invalid file and removes disconnected accounts on the next inventory", async () => {
    const path = join(dir, "usage-v1.json");
    await writeFile(path, "{truncated");
    const store = createAiUsageStore({ now: () => start });
    const stop = await startUsageCheckpoint(dir, store, [account]);
    expect(store.listAccounts()[0]!.windows).toHaveLength(0);
    store.recordRunObservation(run(start, 28));
    store.syncConnections([]);
    await stop();
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual([]);
  });
});
