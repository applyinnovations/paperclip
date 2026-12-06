import type { Db } from "@paperclipai/db";
import { describe, expect, it, vi } from "vitest";

const stop = vi.hoisted(() => vi.fn(async () => null));
vi.mock("../../../services/heartbeat.js", () => ({ heartbeatService: () => ({ agentInvocationStopBlocker: stop }) }));
const saveContinuations = vi.hoisted(() => vi.fn(async () => 0));
vi.mock("../../../services/heartbeat/pause-wake-intents.js", () => ({ savePauseStopContinuations: saveContinuations }));
vi.mock("../../../services/agent-harness-verification.js", () => ({ agentHarnessVerificationService: () => ({ verify: vi.fn() }) }));
import { createLifecycleDriver } from "../../../services/agent-lifecycle-driver.js";

describe("lifecycle host stop scope", () => {
  it("pauses only the requested agent without loading its company peers", async () => {
    // The pause stamps its cause on the agent's own runs (one update), never a peer lookup.
    const update = vi.fn(() => ({ set: () => ({ where: async () => [] }) }));
    const db = { select: vi.fn(() => { throw new Error("No peer lookup expected"); }), update } as unknown as Db;
    const driver = createLifecycleDriver(db, {} as never);
    expect(await driver.runHost({ id: "target", companyId: "company", lifecycleState: "pausing", lifecycleHolds: ["manual"],
      lifecycleVersion: 2, lifecycleRequiredPluginIds: [], lifecycleError: null, lifecycleOperation: null } as never)).toBe("complete");
    expect(update).toHaveBeenCalledOnce();
    // A pause keeps the messages it deferred (work-intent outbox).
    expect(stop).toHaveBeenCalledWith(["target"], "Agent lifecycle stop requested", expect.objectContaining({ preservePauseDeferred: true }));
    // Resuming continues only this agent's own stopped runs.
    expect(saveContinuations).toHaveBeenCalledWith(db, expect.objectContaining({ companyId: "company", agentId: "target",
      holds: ["manual"] }));
    expect(db.select).not.toHaveBeenCalled();
  });
});
