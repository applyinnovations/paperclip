import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, withDedicatedDbConnection } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { IsolatedRepositorySourceBusy, withIsolatedRepositorySourceLock } from "./isolated-remote-workspace-source.js";
import { WorkspaceSourceReentrant, withIndependentWorkspaceSourceLocks } from "./workspace-source-lock.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Workspace source lock tests require Postgres: ${support.reason}`);

describePostgres("workspace source ownership during preparation", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("workspace-source-lock-");
    db = createDb(database.connectionString, { maxConnections: 1 });
    const rows = await db.execute(sql`select current_user as name`);
    const role = String(rows[0].name);
    await db.execute(sql`alter role ${sql.identifier(role)} set idle_in_transaction_session_timeout = '1s'`);
  });

  afterAll(async () => {
    try {
      await db?.$client.end({ timeout: 1 });
    } finally {
      await database?.cleanup();
    }
  });

  it("keeps preparation exclusive beyond the idle timeout while the ordinary pool stays usable", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    const preparation = withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
      await db.execute(sql`select 1`);
      entered();
      await pending;
      return withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "prepared");
    }).then(value => ({ value }), error => ({ error }));

    try {
      await started;
      await delay(1400);
      await expect(db.execute(sql`select 1 as usable`)).resolves.toMatchObject([{ usable: 1 }]);
      await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "overlap", true))
        .rejects.toBeInstanceOf(IsolatedRepositorySourceBusy);
      await expect(withIsolatedRepositorySourceLock(db, randomUUID(), issueId, async () => "independent", true))
        .resolves.toBe("independent");
    } finally {
      release();
      await preparation;
    }
    expect(await preparation).toEqual({ value: "prepared" });
    await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "next", true))
      .resolves.toBe("next");
  });

  it("releases a failed preparation and preserves the original failure", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    const failure = new Error("source preparation failed");
    await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
      await delay(1400);
      throw failure;
    })).rejects.toBe(failure);
    await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "recovered", true))
      .resolves.toBe("recovered");
  });

  // RC-53: a recovery timer armed inside one source scope later dispatched a
  // reattached run. Its preparation joined the committed scope and failed with
  // `Failed query: select pg_try_advisory_xact_lock(...)` on a closed connection.
  it("gives work detached from a finished scope its own source lock", async () => {
    const companyId = randomUUID(), outerIssueId = randomUUID(), laterIssueId = randomUUID();
    let fire!: () => void, entered!: () => void, release!: () => void;
    const fired = new Promise<void>(resolve => { fire = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    let detached!: Promise<unknown>;
    await withIsolatedRepositorySourceLock(db, companyId, outerIssueId, async () => {
      detached = fired.then(() => withIsolatedRepositorySourceLock(db, companyId, laterIssueId, async () => {
        entered();
        await pending;
        return "prepared";
      })).then(value => ({ value }), error => ({ error: String(error) }));
    });
    fire();
    expect(await Promise.race([started.then(() => "entered"), detached])).toBe("entered");
    try {
      await expect(withIsolatedRepositorySourceLock(db, companyId, laterIssueId, async () => "overlap", true))
        .rejects.toBeInstanceOf(IsolatedRepositorySourceBusy);
    } finally {
      release();
    }
    expect(await detached).toEqual({ value: "prepared" });
  });

  it("keeps an independent preparation's lock after the scope that started it commits", async () => {
    const companyId = randomUUID(), outerIssueId = randomUUID(), runIssueId = randomUUID();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    let preparation!: Promise<unknown>;
    await withIsolatedRepositorySourceLock(db, companyId, outerIssueId, async () => {
      preparation = withIndependentWorkspaceSourceLocks(db, { companyId, issueIds: [runIssueId] }, async () => {
        entered();
        await pending;
        return "prepared";
      }).then(value => ({ value }), error => ({ error: String(error) }));
      await started;
    });
    try {
      await expect(withIsolatedRepositorySourceLock(db, companyId, runIssueId, async () => "overlap", true))
        .rejects.toBeInstanceOf(IsolatedRepositorySourceBusy);
    } finally {
      release();
    }
    expect(await preparation).toEqual({ value: "prepared" });
  });

  // APP-1500: lock connections must neither wait forever nor multiply per waiter.
  describe("bounded waiting", () => {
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

    it("fails a preparation dispatched inside its own issue's held scope instead of hanging", async () => {
      const companyId = randomUUID(), issueId = randomUUID();
      const outcome = await withEnv({ PAPERCLIP_WORKSPACE_SOURCE_REENTRANT_WAIT_MS: "300" }, () =>
        withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
          const started = Date.now();
          const nested = await withIndependentWorkspaceSourceLocks(db, { companyId, issueIds: [issueId] }, async () => "deadlocked")
            .then(value => ({ value }), error => ({ error }));
          return { nested, elapsed: Date.now() - started };
        }));
      expect(outcome.nested).toEqual({ error: expect.any(WorkspaceSourceReentrant) });
      expect(outcome.elapsed).toBeLessThan(5_000);
      await vi.waitFor(async () => expect(await sourceLockConnections()).toBe(0));
      await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "released", true)).resolves.toBe("released");
    });

    it("queues same-process waiters without a database connection each", async () => {
      const companyId = randomUUID(), issueId = randomUUID();
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const pending = new Promise<void>(resolve => { release = resolve; });
      const order: number[] = [];
      const holder = withIsolatedRepositorySourceLock(db, companyId, issueId, async () => { entered(); await pending; });
      await started;
      const waiters = Array.from({ length: 8 }, (_, index) =>
        withIsolatedRepositorySourceLock(db, companyId, issueId, async () => { order.push(index); }));
      try {
        await delay(300);
        expect(await sourceLockConnections()).toBe(1);
        await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "overlap", true))
          .rejects.toBeInstanceOf(IsolatedRepositorySourceBusy);
        expect(order).toEqual([]);
      } finally { release(); }
      await holder;
      await Promise.all(waiters);
      expect(order.sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      await vi.waitFor(async () => expect(await sourceLockConnections()).toBe(0));
    });

    it("gives up on a holder in another process and releases its connection", async () => {
      const companyId = randomUUID(), issueId = randomUUID();
      const other = createDb(database.connectionString, { maxConnections: 1 });
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const pending = new Promise<void>(resolve => { release = resolve; });
      const foreign = withDedicatedDbConnection(other, connection => connection.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`isolated_repository_source:${companyId}:${issueId}`}, 0))`);
        entered();
        await pending;
      }));
      try {
        await started;
        const started2 = Date.now();
        await withEnv({ PAPERCLIP_WORKSPACE_SOURCE_LOCK_WAIT_MS: "500" }, () =>
          expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "waited")).rejects.toBeInstanceOf(IsolatedRepositorySourceBusy));
        expect(Date.now() - started2).toBeLessThan(5_000);
        await vi.waitFor(async () => expect(await sourceLockConnections()).toBe(0));
      } finally {
        release();
        await foreign;
        await other.$client.end({ timeout: 1 });
      }
      await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "free")).resolves.toBe("free");
    });
  });
});
