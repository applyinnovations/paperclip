import { expect, it, vi } from "vitest";
import { publishLiveEvent } from "./live-events.js";
import { createSidebarBadgeReader } from "./sidebar-badge-cache.js";

const board = { type: "board", userId: "alice", source: "session" } as const;
const empty = { inbox: 0, approvals: 0, failedRuns: 0, joinRequests: 0 };

it("coalesces identical reads and isolates companies, viewers and delegated access", async () => {
  const read = createSidebarBadgeReader();
  const load = vi.fn(async () => empty);
  const pending = read("a", board, load);
  const shared = read("a", { ...board }, load);
  expect(load).toHaveBeenCalledTimes(1);
  expect((await pending).source).toBe("miss");
  expect((await shared).source).toBe("shared");
  await read("b", board, load);
  await read("a", { ...board, userId: "bob" }, load);
  await read("a", { ...board, isInstanceAdmin: true }, load);
  await read("a", { ...board, authorizingUserId: "bob" }, load);
  expect(load).toHaveBeenCalledTimes(5);
  publishLiveEvent({ companyId: "a", type: "activity.logged", payload: { entityType: "join_request" } });
  expect((await read("b", board, load)).source).toBe("hit");
  expect((await read("a", board, load)).source).toBe("miss");
});

it("detaches invalidated reads and never caches failures", async () => {
  const read = createSidebarBadgeReader();
  let resolve!: (value: typeof empty) => void;
  const stale = new Promise<typeof empty>(done => { resolve = done; });
  const old = read("a", board, () => stale);
  publishLiveEvent({ companyId: "a", type: "heartbeat.run.status" });
  const fresh = { ...empty, inbox: 1, failedRuns: 1 };
  await read("a", board, async () => fresh);
  resolve(empty);
  await old;
  expect((await read("a", board, async () => empty)).badges).toEqual(fresh);
  publishLiveEvent({ companyId: "a", type: "activity.logged" });
  await expect(read("a", board, async () => { throw new Error("offline"); })).rejects.toThrow("offline");
  expect((await read("a", board, async () => empty)).source).toBe("miss");
});

it("expires reads after three seconds and evicts least recently used entries", async () => {
  const read = createSidebarBadgeReader();
  const get = (id: number) => read(String(id), board, async () => empty);
  const now = vi.spyOn(Date, "now").mockReturnValue(0);
  try {
    for (let i = 0; i < 256; i++) await get(i);
    expect((await get(0)).source).toBe("hit");
    await get(256);
    expect((await get(1)).source).toBe("miss");
    now.mockReturnValue(3000);
    expect((await get(0)).source).toBe("miss");
  } finally {
    now.mockRestore();
  }
});
