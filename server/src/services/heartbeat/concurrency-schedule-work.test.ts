import { afterEach, describe, expect, it, vi } from "vitest";
import { installDatabaseWorkSignals } from "@paperclipai/db/work-signals";
import { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { registerConcurrencyScheduleWork } from "./concurrency-schedule-work.js";

type Row = { id: string; runtimeConfig: Record<string, unknown> };

function fakeDb(rows: () => Row[]) {
  const reads = vi.fn(async () => rows());
  const chain = { from: () => chain, where: () => chain, orderBy: () => chain, limit: reads };
  const execute = vi.fn(async () => [{ xid: "42", status: "committed" }]);
  type FakeDb = { execute: typeof execute; select: () => typeof chain;
    transaction(callback: (tx: object) => Promise<unknown>): Promise<unknown> };
  const db: FakeDb = installDatabaseWorkSignals<FakeDb>({ execute, select: () => chain,
    async transaction(callback) { return callback({ execute, transaction: db.transaction }); } } as FakeDb);
  return { db, reads };
}
const scheduled = (id: string, timezone: string, end = "08:00"): Row => ({ id, runtimeConfig: { heartbeat: {
  maxConcurrentRuns: 4, concurrencySchedule: { timezone, windows: [{ start: "18:00", end, maxConcurrentRuns: 2 }] } } } });

describe("concurrency schedule wake", () => {
  let stop: (() => Promise<void>) | undefined;
  afterEach(async () => { await stop?.(); stop = undefined; vi.useRealTimers(); });

  async function start(rows: () => Row[], options: { suppressed?: boolean; canRun?: () => boolean } = {}) {
    const { db, reads } = fakeDb(rows);
    const started: Array<{ agentId: string; at: string }> = [];
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => errors.push(error) });
    const work = registerConcurrencyScheduleWork(db as never, coordinator, {
      startNextQueuedRunForAgent: async agentId => { started.push({ agentId, at: new Date().toISOString() }); },
      schedulingSuppressed: async () => options.suppressed ?? false,
    }, options.canRun ?? (() => true));
    await work.ready;
    stop = async () => { await work.stop(); await coordinator.stop(); };
    const notifyAgentTimers = () => db.transaction(tx => notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers));
    return { coordinator, work, started, errors, reads, notifyAgentTimers };
  }

  it("wakes once at the earliest cap rise and starts only the affected agents", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: new Date("2026-06-01T21:00:00Z") });
    // Brisbane (UTC+10) rises at 22:00Z; Berlin (UTC+2 in June) at 06:00Z next day.
    const s = await start(() => [scheduled("brisbane", "Australia/Brisbane"), scheduled("berlin", "Europe/Berlin")]);
    expect(s.coordinator.nextWakeAt()).toBe(Date.parse("2026-06-01T22:00:00Z"));
    await vi.advanceTimersByTimeAsync(60 * 60_000 - 1);
    expect(s.started).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.started).toEqual([{ agentId: "brisbane", at: "2026-06-01T22:00:00.000Z" }]);
    expect(s.coordinator.nextWakeAt()).toBe(Date.parse("2026-06-02T06:00:00Z"));
    await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
    expect(s.started.map(e => e.agentId)).toEqual(["brisbane", "berlin"]);
    expect(s.started[1].at).toBe("2026-06-02T06:00:00.000Z");
    expect(s.errors).toEqual([]);
  });

  it("does no periodic work when no agent has a schedule", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: new Date("2026-06-01T12:00:00Z") });
    const s = await start(() => []);
    expect(s.coordinator.nextWakeAt()).toBeNull();
    const reads = s.reads.mock.calls.length;
    await vi.advanceTimersByTimeAsync(48 * 60 * 60_000);
    expect(s.reads).toHaveBeenCalledTimes(reads);
    expect(s.started).toEqual([]);
  });

  it("recomputes the deadline on an agent timer notification (configuration change)", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: new Date("2026-06-01T12:00:00Z") });
    let rows: Row[] = [];
    const s = await start(() => rows);
    expect(s.coordinator.nextWakeAt()).toBeNull();
    rows = [scheduled("utc", "UTC", "13:00")];
    await s.notifyAgentTimers();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(s.coordinator.nextWakeAt()).toBe(Date.parse("2026-06-01T13:00:00Z"));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(s.started).toEqual([{ agentId: "utc", at: "2026-06-01T13:00:00.000Z" }]);
  });

  it("does not start runs while scheduling is suppressed", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: new Date("2026-06-01T07:59:00Z") });
    const s = await start(() => [scheduled("utc", "UTC")], { suppressed: true });
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(s.started).toEqual([]);
    expect(s.coordinator.nextWakeAt()).toBe(Date.parse("2026-06-02T08:00:00Z"));
  });
});
