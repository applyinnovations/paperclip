import { describe, expect, it } from "vitest";
import {
  findCycleCreatingBlockers,
  planBlockingCycleRepair,
  type BlockingEdge,
} from "./issue-blocking-graph.js";

let seq = 0;
function edge(blocker: string, blocked: string, createdAtMs: number): BlockingEdge {
  seq += 1;
  return {
    id: `e${String(seq).padStart(3, "0")}`,
    blockerIssueId: blocker,
    blockedIssueId: blocked,
    createdAt: new Date(createdAtMs),
  };
}

describe("findCycleCreatingBlockers", () => {
  it("flags only candidates that the issue already transitively blocks", () => {
    // parent blocks child, child blocks grandchild
    const edges = [edge("parent", "child", 1), edge("child", "grandchild", 2)];
    expect(findCycleCreatingBlockers(edges, "parent", ["child", "grandchild", "other"]))
      .toEqual(["child", "grandchild"]);
    expect(findCycleCreatingBlockers(edges, "grandchild", ["parent"])).toEqual([]);
  });

  it("treats a self-blocker as cyclic and tolerates existing cycles", () => {
    const edges = [edge("a", "b", 1), edge("b", "a", 2)];
    expect(findCycleCreatingBlockers(edges, "a", ["a", "c"])).toEqual(["a"]);
    expect(findCycleCreatingBlockers(edges, "c", ["a", "b"])).toEqual([]);
  });
});

describe("planBlockingCycleRepair", () => {
  it("returns nothing for an acyclic graph", () => {
    expect(planBlockingCycleRepair([edge("a", "b", 1), edge("b", "c", 2), edge("a", "c", 3)])).toEqual([]);
  });

  it("breaks a two-issue deadlock at the newest edge", () => {
    const older = edge("a", "b", 1);
    const newer = edge("b", "a", 2);
    expect(planBlockingCycleRepair([older, newer])).toEqual([newer]);
  });

  it("breaks every independent cycle and long cycles once", () => {
    const longCycle = [edge("a", "b", 1), edge("b", "c", 5), edge("c", "a", 3)];
    const pair = [edge("x", "y", 10), edge("y", "x", 9)];
    const removed = planBlockingCycleRepair([...longCycle, ...pair, edge("c", "z", 20)]);
    expect(removed.map((e) => e.id).sort()).toEqual([longCycle[1]!.id, pair[0]!.id].sort());
  });

  it("removes enough edges for overlapping cycles to become acyclic", () => {
    const edges = [
      edge("a", "b", 1),
      edge("b", "a", 2),
      edge("b", "c", 3),
      edge("c", "a", 4),
    ];
    const removed = new Set(planBlockingCycleRepair(edges).map((e) => e.id));
    const remaining = edges.filter((e) => !removed.has(e.id));
    expect(planBlockingCycleRepair(remaining)).toEqual([]);
    expect(removed.size).toBe(2);
  });

  it("only repairs cycles upstream of scoped issues", () => {
    const upstreamCycle = [edge("a", "b", 1), edge("b", "a", 2)];
    const unrelatedCycle = [edge("x", "y", 3), edge("y", "x", 4)];
    const edges = [...upstreamCycle, ...unrelatedCycle, edge("a", "release", 5)];
    expect(planBlockingCycleRepair(edges, ["release"])).toEqual([upstreamCycle[1]]);
    expect(planBlockingCycleRepair(edges, ["unrelated"])).toEqual([]);
  });
});
