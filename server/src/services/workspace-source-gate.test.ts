import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { createProcessMetricsRegistry } from "../process-metrics.js";
import { logger } from "../middleware/logger.js";
import { withWorkspaceSweep, withWorkspaceSourceLocks, workspaceSourceLockWaiters } from "./workspace-source-lock.js";

const { checkout, claim } = vi.hoisted(() => ({ checkout: vi.fn(), claim: vi.fn() }));
vi.mock("@paperclipai/db", async importOriginal => ({
  ...await importOriginal<typeof import("@paperclipai/db")>(), withDedicatedDbConnection: checkout,
}));
vi.mock("./workspace-source-holds.js", () => ({
  beginWorkspaceSourceHolder: vi.fn(), endWorkspaceSourceHolder: vi.fn(),
  claimWorkspaceSourceHold: claim, releaseWorkspaceSourceHolds: vi.fn(), markWorkspaceSourceHoldsLost: vi.fn(),
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const project = { companyId: "company", projectIds: ["project"] };
const transaction = { execute: async () => [{ acquired: true }] };
const connection = { transaction: async (run: (tx: typeof transaction) => Promise<unknown>) => run(transaction) };
beforeEach(() => {
  vi.useFakeTimers();
  checkout.mockImplementation((_db, run) => run(connection));
  claim.mockResolvedValue({ claimed: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each(["checkout", "BEGIN", "hold"])("expires a stalled %s, wakes a waiter and fences late completion", async stage => {
  const db = {} as Db;
  const stall = deferred();
  const action = vi.fn(async () => "stale");
  if (stage === "checkout") checkout.mockImplementationOnce(async (_db, run) => { await stall.promise; return run(connection); });
  if (stage === "BEGIN") checkout.mockImplementationOnce((_db, run) => run({
    transaction: async (start: (tx: typeof transaction) => unknown) => { await stall.promise; return start(transaction); },
  }));
  if (stage === "hold") claim.mockImplementationOnce(async () => { await stall.promise; return { claimed: true }; });
  vi.stubEnv("PAPERCLIP_WORKSPACE_SOURCE_LOCK_WAIT_MS", "100");
  const failure = vi.fn();
  const owner = withWorkspaceSourceLocks(db, project, action).catch(failure);
  await vi.advanceTimersByTimeAsync(10);
  const waiter = withWorkspaceSourceLocks(db, project, async () => "next");
  expect(workspaceSourceLockWaiters(db)).toBe(1);
  await vi.advanceTimersByTimeAsync(90);
  expect(failure).toHaveBeenCalledWith(expect.objectContaining({ message: "workspace_source_busy" }));
  await owner;
  expect(await waiter).toBe("next");
  stall.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(action).not.toHaveBeenCalled();
  expect(workspaceSourceLockWaiters(db)).toBe(0);
});

it("does not claim a project gate after a nested wait outlives the owning issue transaction", async () => {
  const db = {} as Db;
  const release = deferred();
  const blocker = withWorkspaceSourceLocks(db, project, async () => release.promise);
  let nested!: Promise<unknown>;
  const action = vi.fn(async () => "stale");
  await withWorkspaceSourceLocks(db, { companyId: project.companyId, issueIds: ["issue"] }, async () => {
    nested = withWorkspaceSourceLocks(db, project, action).catch(error => error);
    expect(workspaceSourceLockWaiters(db)).toBe(1);
  });
  release.resolve();
  await blocker;
  await nested;
  expect(action).not.toHaveBeenCalled();
  await expect(withWorkspaceSourceLocks(db, project, async () => "next", true)).resolves.toBe("next");
});

it("reports the blocked owner and queued waiter only while the gate is live", async () => {
  const db = {} as Db;
  const registry = createProcessMetricsRegistry({ db });
  const age = () => registry.getSingleMetricAsString("paperclip_workspace_source_gate_age_seconds");
  const waiters = () => registry.getSingleMetricAsString("paperclip_workspace_source_lock_waiters");
  const key = "managed_project_source:company:project";
  const warn = vi.spyOn(logger, "warn");
  const debug = vi.spyOn(logger, "debug");
  const stall = deferred();
  checkout.mockImplementationOnce(async (_db, run) => { await stall.promise; return run(connection); });
  vi.stubEnv("PAPERCLIP_WORKSPACE_SOURCE_LOCK_WAIT_MS", "900000");
  const owner = withWorkspaceSourceLocks(db, project, async () => "owner");
  const waiter = withWorkspaceSourceLocks(db, project, async () => "next");
  await vi.advanceTimersByTimeAsync(600_000);
  expect(await age()).toContain(`{key="${key}"} 600`);
  expect(await waiters()).toContain(`{key="${key}"} 1`);
  const details = { key, holderId: expect.any(String), caller: expect.stringContaining("workspace-source-gate.test") };
  expect(debug).toHaveBeenCalledWith(expect.objectContaining(details), "workspace source gate claimed");
  expect(warn.mock.calls.filter(([, message]) => message === "workspace source gate held for a long time")).toHaveLength(2);
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({ ...details, stage: "connecting", waiters: 1 }),
    "workspace source gate held for a long time");
  stall.resolve();
  await Promise.all([owner, waiter]);
  expect(debug).toHaveBeenCalledWith(expect.objectContaining({ ...details, stage: "leased" }), "workspace source gate released");
  expect(await age()).not.toContain(key);
  expect(await waiters()).not.toContain(key);
});

it("counts quarantine once per sweep and signals once until a successful claim", async () => {
  const db = {} as Db;
  const registry = createProcessMetricsRegistry({ db });
  const name = "paperclip_workspace_source_quarantine_persistent";
  const metric = () => registry.getSingleMetricAsString(name);
  const key = "managed_project_source:company:project";
  const reason = "hold_record_unreadable";
  const sample = name + `{key="${key}",reason="${reason}"}`;
  const error = vi.spyOn(logger, "error");
  const attempt = () => withWorkspaceSourceLocks(db, project, async () => "ok");
  claim.mockResolvedValue({ claimed: false, previous: null, reason });
  await expect(attempt()).rejects.toMatchObject({ reason });
  const firstSeenAt = new Date().toISOString();
  for (let sweeps = 1; sweeps <= 5; sweeps++) {
    await withWorkspaceSweep(async () => {
      await expect(attempt()).rejects.toMatchObject({ reason });
      await expect(attempt()).rejects.toMatchObject({ reason });
    });
    if (sweeps < 3) {
      expect(await metric()).not.toContain(name + "{");
      expect(error).not.toHaveBeenCalled();
    } else {
      expect(await metric()).toContain(sample + " " + sweeps);
      expect(error).toHaveBeenCalledExactlyOnceWith({
        event: "workspace_source.quarantine_persistent", key, reason, sweeps: 3, firstSeenAt,
      }, "workspace source quarantine persisted across sweeps");
    }
    await vi.advanceTimersByTimeAsync(1);
  }
  claim.mockResolvedValue({ claimed: true });
  await expect(attempt()).resolves.toBe("ok");
  expect(await metric()).not.toContain(name + "{");

  claim.mockResolvedValue({ claimed: false, previous: null, reason });
  for (let i = 0; i < 3; i++) {
    await withWorkspaceSweep(async () => { await expect(attempt()).rejects.toMatchObject({ reason }); });
  }
  expect(await metric()).toContain(sample + " 3");
  expect(error).toHaveBeenCalledTimes(2);
});
