import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import {
  assertCurrentWorkspaceSourceHeld, currentWorkspaceSourceSignal, WorkspaceLockLeaseLost,
  withIsolatedRepositorySourceLock, withWorkspaceSourceLocks,
} from "./workspace-source-lock.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Workspace source lease tests require Postgres: ${support.reason}`);

// APP-1500: a source-lock holder whose work hangs must not keep its
// transaction, connection, or in-process gate, whatever the server's
// idle_in_transaction_session_timeout is.
describePostgres("workspace source lock holder lifetime", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const never = () => new Promise<never>(() => undefined);
  const sourceLockConnections = async () => Number((await db.execute<{ count: string }>(sql`
    select count(*) from pg_stat_activity where datname = current_database()
    and application_name = 'paperclip-workspace-source-lock'`))[0]!.count);
  const withEnv = async <T>(values: Record<string, string>, work: () => Promise<T>) => {
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    Object.assign(process.env, values);
    try { return await work(); } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  };
  const outcome = <T>(promise: Promise<T>) => promise.then(value => ({ value }), (error: unknown) => ({ error }));

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("workspace-source-lease-");
    db = createDb(database.connectionString, { maxConnections: 2 });
  });

  afterAll(async () => {
    try { await db?.$client.end({ timeout: 1 }); } finally { await database?.cleanup(); }
  });

  it("runs against a server with no idle-in-transaction timeout", async () => {
    const [row] = await db.execute<{ value: string }>(sql`select current_setting('idle_in_transaction_session_timeout') as value`);
    expect(row!.value).toBe("0");
  });

  it("fails a never-settling holder at its hold deadline and frees its connection and gate", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let lease: AbortSignal | undefined;
    await withEnv({ PAPERCLIP_WORKSPACE_SOURCE_LOCK_MAX_HOLD_MS: "1500", PAPERCLIP_WORKSPACE_SOURCE_LOCK_FENCE_GRACE_MS: "1500" }, async () => {
      const startedAt = Date.now();
      const holder = outcome(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
        lease = currentWorkspaceSourceSignal();
        entered();
        return never();
      }));
      await started;
      expect(await sourceLockConnections()).toBe(1);
      // A queued same-process waiter holds no connection.
      let admittedAt = 0;
      const waiter = outcome(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => { admittedAt = Date.now(); return "next"; }));
      const result = await holder;
      const lostAt = Date.now();
      const elapsed = lostAt - startedAt;
      expect(result).toEqual({ error: expect.any(WorkspaceLockLeaseLost) });
      expect((result as { error: WorkspaceLockLeaseLost }).error.reason).toBe("hold_deadline");
      expect(elapsed).toBeGreaterThanOrEqual(1_400);
      expect(elapsed).toBeLessThan(10_000);
      expect(lease?.aborted).toBe(true);
      // The connection is gone at once, but the abandoned work could still be
      // running, so the waiter is kept out until the fence grace ends.
      await vi.waitFor(async () => expect(await sourceLockConnections()).toBe(0));
      expect(admittedAt).toBe(0);
      expect(await waiter).toEqual({ value: "next" });
      expect(admittedAt - lostAt).toBeGreaterThanOrEqual(1_300);
    });
    await vi.waitFor(async () => expect(await sourceLockConnections()).toBe(0));
    // Another process can take the advisory lock: the server released it.
    const other = createDb(database.connectionString, { maxConnections: 1 });
    try {
      await expect(withIsolatedRepositorySourceLock(other, companyId, issueId, async () => "free", true)).resolves.toBe("free");
    } finally { await other.$client.end({ timeout: 1 }); }
  });

  it("sets session-local idle and statement timeouts on the holder", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    const settings = await withEnv({ PAPERCLIP_WORKSPACE_SOURCE_LOCK_MAX_HOLD_MS: "90000", PAPERCLIP_WORKSPACE_SOURCE_LOCK_IDLE_TIMEOUT_MS: "45000" }, () =>
      withWorkspaceSourceLocks(db, { companyId, issueIds: [issueId] }, async transaction =>
        (await transaction.execute<Record<string, string>>(sql`select
          current_setting('idle_in_transaction_session_timeout') as idle,
          current_setting('statement_timeout') as statement`))[0]));
    expect(settings).toEqual({ idle: "45s", statement: "90s" });
  });

  it("fences work that keeps running after its lease is lost", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    let entered!: () => void, resume!: () => void, finished!: (value: Record<string, unknown>) => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const resumed = new Promise<void>(resolve => { resume = resolve; });
    const fenced = new Promise<Record<string, unknown>>(resolve => { finished = resolve; });
    await withEnv({ PAPERCLIP_WORKSPACE_SOURCE_LOCK_MAX_HOLD_MS: "1000", PAPERCLIP_WORKSPACE_SOURCE_LOCK_FENCE_GRACE_MS: "500" }, async () => {
      const holder = outcome(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
        let transaction!: Parameters<Parameters<typeof withWorkspaceSourceLocks>[2]>[0];
        await withWorkspaceSourceLocks(db, { companyId, issueIds: [issueId] }, async tx => { transaction = tx; });
        entered();
        await resumed;
        // The work ignored its abort signal and carries on.
        finished({
          query: await outcome(transaction.execute(sql`select 1`)),
          nested: await outcome(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "joined")),
          asserted: await outcome(assertCurrentWorkspaceSourceHeld(process.cwd())),
        });
        return "late";
      }));
      await started;
      expect(await holder).toEqual({ error: expect.any(WorkspaceLockLeaseLost) });
      // Work that ignores its abort signal past the fence grace is still
      // fenced: the next owner holds the lock while the abandoned work resumes.
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      let owning!: () => void;
      const owned = new Promise<void>(resolve => { owning = resolve; });
      const next = withIsolatedRepositorySourceLock(db, companyId, issueId, async () => { owning(); await pending; return "next"; });
      await owned;
      resume();
      const result = await fenced;
      expect(result.query).toEqual({ error: expect.anything() });
      expect(result.nested).toEqual({ error: expect.any(WorkspaceLockLeaseLost) });
      expect(result.asserted).toEqual({ error: expect.any(WorkspaceLockLeaseLost) });
      release();
      await expect(next).resolves.toBe("next");
    });
    await vi.waitFor(async () => expect(await sourceLockConnections()).toBe(0));
  });

  it("lets the server end a holder whose process stops answering, without the callback settling", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    await withEnv({ PAPERCLIP_WORKSPACE_SOURCE_LOCK_IDLE_TIMEOUT_MS: "1000", PAPERCLIP_WORKSPACE_SOURCE_LOCK_FENCE_GRACE_MS: "500" }, async () => {
      const holder = outcome(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => { entered(); return never(); }));
      await started;
      // Stall the event loop past the session's idle timeout, as a wedged
      // process would; no keepalive probe can run meanwhile.
      const stallUntil = Date.now() + 2_500;
      while (Date.now() < stallUntil) { /* busy */ }
      const result = await holder;
      expect(result).toEqual({ error: expect.any(WorkspaceLockLeaseLost) });
      expect((result as { error: WorkspaceLockLeaseLost }).error.reason).toBe("connection_lost");
    });
    await vi.waitFor(async () => expect(await sourceLockConnections()).toBe(0));
    await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "free")).resolves.toBe("free");
  });

  it("releases the gate as soon as aborted work stops, without waiting out the grace", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    await withEnv({ PAPERCLIP_WORKSPACE_SOURCE_LOCK_MAX_HOLD_MS: "1000", PAPERCLIP_WORKSPACE_SOURCE_LOCK_FENCE_GRACE_MS: "60000" }, async () => {
      const holder = outcome(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
        const lease = currentWorkspaceSourceSignal()!;
        entered();
        // Stands in for a subprocess killed by the lease signal.
        return new Promise<never>((_, reject) => lease.addEventListener("abort", () => reject(lease.reason), { once: true }));
      }));
      await started;
      const waiter = withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "next");
      expect(await holder).toEqual({ error: expect.any(WorkspaceLockLeaseLost) });
      const lostAt = Date.now();
      await expect(waiter).resolves.toBe("next");
      expect(Date.now() - lostAt).toBeLessThan(5_000);
    });
    await vi.waitFor(async () => expect(await sourceLockConnections()).toBe(0));
  });
});
