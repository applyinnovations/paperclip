import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSingleReplicaLeaseDb, createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { logger } from "../middleware/logger.js";
import * as writerLease from "./single-replica-lease.js";
import { currentControllerBootId, currentProcessStartedAtMs } from "./controller-process-identity.js";
import { registerControllerInstanceDb, resetControllerInstanceLeaseForTests } from "./controller-instance-lease.js";
import { currentLocalOwnerStamp, proveOwnerGone } from "./owner-proof.js";
import {
  beginWorkspaceSourceHolder, claimWorkspaceSourceHold, endWorkspaceSourceHolder,
  readWorkspaceSourceHold, releaseWorkspaceSourceHolds, workspaceSourceHoldsDirectory,
} from "./workspace-source-holds.js";
import {
  assertCurrentWorkspaceSourceHeld, currentWorkspaceSourceSignal, IsolatedRepositorySourceBusy, WorkspaceLockLeaseLost,
  WorkspaceSourceQuarantined, withIsolatedRepositorySourceLock, withWorkspaceSourceLocks,
} from "./workspace-source-lock.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Workspace source lease tests require Postgres: ${support.reason}`);

const sourceKey = (companyId: string, issueId: string) => `isolated_repository_source:${companyId}:${issueId}`;
const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};

// APP-1500: a source-lock holder whose work hangs must not keep its
// transaction, connection, or in-process gate, whatever the server's
// idle_in_transaction_session_timeout is; and work that outlives its lock must
// never share the source with the next owner.
describePostgres("workspace source lock holder lifetime", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  // Another client with its own pool and no shared in-process gates: what a
  // second server process sees.
  let other: ReturnType<typeof createDb>;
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
    other = createDb(database.connectionString, { maxConnections: 1 });
  });

  afterAll(async () => {
    try {
      await other?.$client.end({ timeout: 1 });
      await db?.$client.end({ timeout: 1 });
    } finally { await database?.cleanup(); }
  });

  it("runs against a server with no idle-in-transaction timeout", async () => {
    const [row] = await db.execute<{ value: string }>(sql`select current_setting('idle_in_transaction_session_timeout') as value`);
    expect(row!.value).toBe("0");
  });

  it("fails a hung holder at its deadline, frees its connection, and quarantines the source until the work stops", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    const entered = deferred(), stop = deferred();
    let lease: AbortSignal | undefined;
    await withEnv({ PAPERCLIP_WORKSPACE_SOURCE_LOCK_MAX_HOLD_MS: "1500" }, async () => {
      const startedAt = Date.now();
      // Ignores its abort signal: stands in for an uncancellable step.
      const holder = outcome(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
        lease = currentWorkspaceSourceSignal();
        entered.resolve();
        await stop.promise;
        return "late";
      }));
      await entered.promise;
      expect(await sourceLockConnections()).toBe(1);
      // A queued same-process waiter holds no connection. Its own deadline is
      // the only thing that ends its wait while the lost work runs.
      const waiter = withEnv({ PAPERCLIP_WORKSPACE_SOURCE_LOCK_WAIT_MS: "4000" }, async () =>
        outcome(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "admitted")));
      const result = await holder;
      const elapsed = Date.now() - startedAt;
      expect(result).toEqual({ error: expect.any(WorkspaceLockLeaseLost) });
      expect((result as { error: WorkspaceLockLeaseLost }).error.reason).toBe("hold_deadline");
      expect(elapsed).toBeGreaterThanOrEqual(1_400);
      expect(elapsed).toBeLessThan(10_000);
      expect(lease?.aborted).toBe(true);
      // The dedicated connection, and with it the advisory lock, is gone at once.
      await vi.waitFor(async () => expect(await sourceLockConnections()).toBe(0));
      await vi.waitFor(async () => expect(await readWorkspaceSourceHold(sourceKey(companyId, issueId)))
        .toMatchObject({ lostReason: "hold_deadline", lostAt: expect.any(String) }));
      // Another process takes the advisory lock but is refused the source.
      const refused = await outcome(withIsolatedRepositorySourceLock(other, companyId, issueId, async () => "admitted", true));
      expect(refused).toEqual({ error: expect.any(WorkspaceSourceQuarantined) });
      expect((refused as { error: WorkspaceSourceQuarantined }).error.reason).toBe("holder_running");
      // No time-based release in this process either: the waiter is never
      // admitted while the work runs and fails busy at its own deadline.
      const waited = await waiter;
      expect(waited).toEqual({ error: expect.any(IsolatedRepositorySourceBusy) });
      expect((waited as { error: Error }).error).not.toBeInstanceOf(WorkspaceSourceQuarantined);
      stop.resolve();
      await vi.waitFor(async () => expect(await readWorkspaceSourceHold(sourceKey(companyId, issueId))).toBeNull());
    });
    await expect(withIsolatedRepositorySourceLock(other, companyId, issueId, async () => "free", true)).resolves.toBe("free");
    await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "free", true)).resolves.toBe("free");
    await vi.waitFor(async () => expect(await sourceLockConnections()).toBe(0));
  });

  it("never lets a lost holder paused mid filesystem mutation touch the next owner's source", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "source-lease-"));
    const source = path.join(root, "checkout"), trash = path.join(root, ".rehomed-checkout");
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, "tracked.txt"), "original");
    const paused = deferred(), resume = deferred();
    let oldStoppedAt = 0, successorAdmittedAt = 0;
    try {
      await withEnv({ PAPERCLIP_WORKSPACE_SOURCE_LOCK_MAX_HOLD_MS: "1000", PAPERCLIP_WORKSPACE_SOURCE_LOCK_WAIT_MS: "1500" }, async () => {
        // The shape of rehome cleanup: measure the tree, then move it to trash
        // and replace it, with no lease check in between.
        const holder = outcome(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
          await fs.readdir(source);
          paused.resolve();
          await resume.promise; // a slow traversal that ignores the abort signal
          await fs.rename(source, trash);
          await fs.mkdir(source);
          await fs.writeFile(path.join(source, "tracked.txt"), "written by the lost holder");
          oldStoppedAt = Date.now();
        }));
        await paused.promise;
        expect(await holder).toEqual({ error: expect.any(WorkspaceLockLeaseLost) });
        await vi.waitFor(async () => expect(await sourceLockConnections()).toBe(0));
        // While the old work is paused, every successor is refused: another
        // process (blocking and try-only) and this process.
        for (const tryOnly of [true, false]) {
          expect(await outcome(withIsolatedRepositorySourceLock(other, companyId, issueId, async () => {
            successorAdmittedAt = Date.now();
          }, tryOnly))).toEqual({ error: expect.any(WorkspaceSourceQuarantined) });
        }
        expect(await outcome(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
          successorAdmittedAt = Date.now();
        }))).toEqual({ error: expect.any(IsolatedRepositorySourceBusy) });
        expect(successorAdmittedAt).toBe(0);
        // The old path resumes and completes its mutation on a source no one
        // else owns.
        resume.resolve();
        await vi.waitFor(async () => expect(await readWorkspaceSourceHold(sourceKey(companyId, issueId))).toBeNull());
      });
      expect(oldStoppedAt).toBeGreaterThan(0);
      // The successor is admitted only now, and its writes are its own.
      await withIsolatedRepositorySourceLock(other, companyId, issueId, async () => {
        successorAdmittedAt = Date.now();
        await fs.writeFile(path.join(source, "tracked.txt"), "successor");
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(await fs.readFile(path.join(source, "tracked.txt"), "utf8")).toBe("successor");
      });
      expect(successorAdmittedAt).toBeGreaterThanOrEqual(oldStoppedAt);
      expect(await fs.readFile(path.join(trash, "tracked.txt"), "utf8")).toBe("original");
      expect(await fs.readFile(path.join(source, "tracked.txt"), "utf8")).toBe("successor");
    } finally {
      resume.resolve();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("sets session-local idle and statement timeouts on the holder", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    const settings = await withEnv({ PAPERCLIP_WORKSPACE_SOURCE_LOCK_MAX_HOLD_MS: "90000", PAPERCLIP_WORKSPACE_SOURCE_LOCK_IDLE_TIMEOUT_MS: "45000" }, () =>
      withWorkspaceSourceLocks(db, { companyId, issueIds: [issueId] }, async transaction =>
        (await transaction.execute<Record<string, string>>(sql`select
          current_setting('idle_in_transaction_session_timeout') as idle,
          current_setting('statement_timeout') as statement`))[0]));
    expect(settings).toEqual({ idle: "45s", statement: "90s" });
    expect(await readWorkspaceSourceHold(sourceKey(companyId, issueId))).toBeNull();
  });

  it("fences database and lock calls from work that keeps running after its lease is lost", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    const entered = deferred(), resume = deferred();
    const finished = deferred<Record<string, unknown>>();
    await withEnv({ PAPERCLIP_WORKSPACE_SOURCE_LOCK_MAX_HOLD_MS: "1000" }, async () => {
      const holder = outcome(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
        let transaction!: Parameters<Parameters<typeof withWorkspaceSourceLocks>[2]>[0];
        await withWorkspaceSourceLocks(db, { companyId, issueIds: [issueId] }, async tx => { transaction = tx; });
        entered.resolve();
        await resume.promise;
        // The work ignored its abort signal and carries on.
        finished.resolve({
          query: await outcome(transaction.execute(sql`select 1`)),
          nested: await outcome(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "joined")),
          independent: await outcome(withIsolatedRepositorySourceLock(other, companyId, issueId, async () => "joined", true)),
          asserted: await outcome(assertCurrentWorkspaceSourceHeld(process.cwd())),
        });
        return "late";
      }));
      await entered.promise;
      expect(await holder).toEqual({ error: expect.any(WorkspaceLockLeaseLost) });
      resume.resolve();
      const result = await finished.promise;
      expect(result.query).toEqual({ error: expect.anything() });
      expect(result.nested).toEqual({ error: expect.any(WorkspaceLockLeaseLost) });
      expect(result.independent).toEqual({ error: expect.any(WorkspaceLockLeaseLost) });
      expect(result.asserted).toEqual({ error: expect.any(WorkspaceLockLeaseLost) });
    });
    await vi.waitFor(async () => expect(await readWorkspaceSourceHold(sourceKey(companyId, issueId))).toBeNull());
    await expect(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "next")).resolves.toBe("next");
    await vi.waitFor(async () => expect(await sourceLockConnections()).toBe(0));
  });

  it("keeps the source quarantined after the server ends a stalled holder, without the callback settling", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    const entered = deferred(), stop = deferred();
    await withEnv({ PAPERCLIP_WORKSPACE_SOURCE_LOCK_IDLE_TIMEOUT_MS: "1000" }, async () => {
      const holder = outcome(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => { entered.resolve(); await stop.promise; }));
      await entered.promise;
      // Stall the event loop past the session's idle timeout, as a wedged
      // process would; no keepalive probe can run meanwhile.
      const stallUntil = Date.now() + 2_500;
      while (Date.now() < stallUntil) { /* busy */ }
      const result = await holder;
      expect(result).toEqual({ error: expect.any(WorkspaceLockLeaseLost) });
      expect((result as { error: WorkspaceLockLeaseLost }).error.reason).toBe("connection_lost");
      await vi.waitFor(async () => expect(await sourceLockConnections()).toBe(0));
      // Postgres released the advisory lock on its own; the hold record still
      // keeps another process out while the work may run.
      expect(await outcome(withIsolatedRepositorySourceLock(other, companyId, issueId, async () => "admitted")))
        .toEqual({ error: expect.any(WorkspaceSourceQuarantined) });
      stop.resolve();
    });
    await vi.waitFor(async () => expect(await readWorkspaceSourceHold(sourceKey(companyId, issueId))).toBeNull());
    await expect(withIsolatedRepositorySourceLock(other, companyId, issueId, async () => "free")).resolves.toBe("free");
  });

  it("releases the source as soon as aborted work stops", async () => {
    const companyId = randomUUID(), issueId = randomUUID();
    const entered = deferred();
    await withEnv({ PAPERCLIP_WORKSPACE_SOURCE_LOCK_MAX_HOLD_MS: "1000" }, async () => {
      const holder = outcome(withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
        const lease = currentWorkspaceSourceSignal()!;
        entered.resolve();
        // Stands in for a subprocess killed by the lease signal.
        return new Promise<never>((_, reject) => lease.addEventListener("abort", () => reject(lease.reason), { once: true }));
      }));
      await entered.promise;
      const waiter = withIsolatedRepositorySourceLock(db, companyId, issueId, async () => "next");
      expect(await holder).toEqual({ error: expect.any(WorkspaceLockLeaseLost) });
      const lostAt = Date.now();
      await expect(waiter).resolves.toBe("next");
      expect(Date.now() - lostAt).toBeLessThan(5_000);
    });
    await vi.waitFor(async () => expect(await sourceLockConnections()).toBe(0));
  });

  it("keeps a fenced writer in another PID space quarantined until its filesystem work settles", async () => {
    const companyId = randomUUID(), issueId = randomUUID(), holderId = randomUUID();
    const key = sourceKey(companyId, issueId);
    const owner = {
      ...currentLocalOwnerStamp("workspace_source_hold"), bootId: randomUUID(),
      processSpace: "other-pid-space", touchedAt: "2000-01-01T00:00:00.000Z",
    };
    await db.execute(sql`insert into controller_instances (boot_id, process_space, pid, lease_expires_at, fenced_at)
      values (${owner.bootId}, ${owner.processSpace}, ${process.pid}, now() - interval '1 day', now())`);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "source-fenced-"));
    const file = path.join(root, "tracked.txt");
    const resume = deferred();
    const writer = resume.promise.then(() => fs.writeFile(file, "old writer"))
      .finally(() => releaseWorkspaceSourceHolds([key], holderId));
    registerControllerInstanceDb(db);
    try {
      await fs.mkdir(workspaceSourceHoldsDirectory(), { recursive: true });
      await fs.writeFile(path.join(workspaceSourceHoldsDirectory(), `${createHash("sha256").update(key).digest("hex")}.json`),
        JSON.stringify({ version: 1, key, holderId, owner, acquiredAt: owner.touchedAt }));
      expect(await proveOwnerGone(owner)).toEqual({ verdict: "gone", reason: "controller_fenced" });
      const successor = vi.fn(async () => fs.writeFile(file, "successor"));
      await expect(withIsolatedRepositorySourceLock(other, companyId, issueId, successor))
        .rejects.toBeInstanceOf(WorkspaceSourceQuarantined);
      expect(successor).not.toHaveBeenCalled();
      expect(await readWorkspaceSourceHold(key)).toMatchObject({ holderId });
      await vi.waitFor(async () => expect(await sourceLockConnections()).toBe(0));
      resume.resolve();
      await writer;
      expect(await fs.readFile(file, "utf8")).toBe("old writer");
      await withIsolatedRepositorySourceLock(other, companyId, issueId, successor);
      expect(await fs.readFile(file, "utf8")).toBe("successor");
    } finally {
      resetControllerInstanceLeaseForTests();
      resume.resolve();
      await writer;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  describe("single-replica workspace recovery", () => {
    const companyId = randomUUID(), issueId = randomUUID(), holderId = randomUUID();
    const key = sourceKey(companyId, issueId);
    const file = path.join(workspaceSourceHoldsDirectory(), `${createHash("sha256").update(key).digest("hex")}.json`);
    const owner = { ...currentLocalOwnerStamp("workspace_source_hold"), host: "previous-pod",
      processSpace: "previous-space", bootId: randomUUID(), processStartedAt: null };
    const onLost = vi.fn();
    let lease: NonNullable<Awaited<ReturnType<typeof writerLease.acquireSingleReplicaLease>>>;

    beforeAll(async () => {
      await fs.mkdir(workspaceSourceHoldsDirectory(), { recursive: true });
      await db.execute(sql`insert into controller_instances (boot_id, process_space, pid, lease_expires_at)
        values (${owner.bootId}, ${owner.processSpace}, ${owner.pid}, now())`);
    });

    beforeEach(async () => {
      vi.stubEnv("PAPERCLIP_SINGLE_REPLICA", "true");
      onLost.mockClear();
      lease = (await writerLease.acquireSingleReplicaLease(db, { onLost }))!;
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      await closeSingleReplicaLeaseDb(db, 1);
      await db.execute(sql`delete from controller_instances where boot_id = ${currentControllerBootId()}`);
      await fs.rm(file, { force: true });
    });

    const seed = (serverBootEpoch?: number, stamp: Record<string, unknown> = owner) =>
      fs.writeFile(file, JSON.stringify({ version: 1, key, holderId, owner: stamp, serverBootEpoch,
        acquiredAt: new Date().toISOString() }));

    async function expectQuarantine(reason?: string, client = db) {
      const before = await fs.readFile(file, "utf8");
      const work = vi.fn(async () => "unexpected");
      const result = await outcome(withIsolatedRepositorySourceLock(client, companyId, issueId, work));
      expect(result).toEqual({ error: expect.any(WorkspaceSourceQuarantined) });
      if (reason) expect(result).toMatchObject({ error: { reason } });
      expect(work).not.toHaveBeenCalled();
      expect(await fs.readFile(file, "utf8")).toBe(before);
    }

    it.each(["legacy", "prior epoch"])("recovers a %s hold from a replaced pod", async kind => {
      const epoch = kind === "legacy" ? undefined : lease.epoch - 1;
      await seed(epoch);
      const warn = vi.spyOn(logger, "warn");
      try {
        await withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
          expect(await readWorkspaceSourceHold(key)).toMatchObject({
            version: 1, owner: { bootId: lease.bootId }, serverBootEpoch: lease.epoch,
          });
        });
        expect(warn).toHaveBeenCalledWith(expect.objectContaining({ key, proof: {
          reason: "single_replica_lease", ...lease, priorBootId: owner.bootId,
          priorHostname: owner.host, priorServerBootEpoch: epoch ?? null,
        } }), "workspace source hold taken over from a holder proven stopped");
        await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
      } finally { warn.mockRestore(); }
    });

    it("uses cached identity only for stamping and requires live proof for takeover", async () => {
      const verify = vi.spyOn(writerLease, "verifySingleReplicaLeaseHeld").mockResolvedValue({ held: false });
      try {
        await withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
          expect(await readWorkspaceSourceHold(key)).toMatchObject({ serverBootEpoch: lease.epoch });
        });
        expect(verify).not.toHaveBeenCalled();
        await seed();
        await expectQuarantine("different_host");
        await fs.writeFile(file, "{");
        await expectQuarantine("hold_record_unreadable");
        verify.mockResolvedValueOnce({ held: true, bootId: randomUUID(), epoch: lease.epoch });
        await expectQuarantine("hold_record_unreadable");
        expect(verify.mock.calls).toEqual([[db], [db], [db]]);
      } finally { verify.mockRestore(); }
    });

    it("refuses takeover with single-replica mode disabled", async () => {
      await seed();
      vi.stubEnv("PAPERCLIP_SINGLE_REPLICA", "false");
      await expectQuarantine("different_host");
    });

    it("refuses equal, future and invalid epochs", async () => {
      for (const epoch of [lease.epoch, lease.epoch + 1, 0, -1, 1.5]) {
        await seed(epoch);
        await expectQuarantine();
      }
    });

    it("requires an identifiable prior boot", async () => {
      for (const bootId of [undefined, ""]) {
        await seed(undefined, { ...owner, bootId });
        await expectQuarantine();
      }
    });

    it("cannot use another database client's writer lease", async () => {
      await seed();
      await expectQuarantine("different_host", other);
      await fs.writeFile(file, "{");
      await expectQuarantine("hold_record_unreadable", other);
      expect(await claimWorkspaceSourceHold(key, holderId)).toEqual({
        claimed: false, previous: null, reason: "hold_record_unreadable",
      });
      expect(await fs.readFile(file, "utf8")).toBe("{");
    });

    it("keeps a running holder from this boot quarantined", async () => {
      await seed(undefined, currentLocalOwnerStamp("workspace_source_hold"));
      beginWorkspaceSourceHolder(holderId);
      try { await expectQuarantine("holder_running"); } finally { endWorkspaceSourceHolder(holderId); }
    });

    it("refuses takeover after the writer session terminates and self-fences", async () => {
      await seed();
      await db.execute(sql`select pg_terminate_backend(pid) from pg_stat_activity
        where datname = current_database() and application_name = 'paperclip-single-replica'`);
      await vi.waitFor(() => expect(onLost).toHaveBeenCalledOnce());
      await expectQuarantine("different_host");
      await fs.writeFile(file, "{");
      await expectQuarantine("hold_record_unreadable");
    });

    it.each(["{", "", JSON.stringify({ version: 1, key, holderId, owner: null })])(
      "recovers unreadable hold %j once under a live writer lease", async contents => {
        await fs.writeFile(file, contents);
        const warn = vi.spyOn(logger, "warn");
        try {
          await withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
            expect(await readWorkspaceSourceHold(key)).toMatchObject({
              version: 1, key, holderId: expect.any(String), owner: { bootId: lease.bootId }, serverBootEpoch: lease.epoch,
            });
          });
          await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
          await withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {});
          const message = "workspace source hold recovered from unreadable hold record";
          expect(warn.mock.calls.filter(call => call[1] === message)).toEqual([[
            { key, reason: "hold_record_unreadable", proof: {
              reason: "single_replica_lease", ...lease, priorBootId: null, priorHostname: null, priorServerBootEpoch: null,
            } }, message,
          ]]);
        } finally { warn.mockRestore(); }
      },
    );

    it.each(["false", undefined])("explains unreadable quarantine with single-replica mode %s", async value => {
      vi.stubEnv("PAPERCLIP_SINGLE_REPLICA", value);
      await fs.writeFile(file, "{");
      const warn = vi.spyOn(logger, "warn");
      try {
        await expectQuarantine("hold_record_unreadable");
        expect(warn).toHaveBeenCalledWith({ key, reason: "hold_record_unreadable", previous: null },
          "workspace source is quarantined: hold record is unreadable");
      } finally { warn.mockRestore(); }
    });

    it("protects only a running holder's own keys until it stops", async () => {
      const unrelated = randomUUID();
      beginWorkspaceSourceHolder(holderId);
      try {
        expect(await claimWorkspaceSourceHold(key, holderId, undefined, db)).toMatchObject({ claimed: true });
        await fs.writeFile(file, "{");
        await expectQuarantine("holder_running");
      } finally { endWorkspaceSourceHolder(holderId); }

      beginWorkspaceSourceHolder(unrelated);
      const otherKey = sourceKey(companyId, randomUUID());
      try {
        expect(await claimWorkspaceSourceHold(otherKey, unrelated, undefined, db)).toMatchObject({ claimed: true });
        await withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {});
      } finally {
        await releaseWorkspaceSourceHolds([otherKey], unrelated);
        endWorkspaceSourceHolder(unrelated);
      }
    });
  });

  it("judges a hold left by another server process by proof of that process, not by age", async () => {
    const companyId = randomUUID();
    const write = async (issueId: string, owner: Record<string, unknown>) => {
      const key = sourceKey(companyId, issueId);
      await fs.mkdir(workspaceSourceHoldsDirectory(), { recursive: true });
      await fs.writeFile(path.join(workspaceSourceHoldsDirectory(), `${createHash("sha256").update(key).digest("hex")}.json`),
        JSON.stringify({ version: 1, key, holderId: randomUUID(), owner, acquiredAt: "2000-01-01T00:00:00.000Z", lostAt: null }));
    };
    // Null where the OS start time cannot be read; a live PID is then
    // unprovable rather than alive, and must quarantine just the same.
    const startedAt = await currentProcessStartedAtMs();
    const stamp = currentLocalOwnerStamp("workspace_source_hold");
    // A live process (this one's PID and start time) under another boot id:
    // however old the record, the source stays quarantined.
    const alive = randomUUID();
    await write(alive, { ...stamp, bootId: randomUUID(), processStartedAt: startedAt === null ? null : new Date(startedAt).toISOString() });
    const refused = await outcome(withIsolatedRepositorySourceLock(other, companyId, alive, async () => "admitted"));
    expect(refused).toEqual({ error: expect.any(WorkspaceSourceQuarantined) });
    expect((refused as { error: WorkspaceSourceQuarantined }).error.reason).toBe(startedAt === null ? "pid_start_unreadable" : "pid_alive");
    // An exited process in this PID space is proven gone: its record is replaced.
    const exited = spawnSync(process.execPath, ["-e", ""]).pid;
    const gone = randomUUID();
    await write(gone, { ...stamp, bootId: randomUUID(), pid: exited, processStartedAt: new Date().toISOString() });
    await expect(withIsolatedRepositorySourceLock(other, companyId, gone, async () => "admitted")).resolves.toBe("admitted");
    expect(await readWorkspaceSourceHold(sourceKey(companyId, gone))).toBeNull();
    // An unreadable record fails closed.
    const corrupt = randomUUID();
    const key = sourceKey(companyId, corrupt);
    await fs.writeFile(path.join(workspaceSourceHoldsDirectory(), `${createHash("sha256").update(key).digest("hex")}.json`), "{");
    expect(await outcome(withIsolatedRepositorySourceLock(other, companyId, corrupt, async () => "admitted", true)))
      .toEqual({ error: expect.any(WorkspaceSourceQuarantined) });
  });
});
