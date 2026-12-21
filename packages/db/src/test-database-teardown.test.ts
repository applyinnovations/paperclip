import postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "./client.js";
import {
  closeTestDatabase,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
  TEST_DATABASE_CLIENT_END_TIMEOUT_SECONDS,
} from "./test-embedded-postgres.js";

type FakeEnd = (options?: { timeout?: number }) => Promise<void>;

function fakeDb(end: FakeEnd) {
  return { $client: { end } } as unknown as Parameters<typeof closeTestDatabase>[0];
}

describe("closeTestDatabase", () => {
  it("closes the client with the bounded timeout before releasing the database", async () => {
    const order: string[] = [];
    const end = vi.fn<FakeEnd>(async () => { order.push("end"); });
    const cleanup = vi.fn(async () => { order.push("cleanup"); });
    await closeTestDatabase(fakeDb(end), { cleanup });
    expect(end).toHaveBeenCalledWith({ timeout: TEST_DATABASE_CLIENT_END_TIMEOUT_SECONDS });
    expect(order).toEqual(["end", "cleanup"]);
  });

  it("surfaces a cleanup failure", async () => {
    const failure = new Error("cluster did not stop");
    await expect(closeTestDatabase(fakeDb(async () => {}), { cleanup: async () => { throw failure; } })).rejects.toBe(failure);
  });

  it("still releases the database when the close fails, then surfaces the close failure", async () => {
    const failure = new Error("close failed");
    const cleanup = vi.fn(async () => {});
    await expect(closeTestDatabase(fakeDb(async () => { throw failure; }), { cleanup })).rejects.toBe(failure);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it("accepts a suite whose setup never assigned the client or database", async () => {
    await expect(closeTestDatabase(undefined, undefined)).resolves.toBeUndefined();
  });
});

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("closeTestDatabase with a busy connection", () => {
  // The CI failure this guards against: a suite's client still has a
  // connection busy when afterAll runs, so an unbounded `end()` waits for it
  // and vitest's hookTimeout fails the file after every test passed.
  it("returns promptly, terminates the busy query, and releases the cluster", { timeout: EMBEDDED_POSTGRES_TEST_TIMEOUT_MS }, async () => {
    const database = await startEmbeddedPostgresTestDatabase("paperclip-teardown-busy-");
    const db = createDb(database.connectionString);
    const observer = postgres(database.connectionString, { max: 1, onnotice() {} });
    let busy: Promise<unknown> | undefined;
    try {
      busy = db.$client`select pg_sleep(600)`.then(() => "finished", (error: unknown) => error);
      await vi.waitFor(async () => {
        const rows = await observer`select 1 from pg_stat_activity where query like 'select pg_sleep(600)%' and state = 'active'`;
        expect(rows).toHaveLength(1);
      }, { timeout: 10_000, interval: 50 });
      await observer.end({ timeout: 1 });

      const started = Date.now();
      await closeTestDatabase(db, database);
      // One second of grace for the busy connection plus the cluster stop,
      // far below vitest's 30 s hookTimeout. An unbounded close would wait
      // for the 600 s sleep.
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(await busy).toBeInstanceOf(Error);

      const probe = postgres(database.connectionString, { max: 1, connect_timeout: 2, onnotice() {} });
      try { await expect(probe`select 1`).rejects.toThrow(); }
      finally { await probe.end({ timeout: 1 }); }
    } finally {
      await observer.end({ timeout: 1 });
      await database.cleanup();
    }
  });
});
