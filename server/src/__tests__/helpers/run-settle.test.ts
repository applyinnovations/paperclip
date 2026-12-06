import { describe, expect, it } from "vitest";
import { waitForRunToSettle } from "./run-settle.js";

type Run = { id: string; status: string };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

async function flushMacrotask() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

// A fake heartbeat service: getRun returns the current row, and each
// drainActiveRunExecutions() call waits on its own gate that the test opens.
function fakeHeartbeat(initialStatus: string) {
  const state = { status: initialStatus };
  const drains: Array<ReturnType<typeof deferred>> = [];
  return {
    state,
    drains,
    heartbeat: {
      async getRun(runId: string): Promise<Run> {
        return { id: runId, status: state.status };
      },
      drainActiveRunExecutions(): Promise<void> {
        const gate = deferred();
        drains.push(gate);
        return gate.promise;
      },
    },
  };
}

describe("waitForRunToSettle", () => {
  it("does not return a terminal run until its execution has drained", async () => {
    // The terminal status is already written, but the completion side
    // effects (issue release, recovery follow-ups) are still running.
    const { heartbeat, drains } = fakeHeartbeat("succeeded");
    let settled: Run | null = null;
    const waiting = waitForRunToSettle(heartbeat, "run-1").then((run) => {
      settled = run;
    });

    await flushMacrotask();
    expect(drains).toHaveLength(1);
    expect(settled).toBeNull();

    drains[0]!.resolve();
    await waiting;
    expect(settled).toEqual({ id: "run-1", status: "succeeded" });
  });

  it("drains again after a running run becomes terminal", async () => {
    const { heartbeat, drains, state } = fakeHeartbeat("running");
    let settled: Run | null = null;
    const waiting = waitForRunToSettle(heartbeat, "run-2").then((run) => {
      settled = run;
    });

    await flushMacrotask();
    expect(drains).toHaveLength(1);
    state.status = "succeeded";
    drains[0]!.resolve();

    await flushMacrotask();
    await flushMacrotask();
    expect(drains).toHaveLength(2);
    expect(settled).toBeNull();

    drains[1]!.resolve();
    await waiting;
    expect(settled).toEqual({ id: "run-2", status: "succeeded" });
  });
});
