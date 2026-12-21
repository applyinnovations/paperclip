import { randomUUID } from "node:crypto";
import {
  accountingRuntimeBaselines, agents, companies, costAdjustments, costEvents, createDb, heartbeatRuns,
  issues, nativeRunFinalizations, runUsageReceipts, type Db,
} from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { loadConfig } from "../config.js";
import { createProcessMetricsRegistry } from "../process-metrics.js";
import { accountRunCost } from "./run-cost-accounting.js";
import { runUsageReceiptRetentionService, receiptRetentionDeleted } from "./run-usage-receipt-retention.js";
import { registerRunUsageReceiptRetentionWork } from "./run-usage-receipt-retention-work.js";
import { persistUsageReceiptInTransaction, type UsageReceiptEnvelope } from "./usage-receipts.js";

const now = new Date();
const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
const live = { tierADays: 7, tierBDays: 90, dryRun: false };

it("defaults to dry-run and enforces both floors and tier order", () => {
  const prefix = "PAPERCLIP_RUN_USAGE_RECEIPT_RETENTION_";
  try {
    for (const key of ["ENABLED", "DRY_RUN", "TIER_A_DAYS", "TIER_B_DAYS"]) vi.stubEnv(prefix + key, undefined);
    expect(loadConfig(null)).toMatchObject({
      runUsageReceiptRetentionEnabled: true, runUsageReceiptRetentionDryRun: true,
      runUsageReceiptRetentionTierADays: 7, runUsageReceiptRetentionTierBDays: 90,
    });
    vi.stubEnv(prefix + "ENABLED", "false");
    vi.stubEnv(prefix + "DRY_RUN", "false");
    vi.stubEnv(prefix + "TIER_A_DAYS", "0");
    vi.stubEnv(prefix + "TIER_B_DAYS", "1");
    expect(loadConfig(null)).toMatchObject({
      runUsageReceiptRetentionEnabled: false, runUsageReceiptRetentionDryRun: false,
      runUsageReceiptRetentionTierADays: 3, runUsageReceiptRetentionTierBDays: 30,
    });
    vi.stubEnv(prefix + "TIER_A_DAYS", "45");
    expect(loadConfig(null).runUsageReceiptRetentionTierBDays).toBe(45);
  } finally { vi.unstubAllEnvs(); }
});

