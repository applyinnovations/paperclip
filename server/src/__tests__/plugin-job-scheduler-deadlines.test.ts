// Regression tests for .xlab/patches/plugin-job-scheduler-deadlines.md: the
// plugin job scheduler keeps ticking when a wait never settles, and a wait
// that settles late cannot change state a newer tick or run settlement owns.
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createDb, plugins, pluginJobRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { createPluginJobScheduler, type PluginJobSchedulerOptions } from "../services/plugin-job-scheduler.js";
import {
  PluginJobSchedulerDeadlineError,
  activePluginJobSchedulerDiagnostics,
} from "../services/plugin-job-scheduler-deadlines.js";
import { pluginJobStore } from "../services/plugin-job-store.js";
import { pluginRegistryService } from "../services/plugin-registry.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_PLUGIN_SCHEDULE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("plugin job scheduler deadlines", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>, pluginId: string;
  let scheduler: ReturnType<typeof createPluginJobScheduler> | undefined;
  let coordinator: ReturnType<typeof createDeliveryWorkCoordinator> | undefined;
  let events: EventEmitter;
  const rpc = vi.fn<(...args: unknown[]) => Promise<unknown>>();
  const errors: unknown[] = [];
  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("plugin-schedule-deadlines-");
    db = createDb(external ?? temporary!.connectionString, { maxConnections: 6, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
  }, 30_000);
  beforeEach(async () => {
    pluginId = randomUUID(); events = new EventEmitter(); errors.length = 0;
    rpc.mockReset(); rpc.mockResolvedValue({});
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: pluginId, version: "1.0.0", manifestJson: {} as never });
    await Promise.all(Array.from({ length: 6 }, () => db.execute(sql`select pg_sleep(0.01)`)));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"], shouldAdvanceTime: true });
    // Keep every test well away from the next real hourly cron tick.
    vi.setSystemTime(new Date("2026-10-27T12:05:00Z"));
  });
  afterEach(async () => {
    await scheduler?.stop(); await coordinator?.stop(); scheduler = undefined; coordinator = undefined;
    vi.useRealTimers(); vi.restoreAllMocks();
    await db.delete(plugins).where(eq(plugins.id, pluginId));
    // Deadline errors are expected here; any other error the coordinator saw is not.
    expect(errors.filter(error => !(error instanceof PluginJobSchedulerDeadlineError))).toEqual([]);
  });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });
  async function start(options: Partial<PluginJobSchedulerOptions> = {}) {
    const workerManager = { isRunning: () => true, call: rpc, getWorker: () => events } as unknown as PluginWorkerManager;
    scheduler = createPluginJobScheduler({ db, jobStore: pluginJobStore(db), workerManager, ...options });
    coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, canReconcile: () => true,
      onError: error => errors.push(error) });
    await scheduler.start(coordinator);
    await scheduler.registerPlugin(pluginId);
  }
  const job = (key = "hourly", schedule = "0 * * * *") => pluginRegistryService(db).upsertJob(pluginId, key, { schedule });
  const runs = () => db.select().from(pluginJobRuns).where(eq(pluginJobRuns.pluginId, pluginId));
  const deadlineErrors = () => errors.filter(error => error instanceof PluginJobSchedulerDeadlineError);
  async function due(key = "hourly") {
    const row = await job(key);
    await pluginJobStore(db).updateRunTimestamps(row.id, new Date(0), new Date(Date.now() - 1000));
    return row;
  }
  async function completed(count = 1) {
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      expect((await runs()).filter(run => run.status === "succeeded" || run.status === "failed")).toHaveLength(count);
    }, { timeout: 5000 });
  }

  it("abandons a refresh whose database read never settles so later ticks still dispatch", async () => {
    const row = await due();
    // The first refresh reads the job list on a connection that never answers.
    const hung = vi.spyOn(db, "select").mockImplementationOnce(
      (() => ({ from: () => ({ where: () => new Promise(() => {}) }) })) as never);
    await start({ tickTimeoutMs: 5_000 });
    expect(hung).toHaveBeenCalled();
    hung.mockRestore();
    expect(rpc).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    await completed();
    expect(rpc).toHaveBeenCalledOnce();
    expect((await runs())[0]).toMatchObject({ jobId: row.id, status: "succeeded" });
    expect(scheduler!.diagnostics()).toMatchObject({ tickTimeoutCount: 1, tickFailureCount: 1, activeJobCount: 0 });
    expect(scheduler!.diagnostics().lastTickCompletedAt).not.toBeNull();
    expect(deadlineErrors()).toHaveLength(1);
  });

  it("ignores an abandoned refresh whose read resolves while a newer tick is running", async () => {
    // Drive ticks by hand through a stand-in coordinator. The real one reruns
    // the queue after every plugin job write notification, and that rerun
    // would repair lost state; here nothing but the scheduler's own deadline
    // and stale timer can bring it back.
    let deadlineWork: { run(signal: AbortSignal): Promise<unknown>; nextRunAt(): number | null } | undefined;
    let wakes = 0;
    const fakeCoordinator = { register: (_queue: unknown, work: typeof deadlineWork) => {
      deadlineWork = work;
      return { ready: Promise.resolve(), wake: () => { wakes++; } };
    } } as unknown as ReturnType<typeof createDeliveryWorkCoordinator>;
    const workerManager = { isRunning: () => true, call: rpc, getWorker: () => events } as unknown as PluginWorkerManager;
    scheduler = createPluginJobScheduler({ db, jobStore: pluginJobStore(db), workerManager,
      tickIntervalMs: 1_000, tickTimeoutMs: 5_000, staleRunTimeoutMs: 45_000 });

    // `dueNow` is dispatched by the newer tick; `later` is its future deadline;
    // `blocked` has a live run that the newer tick's stale timer must revisit.
    await due("dueNow");
    const later = await job("later");
    const laterAt = new Date(Date.now() + 10 * 60_000);
    await pluginJobStore(db).updateRunTimestamps(later.id, new Date(0), laterAt);
    const blocked = await due("blocked");
    const orphan = await pluginJobStore(db).createRun({ jobId: blocked.id, pluginId, trigger: "schedule" });
    await pluginJobStore(db).markRunning(orphan.id);
    const staleAt = Date.now() + 45_000;

    await scheduler.start(fakeCoordinator);
    await scheduler.registerPlugin(pluginId);

    // The first tick reads the job list on a connection that stops answering.
    const oldRead = deferred<unknown[]>();
    vi.spyOn(db, "select").mockImplementationOnce(
      (() => ({ from: () => ({ where: () => oldRead.promise }) })) as never);
    const oldTick = deadlineWork!.run(new AbortController().signal);
    void oldTick.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(oldTick).rejects.toBeInstanceOf(PluginJobSchedulerDeadlineError);

    // The newer tick arms its stale timer, publishes `later`, then waits on the dispatch write.
    const transaction = db.transaction.bind(db);
    const dispatching = deferred<void>(), release = deferred<void>();
    vi.spyOn(db, "transaction").mockImplementationOnce(((...args: Parameters<typeof db.transaction>) => {
      dispatching.resolve();
      return release.promise.then(() => transaction(...args));
    }) as typeof db.transaction);
    const newTick = deadlineWork!.run(new AbortController().signal);
    await dispatching.promise;

    // Now the abandoned refresh's read returns a snapshot with no runnable jobs.
    oldRead.resolve([]);
    await vi.advanceTimersByTimeAsync(0);
    release.resolve();
    await newTick;
    await completed();
    expect(rpc).toHaveBeenCalledOnce();

    // The newer tick's deadline survives the late read.
    expect(deadlineWork!.nextRunAt()).toBe(laterAt.getTime());
    // So does its stale timer: it wakes the scheduler for `blocked` on time.
    const wakesBeforeStale = wakes;
    await vi.advanceTimersByTimeAsync(Math.max(0, staleAt - Date.now()) + 10);
    expect(wakes).toBe(wakesBeforeStale + 1);
    expect(scheduler.diagnostics()).toMatchObject({ tickTimeoutCount: 1, activeJobCount: 0 });
  });

  it("keeps a run terminal when its timed-out start write lands after completion", async () => {
    const row = await due();
    const store = pluginJobStore(db);
    const startWrite = deferred<void>();
    let lateWrite: Promise<void> | undefined;
    const jobStore = { ...store, markRunning: (runId: string) => {
      lateWrite = startWrite.promise.then(() => store.markRunning(runId));
      return lateWrite;
    } };
    await start({ jobStore, settlementTimeoutMs: 1_000 });
    // The client-side wait is settlementTimeoutMs plus 15s of grace.
    await vi.advanceTimersByTimeAsync(16_000);
    await completed();
    expect(rpc).not.toHaveBeenCalled();
    expect((await runs())[0]).toMatchObject({ jobId: row.id, status: "failed" });
    expect((await runs())[0].error).toContain("plugin job start write did not settle");
    expect(scheduler!.diagnostics().activeJobCount).toBe(0);

    startWrite.resolve();
    await lateWrite;
    const [run] = await runs();
    expect(run).toMatchObject({ status: "failed" });
    expect(run.finishedAt).not.toBeNull();
  });

  it("retries a completion write that never settles without blocking the job or rerunning the plugin", async () => {
    const row = await due();
    const transaction = db.transaction.bind(db);
    let hungWrites = 0;
    // The first transaction after the plugin call is the completion write.
    vi.spyOn(db, "transaction").mockImplementation(((...args: Parameters<typeof db.transaction>) => {
      if (rpc.mock.calls.length > 0 && hungWrites === 0) { hungWrites++; return new Promise(() => {}); }
      return transaction(...args);
    }) as typeof db.transaction);
    await start({ settlementTimeoutMs: 1_000 });
    await vi.waitFor(async () => { await vi.advanceTimersByTimeAsync(100); expect(hungWrites).toBe(1); }, { timeout: 5000 });
    expect(scheduler!.diagnostics().activeJobIds).toEqual([row.id]);
    // The client-side wait is settlementTimeoutMs plus 15s of grace.
    await vi.advanceTimersByTimeAsync(16_000);
    await completed();
    expect(rpc).toHaveBeenCalledOnce();
    expect((await runs())[0]).toMatchObject({ status: "succeeded" });
    expect(scheduler!.diagnostics().activeJobCount).toBe(0);
    expect((await pluginJobStore(db).getJobById(row.id))!.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("exposes per-job start and success times to the metrics endpoint while started", async () => {
    await due();
    expect(activePluginJobSchedulerDiagnostics()).toBeNull();
    await start(); await completed();
    const diagnostics = activePluginJobSchedulerDiagnostics()!;
    expect(diagnostics.running).toBe(true);
    expect(diagnostics.jobs).toEqual([expect.objectContaining({ pluginId, jobKey: "hourly" })]);
    expect(diagnostics.jobs[0].lastSucceededAt).not.toBeNull();
    expect(diagnostics.jobs[0].lastStartedAt! <= diagnostics.jobs[0].lastSucceededAt!).toBe(true);
    await scheduler!.stop();
    expect(activePluginJobSchedulerDiagnostics()).toBeNull();
  });
});
