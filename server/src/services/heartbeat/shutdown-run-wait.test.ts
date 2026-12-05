import { describe, expect, it, vi } from "vitest";
import {
  readShutdownRunDrainTimeoutMs,
  waitForRunningRunsToFinish,
  type ShutdownWaitRun,
} from "./shutdown-run-wait.js";

function harness(rows: ShutdownWaitRun[]) {
  const live = new Set(rows.map(row => row.id));
  const byId = new Map(rows.map(row => [row.id, row]));
  const executions = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  for (const row of rows) {
    let resolve!: () => void;
    const promise = new Promise<void>(r => { resolve = r; });
    executions.set(row.id, { promise, resolve });
  }
  const log = { info: vi.fn() };
  return {
    log,
    finish(id: string, status: string) {
      byId.set(id, { ...byId.get(id)!, status });
      live.delete(id);
      executions.get(id)!.resolve();
    },
    deps: {
      listLiveRunIds: () => [...live],
      readRuns: async (ids: string[]) => ids.flatMap(id => byId.get(id) ? [byId.get(id)!] : []),
      listExecutionPromises: () => [...live].map(id => executions.get(id)!.promise),
      log,
      pollMs: 20,
    },
  };
}

const legacy = (id: string): ShutdownWaitRun => ({ id, status: "running", runtimeMode: "legacy", adapterType: "claude_local" });

describe("readShutdownRunDrainTimeoutMs", () => {
  it("is off unless a positive number of seconds is set", () => {
    expect(readShutdownRunDrainTimeoutMs({})).toBe(0);
    expect(readShutdownRunDrainTimeoutMs({ PAPERCLIP_SHUTDOWN_RUN_DRAIN_TIMEOUT_SEC: "" })).toBe(0);
    expect(readShutdownRunDrainTimeoutMs({ PAPERCLIP_SHUTDOWN_RUN_DRAIN_TIMEOUT_SEC: "0" })).toBe(0);
    expect(readShutdownRunDrainTimeoutMs({ PAPERCLIP_SHUTDOWN_RUN_DRAIN_TIMEOUT_SEC: "-5" })).toBe(0);
    expect(readShutdownRunDrainTimeoutMs({ PAPERCLIP_SHUTDOWN_RUN_DRAIN_TIMEOUT_SEC: "soon" })).toBe(0);
    expect(readShutdownRunDrainTimeoutMs({ PAPERCLIP_SHUTDOWN_RUN_DRAIN_TIMEOUT_SEC: " 1200 " })).toBe(1_200_000);
  });
});

describe("waitForRunningRunsToFinish", () => {
  it("returns at once when nothing is running", async () => {
    const h = harness([]);
    await expect(waitForRunningRunsToFinish(h.deps, { signal: "SIGTERM", timeoutMs: 60_000 }))
      .resolves.toMatchObject({ finishedDuringDrain: 0, stillRunningAtDeadline: 0 });
  });

  it("returns as soon as the last run finishes and logs each finished run", async () => {
    const h = harness([legacy("a"), legacy("b")]);
    const wait = waitForRunningRunsToFinish({ ...h.deps, pollMs: 60_000 }, { signal: "SIGTERM", timeoutMs: 60_000 });
    await vi.waitFor(() => expect(h.log.info).toHaveBeenCalledTimes(1));
    h.finish("a", "succeeded");
    h.finish("b", "failed");
    const result = await wait;
    expect(result).toMatchObject({ finishedDuringDrain: 2, stillRunningAtDeadline: 0, stillRunningRunIds: [] });
    expect(result.durationMs).toBeLessThan(10_000);
    expect(h.log.info).toHaveBeenCalledWith(expect.objectContaining({ runId: "a", status: "succeeded" }),
      "run finished during shutdown run drain");
    expect(h.log.info).toHaveBeenCalledWith(expect.objectContaining({ runId: "b", status: "failed" }),
      "run finished during shutdown run drain");
  });

  it("stops at the deadline and reports what is still running", async () => {
    const h = harness([legacy("a"), legacy("stuck")]);
    const wait = waitForRunningRunsToFinish(h.deps, { signal: "SIGTERM", timeoutMs: 200 });
    h.finish("a", "succeeded");
    await expect(wait).resolves.toMatchObject({
      finishedDuringDrain: 1,
      finishedRunIds: ["a"],
      stillRunningAtDeadline: 1,
      stillRunningRunIds: ["stuck"],
    });
    expect(h.log.info).toHaveBeenLastCalledWith(
      expect.objectContaining({ finishedDuringDrain: 1, stillRunningAtDeadline: 1, timeoutMs: 200 }),
      "shutdown run drain wait complete",
    );
  });

  it("does not wait for native runner runs that the drain suspends for adoption", async () => {
    const h = harness([{ id: "native", status: "running", runtimeMode: "native", adapterType: "paperclip_runner" }]);
    await expect(waitForRunningRunsToFinish(h.deps, { signal: "SIGTERM", timeoutMs: 60_000 }))
      .resolves.toMatchObject({ finishedDuringDrain: 0, stillRunningAtDeadline: 0 });
  });
});
