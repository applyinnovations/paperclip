import { describe, expect, it } from "vitest";
import { runBudgetPolicyWrite } from "./budget-policy-write-queue.js";

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

describe("runBudgetPolicyWrite", () => {
  it("runs one company's writes one at a time, in order", async () => {
    const db = {};
    const log: string[] = [];
    const first = gate();
    const a = runBudgetPolicyWrite(db, "c1", async () => { log.push("a:start"); await first.opened; log.push("a:end"); return "a"; });
    const b = runBudgetPolicyWrite(db, "c1", async () => { log.push("b:start"); return "b"; });
    const c = runBudgetPolicyWrite(db, "c1", async () => { log.push("c:start"); return "c"; });
    await tick();
    expect(log).toEqual(["a:start"]);
    first.open();
    await expect(Promise.all([a, b, c])).resolves.toEqual(["a", "b", "c"]);
    expect(log).toEqual(["a:start", "a:end", "b:start", "c:start"]);
  });

  it("does not make other companies or other databases wait", async () => {
    const db = {};
    const held = gate();
    const blocked = runBudgetPolicyWrite(db, "c1", async () => { await held.opened; return "c1"; });
    await expect(runBudgetPolicyWrite(db, "c2", async () => "c2")).resolves.toBe("c2");
    await expect(runBudgetPolicyWrite({}, "c1", async () => "other-db")).resolves.toBe("other-db");
    held.open();
    await expect(blocked).resolves.toBe("c1");
  });

  it("passes a failed write's error to its caller and still runs the next write", async () => {
    const db = {};
    const failed = runBudgetPolicyWrite(db, "c1", async () => { throw new Error("40001"); });
    const next = runBudgetPolicyWrite(db, "c1", async () => "next");
    await expect(failed).rejects.toThrow("40001");
    await expect(next).resolves.toBe("next");
    await expect(runBudgetPolicyWrite(db, "c1", async () => "after")).resolves.toBe("after");
  });
});