it("defers during drain, continues from the keyset and sleeps hourly after a pass", async () => {
  const stop = vi.fn();
  const register = vi.fn().mockReturnValue({ ready: Promise.resolve(), wake: vi.fn(), stop });
  const cursor = randomUUID();
  const sweep = vi.fn().mockResolvedValueOnce({ cursor, hasMore: true }).mockResolvedValueOnce({ cursor: null, hasMore: false });
  let enabled = false;
  const work = registerRunUsageReceiptRetentionWork(
    { register } as unknown as Parameters<typeof registerRunUsageReceiptRetentionWork>[0], { sweep }, () => enabled,
  );
  const task = register.mock.calls[0][1];
  const signal = new AbortController().signal;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now.getTime());
  try {
    await task.run(signal);
    expect(sweep).not.toHaveBeenCalled();
    enabled = true;
    await task.run(signal);
    expect(task.nextRunAt()).toBe(now.getTime() + 5000);
    clock.mockReturnValue(now.getTime() + 5000);
    await task.run(signal);
    expect(sweep).toHaveBeenLastCalledWith(expect.any(Date), cursor, signal);
    expect(task.nextRunAt()).toBe(Date.now() + 3_600_000);
  } finally {
    clock.mockRestore();
    await work.stop();
  }
  expect(stop).toHaveBeenCalledOnce();
});

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("run usage receipt retention", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("receipt-retention-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterEach(async () => {
    await db.execute(sql`truncate companies cascade`);
  });
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  let prefix = 0;
  async function seed(days: number, change: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), sourceId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Retention", issuePrefix: "RET" + ++prefix });
    await db.insert(agents).values({ id: agentId, companyId, name: "Retention", adapterType: "process" });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, invocationSource: "on_demand", status: "succeeded",
      finishedAt: ago(days), costAccountedAt: ago(days), costAccountingPending: false,
      usageJson: { accountingReceiptSourceId: sourceId, accountingReceiptSequence: 3 }, ...change,
    });
    return { companyId, runId, sourceId };
  }

  type Owner = Awaited<ReturnType<typeof seed>>;
  function receipt(owner: Owner, sequence: number, costUsd = 0.01): UsageReceiptEnvelope {
    return {
      ...owner, schema: "paperclip/accounting-receipt/v1", id: randomUUID(), sequence,
      adapterType: "process", receivedAt: now.toISOString(),
      receipt: {
        complete: true, usageBasis: "per_run", usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 2 },
        provider: "test", biller: "test", model: "test", billingType: "metered_api", costUsd, costStatus: "reported",
        pricingProvenance: { source: "provider_reported", version: "test" },
      },
    };
  }
  const persist = (item: UsageReceiptEnvelope) =>
    db.transaction(tx => persistUsageReceiptInTransaction(tx as unknown as Db, item));
  async function checkpoints(owner: Owner, count = 3) {
    const items = Array.from({ length: count }, (_, i) => receipt(owner, i + 1));
    for (const item of items) await persist(item);
    return items;
  }
  const journal = (owner: Owner) => db.select().from(runUsageReceipts)
    .where(eq(runUsageReceipts.runId, owner.runId)).orderBy(runUsageReceipts.id);
  const run = async (owner: Owner) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, owner.runId)))[0];

  it("counts each dry page once, then deletes only expired rows and exports only committed deletes", async () => {
    const owners = [];
    for (const days of [6, 7, 8, 89, 90, 91]) {
      const owner = await seed(days);
      await checkpoints(owner);
      owners.push(owner);
    }
    const registry = createProcessMetricsRegistry();
    const metric = "paperclip_run_usage_receipt_retention_deleted_total";
    const a = receiptRetentionDeleted("A"), b = receiptRetentionDeleted("B");
    const dry = runUsageReceiptRetentionService(db, {
      ...live, dryRun: true, runBatchSize: 2, maxBatchesPerSweep: 1, deleteBatchSize: 1,
    });
    const first = await dry.sweep(now);
    expect(first.hasMore).toBe(true);
    const second = await dry.sweep(now, first.cursor);
    expect(second.cursor).not.toBe(first.cursor);
    expect(first.A.deleted + second.A.deleted).toBe(6);
    expect(first.A.pinnedKept + second.A.pinnedKept).toBe(3);
    expect(first.B.deleted + second.B.deleted).toBe(3);
    expect(await dry.sweep(now, second.cursor)).toMatchObject({ cursor: null, hasMore: false });
    expect(await db.select().from(runUsageReceipts)).toHaveLength(18);
    expect(await registry.metrics()).toContain(`${metric}{tier="A"} ${a}`);
    expect(await registry.metrics()).toContain(`${metric}{tier="B"} ${b}`);
    const service = runUsageReceiptRetentionService(db, live);
    expect(await service.sweep(now)).toMatchObject({
      A: { deleted: 6, pinnedKept: 3, runsChecked: 3 }, B: { deleted: 3, pinnedKept: 0, runsChecked: 1 },
    });
    expect(await Promise.all(owners.map(async owner => (await journal(owner)).length))).toEqual([3, 3, 1, 1, 1, 0]);
    expect(await registry.metrics()).toContain(`${metric}{tier="A"} ${a + 6}`);
    expect(await registry.metrics()).toContain(`${metric}{tier="B"} ${b + 3}`);
    expect(await service.sweep(now)).toMatchObject({ A: { deleted: 0 }, B: { deleted: 0 } });
  });

  it("excludes every unsettled state even beyond B and accepts only completed unleased finalization", async () => {
    const changes: Partial<typeof heartbeatRuns.$inferInsert>[] = [
      { status: "running" }, { status: "queued" }, { finishedAt: null }, { costAccountedAt: null },
      { costAccountingPending: true }, { usageJson: { accountingLateReceiptPending: true } },
      { usageJson: { accountingLateReceiptDebts: { unresolved: false } } },
      { usageJson: { accountingSourceReceiptPending: "handoff" } },
    ];
    for (const change of changes) {
      const owner = await seed(91);
      await checkpoints(owner);
      await db.update(heartbeatRuns).set(change).where(eq(heartbeatRuns.id, owner.runId));
    }
    for (const [phase, leaseOwner] of [["finalizing", null], ["committed", "held"]] as const) {
      const owner = await seed(91);
      await checkpoints(owner);
      const [issue] = await db.insert(issues).values({ companyId: owner.companyId, title: "Closing" }).returning();
      await db.update(heartbeatRuns).set({ nativeIssueId: issue.id }).where(eq(heartbeatRuns.id, owner.runId));
      await db.insert(nativeRunFinalizations).values({
        companyId: owner.companyId, runId: owner.runId, issueId: issue.id, phase, leaseOwner,
      });
    }
    const before = await db.select().from(runUsageReceipts).orderBy(runUsageReceipts.id);
    for (const dryRun of [true, false]) {
      const result = await runUsageReceiptRetentionService(db, { ...live, dryRun }).sweep(now);
      expect(result.B.deleted).toBe(0);
    }
    expect(await db.select().from(runUsageReceipts).orderBy(runUsageReceipts.id)).toEqual(before);
    await db.update(nativeRunFinalizations).set({ phase: "terminal_failure", leaseOwner: null });
    expect((await runUsageReceiptRetentionService(db, live).sweep(now)).B.deleted).toBe(6);
  });

  it("keeps exact fences below equal-evidence maxima, all ID pins and unfenced delta replay evidence", async () => {
    const owner = await seed(8, { costAccountedAt: null });
    const closed = { ...owner, sourceId: randomUUID() };
    const old = await checkpoints(closed, 2);
    await db.update(heartbeatRuns).set({ usageJson: {
      accountingReceiptSourceId: owner.sourceId, accountingReceiptSequence: 0,
      accountingReceiptSourceFences: { [closed.sourceId]: 2 },
    } }).where(eq(heartbeatRuns.id, owner.runId));
    const post = receipt(closed, 3);
    await persist(post);
    expect((await run(owner)).usageJson?.accountingSourceReceiptPending).toBeUndefined();
    const active = await checkpoints(owner, 5);
    const independent = { ...owner, sourceId: randomUUID() };
    const deltas = [1, 2].map(sequence => ({
      ...receipt(independent, sequence), lateDelta: { attribution: "exact" as const, reportedByRunId: randomUUID() },
    }));
    for (const delta of deltas) await persist(delta);
    await db.update(heartbeatRuns).set({
      costAccountedAt: ago(8), costAccountingPending: false,
      usageJson: {
        accountingReceiptSourceId: owner.sourceId, accountingReceiptSequence: 5,
        accountingReceiptSourceFences: { [closed.sourceId]: 2 }, accountingReceiptId: active[1].id,
        accountingReconciledReceiptId: active[2].id, accountingLateReceiptId: active[3].id,
        accountingLateReceiptDebts: null,
      },
    }).where(eq(heartbeatRuns.id, owner.runId));
    const before = await journal(owner);
    const result = await runUsageReceiptRetentionService(db, live).sweep(now);
    expect(result.A).toMatchObject({ pinnedKept: 8, deleted: 2 });
    expect(await journal(owner)).toEqual(before.filter(row => ![old[0].id, active[0].id].includes(row.id)));
    for (const item of [active[0], old[0], deltas[0]]) {
      expect(await persist(item)).toEqual({ reconciliationRequired: false });
      expect((await run(owner)).costAccountingPending).toBe(false);
      expect((await run(owner)).usageJson?.accountingLateReceiptDebts).toBeNull();
    }
  });

  it("preserves the ledger and reconciles the same late corrections with and without pruning", async () => {
    const ledger = async () => ({
      events: await db.select().from(costEvents).orderBy(costEvents.id),
      adjustments: await db.select().from(costAdjustments).orderBy(costAdjustments.id),
      baselines: await db.select().from(accountingRuntimeBaselines).orderBy(accountingRuntimeBaselines.agentId),
      runs: await db.select().from(heartbeatRuns).orderBy(heartbeatRuns.id),
    });
    const owners = [];
    for (const age of [6, 8]) {
      const owner = await seed(age, { costAccountingPending: true, costAccountedAt: null });
      await db.update(heartbeatRuns).set({ usageJson: { accountingReceiptSourceId: owner.sourceId, accountingReceiptSequence: 0 } })
        .where(eq(heartbeatRuns.id, owner.runId));
      await checkpoints(owner);
      await accountRunCost(db, owner.runId);
      expect(await persist(receipt(owner, 4, 0.025))).toEqual({ reconciliationRequired: true });
      expect(await accountRunCost(db, owner.runId)).toBe(true);
      owners.push(owner);
    }
    const before = await ledger();
    expect(before.events).toHaveLength(2);
    expect(before.adjustments).toHaveLength(2);
    expect(before.baselines).toHaveLength(2);
    const service = runUsageReceiptRetentionService(db, live);
    expect((await service.sweep(now)).A.deleted).toBe(2);
    expect(await ledger()).toEqual(before);
    for (const owner of owners) {
      expect(await persist(receipt(owner, 5, 0.04))).toEqual({ reconciliationRequired: true });
      expect(await accountRunCost(db, owner.runId)).toBe(true);
      expect(await accountRunCost(db, owner.runId)).toBe(false);
      expect((await run(owner)).usageJson).toMatchObject({ accountingLateReceiptPending: false, accountingReconciledReceiptSequence: 5 });
    }
    const after = await ledger();
    expect(after.events.map(event => event.costCents)).toEqual([4, 4]);
    expect(after.adjustments).toHaveLength(4);
    expect((await service.sweep(ago(-100))).B.deleted).toBe(8);
    expect(await ledger()).toEqual(after);
  });

  it("keeps provider evidence until settlement and cannot reclassify accounted native failures", async () => {
    const owner = await seed(8, { runtimeMode: "native", status: "failed" });
    await checkpoints(owner);
    await db.update(heartbeatRuns).set({ usageJson: { accountingReceiptSourceId: owner.sourceId, accountingReceiptSequence: 0 } })
      .where(eq(heartbeatRuns.id, owner.runId));
    const service = runUsageReceiptRetentionService(db, live);
    await service.sweep(now);
    expect(await journal(owner)).toHaveLength(1);
    const before = await run(owner);
    await service.sweep(ago(-100));
    expect(await journal(owner)).toHaveLength(0);
    expect(await accountRunCost(db, owner.runId)).toBe(false);
    expect(await run(owner)).toEqual(before);
    expect(await db.select().from(costEvents)).toHaveLength(0);
  });

  it("skips an accounting lock and rechecks settlement after the writer commits", async () => {
    const owner = await seed(91);
    await checkpoints(owner);
    const service = runUsageReceiptRetentionService(db, live);
    await db.transaction(async tx => {
      await tx.update(heartbeatRuns).set({ costAccountingPending: true }).where(eq(heartbeatRuns.id, owner.runId));
      expect((await service.sweep(now)).B.deleted).toBe(0);
    });
    expect((await service.sweep(now)).B.deleted).toBe(0);
    expect(await journal(owner)).toHaveLength(3);
    await db.update(heartbeatRuns).set({ costAccountingPending: false }).where(eq(heartbeatRuns.id, owner.runId));
    expect((await service.sweep(now)).B.deleted).toBe(3);
  });

  it("rolls back a failing delete, respects the live budget and can restart mid-page", async () => {
    const owner = await seed(91);
    await checkpoints(owner);
    const options = { ...live, deleteBatchSize: 1, maxBatchesPerSweep: 1 };
    const service = runUsageReceiptRetentionService(db, options);
    const first = await service.sweep(now);
    expect(first).toMatchObject({ B: { deleted: 1 }, hasMore: true, cursor: null });
    const before = await journal(owner);
    const counter = receiptRetentionDeleted("B");
    await expect(db.transaction(async tx => {
      await tx.execute(sql`create function pg_temp.fail_batch() returns trigger language plpgsql as $$
        begin raise exception 'retention failure'; end $$`);
      await tx.execute(sql`create trigger fail_retention after delete on run_usage_receipts
        for each statement execute function pg_temp.fail_batch()`);
      await runUsageReceiptRetentionService(tx as unknown as Db, options).sweep(now, first.cursor);
    })).rejects.toThrow(/delete from|retention failure/i);
    expect(await journal(owner)).toEqual(before);
    expect(receiptRetentionDeleted("B")).toBe(counter);
    expect((await service.sweep(now, first.cursor)).hasMore).toBe(true);
    expect(await runUsageReceiptRetentionService(db, options).sweep(now)).toMatchObject({ B: { deleted: 1 }, hasMore: false });
    expect(await journal(owner)).toHaveLength(0);
  });
});
