import { beforeEach, describe, expect, it, vi } from "vitest";

const signals = vi.hoisted(() => [] as Array<[string, string | undefined]>);
vi.mock("./delivery-work-notifications.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./delivery-work-notifications.js")>()),
  notifyDeliveryWork: async (_transaction: object, queue: string, hint?: string) => { signals.push([queue, hint]); },
}));

const { notifyAgentConfigurationDispatch, notifyAgentStatusDispatch, notifyRunDispatch } = await import("./run-dispatch-notifications.js");

const TASK_QUEUES = ["stranded-assignments", "assigned-work-invariant", "resolved-dependencies", "stale-issue-locks"];
const company = JSON.stringify({ companyId: "company-1" });

describe("run dispatch notifications", () => {
  beforeEach(() => { signals.length = 0; });

  it("wakes the company recovery and dispatch queues on an agent configuration write, but no task queue", async () => {
    await notifyAgentConfigurationDispatch({}, { companyId: "company-1" });
    expect(signals).toEqual([
      ["orphan-blockers", company], ["cancelled-blockers", company], ["active-recovery-actions", company], ["task-watchdogs", company],
      ["native-process-sessions", company], ["execution-replacement", company], ["queued-run-dispatch", company],
    ]);
    expect(signals.filter(([queue]) => TASK_QUEUES.includes(queue))).toEqual([]);
  });

  // APP-6399: resuming a paused agent must deliver the issue_blocker_cancelled
  // wakes held back while it was paused, without waiting for another write.
  it("wakes the cancelled-blockers queue for the company on an agent status change", async () => {
    await notifyAgentStatusDispatch({}, { companyId: "company-1", agentId: "agent-1" });
    expect(signals).toContainEqual(["cancelled-blockers", company]);
  });

  it("still wakes every task queue with the company hint for a company run dispatch", async () => {
    await notifyRunDispatch({}, { companyId: "company-1" });
    for (const queue of TASK_QUEUES) expect(signals).toContainEqual([queue, JSON.stringify({ companyId: "company-1" })]);
    for (const queue of ["native-process-sessions", "execution-replacement", "queued-run-dispatch"]) {
      expect(signals).toContainEqual([queue, company]);
    }
  });
});
