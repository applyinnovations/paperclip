import { randomUUID } from "node:crypto";
import { createDb, pluginWebhookDeliveries, plugins } from "@paperclipai/db";
import { Registry } from "@prometheus-io/client";
import { asc } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { logger } from "../middleware/logger.js";
import { errorHandler } from "../middleware/index.js";
import { pluginRoutes } from "../routes/plugins.js";
import { pluginJobStore } from "./plugin-job-store.js";
import {
  PLUGIN_WEBHOOK_DELIVERY_FAILED_RETENTION_DEFAULT_DAYS,
  PLUGIN_WEBHOOK_DELIVERY_SETTLED_RETENTION_DEFAULT_DAYS,
  pluginWebhookDeliveryRetentionService,
  registerPluginWebhookDeliveryRetentionMetrics,
  resetPluginWebhookDeliveryRetentionMetricsForTest,
} from "./plugin-webhook-delivery-retention.js";
import {
  PLUGIN_WEBHOOK_DELIVERY_RETENTION_RECHECK_MS,
  registerPluginWebhookDeliveryRetentionWork,
} from "./plugin-webhook-delivery-retention-work.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe("plugin webhook delivery retention worker lifecycle", () => {
  it("schedules continuation while hasMore, an hourly recheck when caught up, and restarts the pass after an error", async () => {
    let registeredTask: {
      run: (signal: AbortSignal) => Promise<void>;
      nextRunAt: () => number | null;
    } | null = null;
    const stopSpy = vi.fn(async () => undefined);
    const coordinator = {
      register: vi.fn((_queue: string, task: NonNullable<typeof registeredTask>) => {
        registeredTask = task;
        return { ready: Promise.resolve(), wake: vi.fn(), stop: stopSpy };
      }),
    };
    const cursor1 = { createdAt: new Date("2026-12-01T00:00:00.000Z"), id: randomUUID() };
    const counts = { settled: 0, failed: 0, abandoned: 0, dryRun: false };
    const sweep = vi
      .fn()
      .mockResolvedValueOnce({ ...counts, settled: 500, deleted: 500, hasMore: true, cursor: cursor1 })
      .mockRejectedValueOnce(new Error("transient db error"))
      .mockResolvedValueOnce({ ...counts, failed: 3, deleted: 3, hasMore: false, cursor: null });

    const work = registerPluginWebhookDeliveryRetentionWork(coordinator as any, { sweep }, () => true);
    expect(coordinator.register).toHaveBeenCalledWith("plugin-webhook-delivery-retention", expect.anything());

    const controller = new AbortController();
    const baseTime = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseTime);
    try {
      await registeredTask!.run(controller.signal);
      expect(sweep).toHaveBeenNthCalledWith(1, expect.any(Date), null, controller.signal);
      expect(registeredTask!.nextRunAt()).toBe(baseTime + 5_000);

      nowSpy.mockReturnValue(baseTime + 6_000);
      await expect(registeredTask!.run(controller.signal)).rejects.toThrow("transient db error");
      expect(sweep).toHaveBeenNthCalledWith(2, expect.any(Date), cursor1, controller.signal);

      nowSpy.mockReturnValue(baseTime + 120_000);
      await registeredTask!.run(controller.signal);
      expect(sweep).toHaveBeenNthCalledWith(3, expect.any(Date), null, controller.signal);
      expect(registeredTask!.nextRunAt()).toBe(baseTime + 120_000 + PLUGIN_WEBHOOK_DELIVERY_RETENTION_RECHECK_MS);
    } finally {
      nowSpy.mockRestore();
    }

    await work.stop();
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });
});

const support = await getEmbeddedPostgresTestSupport();

type DeliveryStatus = "success" | "succeeded" | "failed" | "pending" | "processing" | "other";

