import { randomUUID } from "node:crypto";
import { agents, agentWakeupRequests, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { closeTestDatabase, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { createHeartbeatQueueTestDependencies as callbacks } from "../../__tests__/helpers/heartbeat-queue.js";
import { readUndispatchedQueuedRuns } from "../queued-run-dispatch-liveness.js";
import { createHeartbeatQueue } from "./queue.js";
import { AgentRunSlotsFull, assertAgentRunSlotFree } from "./run-slot-admission.js";

// APP-7816: run-slot admission and dispatch liveness use the same effective
// cap as `startNextQueuedRunForAgent`, `parseHeartbeatPolicy(agent, now)`,
// so a `heartbeat.concurrencySchedule` window that raises or lowers the cap
// is honoured at claim time and by the undispatched-queued-run listing.

const IN_WINDOW = new Date("2026-12-17T12:00:00.000Z");
const OUT_OF_WINDOW = new Date("2026-12-17T20:00:00.000Z");
const scheduleWindow = (maxConcurrentRuns: number, start = "09:00", end = "17:00") =>
  ({ timezone: "UTC", windows: [{ start, end, maxConcurrentRuns }] });
const RAISED = { maxConcurrentRuns: 1, concurrencySchedule: scheduleWindow(3) };
const LOWERED = { maxConcurrentRuns: 3, concurrencySchedule: scheduleWindow(1) };

const clock = (minuteOfDay: number) => {
  const minutes = ((minuteOfDay % 1440) + 1440) % 1440;
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
};

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_QUEUE_TEST_DATABASE_URL");
const support = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Skipping concurrency schedule admission tests: ${support.reason}`);

describe.skipIf(!support.supported)("concurrencySchedule effective cap in run-slot admission and dispatch liveness", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("paperclip-run-slot-concurrency-schedule");
    db = createDb(external ?? database!.connectionString, { maxConnections: 4 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await closeTestDatabase(db, database);
  });
  beforeEach(async () => {
    await db.execute(sql`truncate table companies restart identity cascade`);
  });

  async function seed(heartbeat: Record<string, unknown>, options: { running: number; queued: number;
    adapterType?: string; adapterConfig?: Record<string, unknown>; companyId?: string }) {
    const companyId = options.companyId ?? (await db.insert(companies).values({ name: "Schedule caps",
      issuePrefix: `S${randomUUID().slice(0, 6).toUpperCase()}` }).returning())[0]!.id;
    const [agent] = await db.insert(agents).values({ companyId, name: `Agent ${randomUUID().slice(0, 8)}`, role: "engineer",
      status: "idle", adapterType: options.adapterType ?? "process", adapterConfig: options.adapterConfig ?? {},
      runtimeConfig: { heartbeat } }).returning();
    for (let index = 0; index < options.running; index += 1) {
      await db.insert(heartbeatRuns).values({ companyId, agentId: agent!.id, status: "running",
        startedAt: new Date(Date.now() - 60 * 60_000), createdAt: new Date(Date.now() - 60 * 60_000) });
    }
    const queued: Array<typeof heartbeatRuns.$inferSelect> = [];
    for (let index = 0; index < options.queued; index += 1) {
      const [issue] = await db.insert(issues).values({ companyId, title: `Queued task ${index}`, status: "todo",
        assigneeAgentId: agent!.id }).returning();
      const [wake] = await db.insert(agentWakeupRequests).values({ companyId, agentId: agent!.id, source: "assignment",
        status: "claimed", claimedAt: new Date() }).returning();
      const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent!.id, status: "queued",
        invocationSource: "assignment", wakeupRequestId: wake!.id, responsibleUserId: "queue-test-user",
        issueId: issue!.id, contextSnapshot: { issueId: issue!.id },
        createdAt: new Date(Date.now() - (options.queued - index) * 1_000) }).returning();
      await db.update(issues).set({ executionRunId: run!.id, executionAgentNameKey: agent!.name, executionLockedAt: new Date() })
        .where(eq(issues.id, issue!.id));
      queued.push(run!);
    }
    return { companyId, agent: agent!, queued };
  }

  const undispatched = async (companyId: string, now: Date, pageSize?: number) =>
    (await readUndispatchedQueuedRuns(db, { companyId, now, pageSize })).runs.map(run => run.runId);

  describe("run-slot admission", () => {
    it("admits up to a raised window cap and refuses above it", async () => {
      const { agent, queued } = await seed(RAISED, { running: 1, queued: 1 });
      await expect(assertAgentRunSlotFree(db, queued[0]!, IN_WINDOW)).resolves.toBeUndefined();
      // Outside the window the base cap of 1 applies again.
      await expect(assertAgentRunSlotFree(db, queued[0]!, OUT_OF_WINDOW)).rejects.toBeInstanceOf(AgentRunSlotsFull);

      for (let index = 0; index < 2; index += 1) {
        await db.insert(heartbeatRuns).values({ companyId: agent.companyId, agentId: agent.id, status: "running", startedAt: new Date() });
      }
      await expect(assertAgentRunSlotFree(db, queued[0]!, IN_WINDOW)).rejects.toMatchObject({ running: 3, limit: 3 });
    });

    it("refuses at a lowered window cap below the base cap", async () => {
      const { queued } = await seed(LOWERED, { running: 1, queued: 1 });
      await expect(assertAgentRunSlotFree(db, queued[0]!, IN_WINDOW)).rejects.toMatchObject({ running: 1, limit: 1 });
      await expect(assertAgentRunSlotFree(db, queued[0]!, OUT_OF_WINDOW)).resolves.toBeUndefined();
    });

    it("keeps the base cap for agents without a schedule and 1 for single-run runner providers", async () => {
      const plain = await seed({ maxConcurrentRuns: 2 }, { running: 1, queued: 1 });
      await expect(assertAgentRunSlotFree(db, plain.queued[0]!, IN_WINDOW)).resolves.toBeUndefined();
      await db.insert(heartbeatRuns).values({ companyId: plain.companyId, agentId: plain.agent.id, status: "running", startedAt: new Date() });
      await expect(assertAgentRunSlotFree(db, plain.queued[0]!, IN_WINDOW)).rejects.toMatchObject({ running: 2, limit: 2 });

      const runner = await seed({ maxConcurrentRuns: 5, concurrencySchedule: scheduleWindow(3) },
        { running: 1, queued: 1, adapterType: "paperclip_runner", adapterConfig: { provider: "openai_dot" } });
      await expect(assertAgentRunSlotFree(db, runner.queued[0]!, IN_WINDOW)).rejects.toMatchObject({ running: 1, limit: 1 });
      await expect(assertAgentRunSlotFree(db, runner.queued[0]!, OUT_OF_WINDOW)).rejects.toMatchObject({ running: 1, limit: 1 });
    });

    it("starts queued runs up to a raised window cap without a refused claim", async () => {
      // startNextQueuedRunForAgent reads the wall clock, so the window spans the current UTC time.
      const nowMinute = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
      const heartbeat = { maxConcurrentRuns: 1,
        concurrencySchedule: scheduleWindow(3, clock(nowMinute - 120), clock(nowMinute + 120)) };
      const { agent, queued } = await seed(heartbeat, { running: 1, queued: 3 });
      const deps = callbacks(db);
      deps.getAgent.mockResolvedValue(agent);
      const queue = createHeartbeatQueue(db, deps);

      // Before APP-7816 admission refused every claim at the base cap of 1 and rolled it back.
      const claimed = await queue.startNextQueuedRunForAgent(agent.id);
      expect(claimed.map(run => run.id)).toEqual([queued[0]!.id, queued[1]!.id]);
      expect(deps.executeRun.mock.calls.map(([runId]) => runId)).toEqual([queued[0]!.id, queued[1]!.id]);
      const statuses = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status }).from(heartbeatRuns)
        .where(inArray(heartbeatRuns.id, queued.map(run => run.id)));
      expect(Object.fromEntries(statuses.map(row => [row.id, row.status]))).toEqual({
        [queued[0]!.id]: "running", [queued[1]!.id]: "running", [queued[2]!.id]: "queued" });

      // At the window cap the next pass sees no free slot and attempts no claim.
      const budgetChecks = deps.budgets.getInvocationBlock.mock.calls.length;
      expect(await queue.startNextQueuedRunForAgent(agent.id)).toEqual([]);
      expect(deps.budgets.getInvocationBlock.mock.calls.length).toBe(budgetChecks);
      await expect(assertAgentRunSlotFree(db, queued[2]!)).rejects.toMatchObject({ running: 3, limit: 3 });
    });
  });

  describe("dispatch liveness", () => {
    it("reports queued runs below a raised window cap as undispatched", async () => {
      const { companyId, queued } = await seed(RAISED, { running: 1, queued: 2 });
      expect(await undispatched(companyId, IN_WINDOW)).toEqual(queued.map(run => run.id));
      expect(await undispatched(companyId, OUT_OF_WINDOW)).toEqual([]);
    });

    it("does not report queued runs once live runs reach a lowered window cap", async () => {
      const { companyId, queued } = await seed(LOWERED, { running: 1, queued: 2 });
      expect(await undispatched(companyId, IN_WINDOW)).toEqual([]);
      expect(await undispatched(companyId, OUT_OF_WINDOW)).toEqual(queued.map(run => run.id));
    });

    it("agrees with admission for every agent it reports", async () => {
      const raised = await seed(RAISED, { running: 1, queued: 1 });
      const lowered = await seed(LOWERED, { running: 1, queued: 1, companyId: raised.companyId });
      const reported = new Set(await undispatched(raised.companyId, IN_WINDOW));
      for (const run of [...raised.queued, ...lowered.queued]) {
        const admitted = await assertAgentRunSlotFree(db, run, IN_WINDOW).then(() => true, () => false);
        expect(reported.has(run.id)).toBe(admitted);
      }
      expect([...reported]).toEqual(raised.queued.map(run => run.id));
    });

    it("pages through runs without stopping early or skipping rows when other agents are at their cap", async () => {
      // The lowered agent's runs are older, so they fall in the same SQL order ahead of the raised agent's.
      const lowered = await seed(LOWERED, { running: 1, queued: 3 });
      const raised = await seed(RAISED, { running: 1, queued: 2, companyId: lowered.companyId });
      const expected = raised.queued.map(run => run.id);
      expect(await undispatched(lowered.companyId, IN_WINDOW, 1)).toEqual(expected);
      const first = await readUndispatchedQueuedRuns(db, { companyId: lowered.companyId, now: IN_WINDOW, pageSize: 1, maxRuns: 1 });
      expect(first.runs.map(run => run.runId)).toEqual([expected[0]]);
      const rest = await readUndispatchedQueuedRuns(db, { companyId: lowered.companyId, now: IN_WINDOW, pageSize: 1, after: first.next });
      expect(rest).toEqual({ runs: [expect.objectContaining({ runId: expected[1] })], next: null });
    });

    it("keeps the base cap for agents without a schedule and 1 for single-run runner providers", async () => {
      const plain = await seed({ maxConcurrentRuns: 2 }, { running: 1, queued: 1 });
      expect(await undispatched(plain.companyId, IN_WINDOW)).toEqual([plain.queued[0]!.id]);
      await db.insert(heartbeatRuns).values({ companyId: plain.companyId, agentId: plain.agent.id, status: "running", startedAt: new Date() });
      expect(await undispatched(plain.companyId, IN_WINDOW)).toEqual([]);

      const runner = await seed({ maxConcurrentRuns: 5, concurrencySchedule: scheduleWindow(3) },
        { running: 1, queued: 1, adapterType: "paperclip_runner", adapterConfig: { provider: "openai_dot" } });
      expect(await undispatched(runner.companyId, IN_WINDOW)).toEqual([]);
      expect(await undispatched(runner.companyId, OUT_OF_WINDOW)).toEqual([]);
    });
  });
});
