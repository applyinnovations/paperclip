import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { agentService } from "../services/agents.js";
import { heartbeatService } from "../services/heartbeat.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { parseHeartbeatPolicy } from "../services/heartbeat/timer-policy.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_CONCURRENCY_SCHEDULE_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

// Evenings (18:00-08:00 UTC) allow one run, days allow two.
const schedule = { timezone: "UTC", windows: [{ start: "18:00", end: "08:00", maxConcurrentRuns: 1 }] };

describe.skipIf(!support.supported)("concurrency schedule wake (controlled local process adapter)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let coordinator: ReturnType<typeof createDeliveryWorkCoordinator> | undefined;
  let worker: ReturnType<ReturnType<typeof heartbeatService>["registerConcurrencyScheduleWork"]> | undefined;
  const errors: unknown[] = [];
  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("concurrency-schedule-work-");
    db = createDb(external ?? database!.connectionString, { maxConnections: 6, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
  }, 90_000);
  beforeEach(async () => {
    await db.execute(sql`TRUNCATE companies CASCADE`);
    heartbeat = heartbeatService(db); errors.length = 0;
  });
  afterEach(async () => {
    await worker?.stop(); await coordinator?.stop();
    await heartbeat.drainActiveRunExecutions();
    worker = undefined; coordinator = undefined;
    vi.useRealTimers(); vi.restoreAllMocks();
    expect(errors).toEqual([]);
  });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await database?.cleanup(); });

  // Only Date is faked and it keeps advancing in real time, so real timers,
  // sockets and the child process behave normally while the clock sits just
  // before a schedule boundary.
  function clockAt(iso: string) {
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true, now: new Date(iso) });
  }
  async function start() {
    coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true,
      canReconcile: () => true, onError: error => errors.push(error) });
    worker = heartbeat.registerConcurrencyScheduleWork(coordinator, () => true);
    await worker.ready;
  }
  async function fixture() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Schedule", issuePrefix: `S${companyId.slice(0, 7)}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "schedule-user" });
    const [agent] = await db.insert(agents).values({ companyId, name: "Controlled process", role: "engineer", status: "idle",
      adapterType: "process", adapterConfig: { command: process.execPath, args: ["-e", "console.log('schedule-proof')"], cwd: process.cwd() },
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true, maxConcurrentRuns: 2, concurrencySchedule: schedule } },
    }).returning();
    return { companyId, agentId: agent.id };
  }
  async function insertRun(f: { companyId: string; agentId: string }, status: "running" | "queued") {
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, status,
      responsibleUserId: "schedule-user", invocationSource: "automation", contextSnapshot: {},
      ...(status === "running" ? { startedAt: new Date() } : {}) }).returning();
    return run;
  }
  async function status(id: string) {
    return (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]?.status;
  }

  it("starts a queued run when the cap rises at 08:00, with no other event", async () => {
    clockAt("2026-06-01T07:59:57.000Z");
    const f = await fixture();
    const running = await insertRun(f, "running");
    const queued = await insertRun(f, "queued");
    await start();
    // Evening cap 1 with one run going: the queue's own claim leaves it queued.
    await heartbeat.resumeQueuedRunsForAgent(f.companyId, f.agentId);
    expect(await status(queued.id)).toBe("queued");
    expect(coordinator!.nextWakeAt()).toBe(Date.parse("2026-06-01T08:00:00.000Z"));
    expect(parseHeartbeatPolicy((await db.select().from(agents).where(eq(agents.id, f.agentId)))[0]).maxConcurrentRuns).toBe(1);

    await vi.waitFor(async () => expect(["running", "succeeded"]).toContain(await status(queued.id)), { timeout: 10_000 });
    expect(Date.now()).toBeGreaterThanOrEqual(Date.parse("2026-06-01T08:00:00.000Z"));
    await heartbeat.drainActiveRunExecutions();
    expect(await status(queued.id)).toBe("succeeded");
    expect(await status(running.id)).toBe("running");
    // The next wake is the following morning.
    await vi.waitFor(() => expect(coordinator!.nextWakeAt()).toBe(Date.parse("2026-06-02T08:00:00.000Z")), { timeout: 5_000 });
  });

  it("never stops a running run when the cap drops below it at 18:00", async () => {
    clockAt("2026-06-01T17:59:58.000Z");
    const f = await fixture();
    const first = await insertRun(f, "running");
    const second = await insertRun(f, "running");
    await start();
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThanOrEqual(Date.parse("2026-06-01T18:00:01.000Z")), { timeout: 10_000 });
    const queued = await insertRun(f, "queued");
    await heartbeat.resumeQueuedRunsForAgent(f.companyId, f.agentId);
    expect(await status(first.id)).toBe("running");
    expect(await status(second.id)).toBe("running");
    expect(await status(queued.id)).toBe("queued");
  });

  it("recomputes the wake after an agent configuration change", async () => {
    clockAt("2026-06-01T12:00:00.000Z");
    const f = await fixture();
    await start();
    expect(coordinator!.nextWakeAt()).toBe(Date.parse("2026-06-02T08:00:00.000Z"));
    await agentService(db).update(f.agentId, { runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true,
      maxConcurrentRuns: 2, concurrencySchedule: { ...schedule, windows: [{ start: "11:00", end: "13:00", maxConcurrentRuns: 1 }] } } } });
    await vi.waitFor(() => expect(coordinator!.nextWakeAt()).toBe(Date.parse("2026-06-01T13:00:00.000Z")), { timeout: 5_000 });
    await agentService(db).update(f.agentId, { runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true } } });
    await vi.waitFor(() => expect(coordinator!.nextWakeAt()).toBeNull(), { timeout: 5_000 });
  });
});