describe.skipIf(!support.supported)("plugin webhook delivery retention", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let pluginId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("plugin-webhook-delivery-retention-");
    db = createDb(database.connectionString);
    pluginId = randomUUID();
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: "paperclip.webhook-retention-test",
      packageName: "@paperclipai/plugin-webhook-retention-test",
      version: "0.0.1",
      apiVersion: 1,
      categories: ["automation"],
      manifestJson: {
        id: "paperclip.webhook-retention-test",
        apiVersion: 1,
        name: "Webhook retention test",
        version: "0.0.1",
        entrypoints: {},
        capabilities: [],
      } as never,
      status: "ready",
    });
  }, 60_000);

  beforeEach(async () => {
    await db.delete(pluginWebhookDeliveries);
    resetPluginWebhookDeliveryRetentionMetricsForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function insertDelivery(
    now: Date,
    input: { status: DeliveryStatus; createdAgoMs: number; finishedAgoMs?: number | null },
  ): Promise<string> {
    const id = randomUUID();
    await db.insert(pluginWebhookDeliveries).values({
      id,
      pluginId,
      webhookKey: "hook",
      status: input.status as never,
      payload: { body: "x".repeat(64) },
      createdAt: new Date(now.getTime() - input.createdAgoMs),
      finishedAt: input.finishedAgoMs == null ? null : new Date(now.getTime() - input.finishedAgoMs),
    });
    return id;
  }

  async function remainingIds(): Promise<Set<string>> {
    const rows = await db
      .select({ id: pluginWebhookDeliveries.id })
      .from(pluginWebhookDeliveries)
      .orderBy(asc(pluginWebhookDeliveries.createdAt));
    return new Set(rows.map((row) => row.id));
  }

  it("deletes settled rows after 3 days, failed and abandoned rows after 14 days, and keeps everything else", async () => {
    expect(PLUGIN_WEBHOOK_DELIVERY_SETTLED_RETENTION_DEFAULT_DAYS).toBe(3);
    expect(PLUGIN_WEBHOOK_DELIVERY_FAILED_RETENTION_DEFAULT_DAYS).toBe(14);
    const now = new Date();
    const deleted = [
      await insertDelivery(now, { status: "success", createdAgoMs: 4 * DAY, finishedAgoMs: 4 * DAY }),
      await insertDelivery(now, { status: "succeeded", createdAgoMs: 4 * DAY, finishedAgoMs: 4 * DAY }),
      await insertDelivery(now, { status: "failed", createdAgoMs: 16 * DAY, finishedAgoMs: 15 * DAY }),
      await insertDelivery(now, { status: "failed", createdAgoMs: 15 * DAY, finishedAgoMs: null }),
      await insertDelivery(now, { status: "pending", createdAgoMs: 15 * DAY }),
      await insertDelivery(now, { status: "processing", createdAgoMs: 15 * DAY }),
    ];
    const kept = [
      await insertDelivery(now, { status: "success", createdAgoMs: 2 * DAY, finishedAgoMs: 2 * DAY }),
      await insertDelivery(now, { status: "succeeded", createdAgoMs: 2 * DAY, finishedAgoMs: 2 * DAY }),
      await insertDelivery(now, { status: "failed", createdAgoMs: 13 * DAY, finishedAgoMs: 13 * DAY }),
      await insertDelivery(now, { status: "failed", createdAgoMs: 13 * DAY, finishedAgoMs: null }),
      // Created long ago but only finished inside the window: finished_at wins.
      await insertDelivery(now, { status: "failed", createdAgoMs: 20 * DAY, finishedAgoMs: 13 * DAY }),
      await insertDelivery(now, { status: "pending", createdAgoMs: HOUR }),
      await insertDelivery(now, { status: "pending", createdAgoMs: 13 * DAY }),
      await insertDelivery(now, { status: "processing", createdAgoMs: 13 * DAY }),
      await insertDelivery(now, { status: "other", createdAgoMs: 60 * DAY }),
    ];
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);

    const service = pluginWebhookDeliveryRetentionService(db);
    const result = await service.sweep(now);

    expect(result).toEqual({
      settled: 2,
      failed: 2,
      abandoned: 2,
      deleted: 6,
      dryRun: false,
      hasMore: false,
      cursor: null,
    });
    const remaining = await remainingIds();
    for (const id of deleted) expect(remaining.has(id)).toBe(false);
    for (const id of kept) expect(remaining.has(id)).toBe(true);
    expect(remaining.size).toBe(kept.length);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ settled: 2, failed: 2, abandoned: 2, deleted: 6, hasMore: false, dryRun: false }),
      "plugin webhook delivery retention",
    );

    // Caught up: the next sweep deletes nothing and logs nothing.
    info.mockClear();
    expect(await service.sweep(now)).toMatchObject({ deleted: 0, hasMore: false, cursor: null });
    expect(info).not.toHaveBeenCalled();

    // The deleted-rows counter reports each class.
    const registry = new Registry();
    registerPluginWebhookDeliveryRetentionMetrics(registry);
    const metrics = await registry.metrics();
    expect(metrics).toContain('paperclip_plugin_webhook_delivery_retention_deleted_total{class="settled"} 2');
    expect(metrics).toContain('paperclip_plugin_webhook_delivery_retention_deleted_total{class="failed"} 2');
    expect(metrics).toContain('paperclip_plugin_webhook_delivery_retention_deleted_total{class="abandoned"} 2');
  });

  it("deletes a pending row past the failed horizon but never one younger than 24 hours", async () => {
    const now = new Date();
    const pending25h = await insertDelivery(now, { status: "pending", createdAgoMs: 25 * HOUR });
    const processing25h = await insertDelivery(now, { status: "processing", createdAgoMs: 25 * HOUR });
    const pending23h = await insertDelivery(now, { status: "pending", createdAgoMs: 23 * HOUR });
    const pending2h = await insertDelivery(now, { status: "processing", createdAgoMs: 2 * HOUR });

    // A one-hour failed horizon is far below the production floor; the 24-hour
    // guard still keeps live deliveries.
    const shortHorizon = pluginWebhookDeliveryRetentionService(db, { failedRetentionDays: 1 / 24 });
    expect(await shortHorizon.sweep(now)).toMatchObject({ abandoned: 2, deleted: 2 });

    const remaining = await remainingIds();
    expect(remaining.has(pending25h)).toBe(false);
    expect(remaining.has(processing25h)).toBe(false);
    expect(remaining.has(pending23h)).toBe(true);
    expect(remaining.has(pending2h)).toBe(true);

    // A one-day horizon: 25h-old pending rows are past it, 23h-old ones are not.
    const pendingAgain25h = await insertDelivery(now, { status: "pending", createdAgoMs: 25 * HOUR });
    const oneDay = pluginWebhookDeliveryRetentionService(db, { failedRetentionDays: 1 });
    expect(await oneDay.sweep(now)).toMatchObject({ abandoned: 1, deleted: 1 });
    const afterOneDay = await remainingIds();
    expect(afterOneDay.has(pendingAgain25h)).toBe(false);
    expect(afterOneDay.has(pending23h)).toBe(true);
  });

  it("keeps batches within the batch size, resumes by cursor after the batch budget, and drains the backlog", async () => {
    const now = new Date();
    for (let index = 0; index < 8; index++) {
      await insertDelivery(now, { status: "success", createdAgoMs: 10 * DAY - index * HOUR });
    }
    const keep = await insertDelivery(now, { status: "success", createdAgoMs: HOUR });
    const execute = db.execute.bind(db);
    const batchSizes: number[] = [];
    vi.spyOn(db, "execute").mockImplementation((async (query: Parameters<typeof db.execute>[0]) => {
      const rows = await execute(query);
      batchSizes.push(rows.length);
      return rows;
    }) as typeof db.execute);

    const service = pluginWebhookDeliveryRetentionService(db, { batchSize: 3, maxBatchesPerSweep: 2 });
    const pass1 = await service.sweep(now);
    expect(pass1).toMatchObject({ settled: 6, deleted: 6, hasMore: true });
    expect(pass1.cursor).not.toBeNull();

    const pass2 = await service.sweep(now, pass1.cursor);
    expect(pass2).toMatchObject({ settled: 2, deleted: 2, hasMore: false, cursor: null });

    expect(batchSizes).toEqual([3, 3, 2]);
    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(3);
    expect([...(await remainingIds())]).toEqual([keep]);

    // A pre-aborted sweep does nothing.
    const aborted = new AbortController();
    aborted.abort();
    expect(await service.sweep(now, null, aborted.signal)).toMatchObject({ deleted: 0, hasMore: false });
  });

  it("dry run counts and logs eligible rows without deleting them, walking the backlog by cursor", async () => {
    const now = new Date();
    for (let index = 0; index < 5; index++) {
      await insertDelivery(now, { status: "failed", createdAgoMs: 30 * DAY - index * HOUR });
    }
    await insertDelivery(now, { status: "success", createdAgoMs: 5 * DAY });
    await insertDelivery(now, { status: "success", createdAgoMs: HOUR });
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);

    const dryRun = pluginWebhookDeliveryRetentionService(db, { dryRun: true, batchSize: 2, maxBatchesPerSweep: 2 });
    const pass1 = await dryRun.sweep(now);
    expect(pass1).toMatchObject({ failed: 4, deleted: 4, dryRun: true, hasMore: true });
    const pass2 = await dryRun.sweep(now, pass1.cursor);
    expect(pass2).toMatchObject({ failed: 1, settled: 1, deleted: 2, dryRun: true, hasMore: false, cursor: null });

    expect((await remainingIds()).size).toBe(7);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ failed: 4, deleted: 4, dryRun: true, hasMore: true }),
      "plugin webhook delivery retention",
    );

    const registry = new Registry();
    registerPluginWebhookDeliveryRetentionMetrics(registry);
    expect(await registry.metrics()).toContain('paperclip_plugin_webhook_delivery_retention_deleted_total{class="failed"} 0');
  });

  it("leaves the plugin dashboard's 10 newest deliveries in place after a sweep", async () => {
    const now = new Date();
    const newest: string[] = [];
    for (let index = 0; index < 12; index++) {
      newest.push(await insertDelivery(now, { status: "success", createdAgoMs: (index + 1) * HOUR }));
    }
    for (let index = 0; index < 5; index++) {
      await insertDelivery(now, { status: "success", createdAgoMs: (5 + index) * DAY });
    }
    await insertDelivery(now, { status: "failed", createdAgoMs: 20 * DAY, finishedAgoMs: 20 * DAY });

    expect(await pluginWebhookDeliveryRetentionService(db).sweep(now)).toMatchObject({ settled: 5, failed: 1 });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = {
        type: "board",
        source: "session",
        userId: `admin-${randomUUID()}`,
        companyIds: [],
        memberships: [],
        isInstanceAdmin: true,
      };
      next();
    });
    app.use("/api", pluginRoutes(db, {} as never, { jobStore: pluginJobStore(db) } as never, undefined, undefined, undefined));
    app.use(errorHandler);

    const res = await request(app).get(`/api/plugins/${pluginId}/dashboard`);
    expect(res.status).toBe(200);
    expect(res.body.recentWebhookDeliveries.map((row: { id: string }) => row.id)).toEqual(newest.slice(0, 10));
  });
});
