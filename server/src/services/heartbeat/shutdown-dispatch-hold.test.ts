import { afterEach, describe, expect, it, vi } from "vitest";
import { closeProcessRunAdmission, resetProcessRunAdmissionForTests } from "./run-admission.js";
import { holdDispatchDuringShutdown } from "./shutdown-dispatch-hold.js";

const stillRunning = async () => true;

describe("holdDispatchDuringShutdown", () => {
  afterEach(() => resetProcessRunAdmissionForTests());

  it("lets dispatch proceed while the server is not shutting down", async () => {
    const onHeld = vi.fn(async () => undefined);
    const isRunStillRunning = vi.fn(stillRunning);
    await expect(holdDispatchDuringShutdown({ signal: new AbortController().signal, onHeld, isRunStillRunning }))
      .resolves.toBeUndefined();
    expect(onHeld).not.toHaveBeenCalled();
    expect(isRunStillRunning).not.toHaveBeenCalled();
  });

  it("never releases a running run once shutdown has closed run admission", async () => {
    closeProcessRunAdmission();
    const onHeld = vi.fn(async () => undefined);
    const isRunStillRunning = vi.fn(stillRunning);
    let settled = false;
    void holdDispatchDuringShutdown({ signal: new AbortController().signal, onHeld, isRunStillRunning, recheckMs: 5 })
      .catch(() => undefined).finally(() => { settled = true; });
    await vi.waitFor(() => expect(isRunStillRunning.mock.calls.length).toBeGreaterThan(2));
    expect(onHeld).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
  });

  it("rejects once the shutdown drain has settled the held run", async () => {
    let running = true;
    const held = holdDispatchDuringShutdown({ signal: new AbortController().signal, onHeld: async () => undefined,
      isRunStillRunning: async () => running, isShuttingDown: () => true, recheckMs: 5 });
    running = false;
    await expect(held).rejects.toThrow("settled by server shutdown");
  });

  it("rejects with the stop reason when a held run is stopped", async () => {
    const controller = new AbortController();
    const held = holdDispatchDuringShutdown({ signal: controller.signal, onHeld: async () => undefined,
      isRunStillRunning: stillRunning, isShuttingDown: () => true });
    const reason = new Error("Interrupted by graceful server shutdown (SIGTERM)");
    controller.abort(reason);
    await expect(held).rejects.toBe(reason);
  });

  it("rejects at once when the run was already stopped", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stopped"));
    await expect(holdDispatchDuringShutdown({ signal: controller.signal, onHeld: async () => undefined,
      isRunStillRunning: stillRunning, isShuttingDown: () => true })).rejects.toThrow("stopped");
  });
});
