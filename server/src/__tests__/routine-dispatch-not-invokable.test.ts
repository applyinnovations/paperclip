import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  projects,
  routineRuns,
  routineTriggers,
} from "@paperclipai/db";
import { ROUTINE_DISPATCH_FAILURE_ORIGIN_KIND } from "@paperclipai/shared";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { createLifecycleDriver } from "../services/agent-lifecycle-driver.js";
import { routineService } from "../services/routines.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping routine dispatch tests: ${recoveryPostgresSupport.reason}`);

/**
 * APP-2772: a scheduled routine run whose assignee cannot take the wake is not
 * lost. A paused assignee keeps the run's issue and gets one run for it when it
 * resumes. A run that cannot be dispatched at all is recorded as failed and
 * surfaced to the routine's responsible user in one issue per cause.
 */
describePostgres("scheduled routine runs whose assignee is not invokable", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let driver: ReturnType<typeof createLifecycleDriver>;
  const adapterType = "routine_dispatch_test";
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("routine-dispatch-not-invokable-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-routine-dispatch-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    driver = createLifecycleDriver(db, {} as never);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, String(input.context.issueId)));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 240_000);

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), projectId = randomUUID();
    const userId = `owner-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Routine fixture", issuePrefix: `R${companyId.slice(0, 6)}`,
      defaultResponsibleUserId: userId, requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Security Watch", adapterType, status: "idle", adapterConfig: {} });
    await db.insert(projects).values({ id: projectId, companyId, name: "Routines", status: "in_progress" });
    const svc = routineService(db, { heartbeat });
    const routine = await svc.create(companyId, {
      projectId, goalId: null, parentIssueId: null, title: "Daily security sweep", description: "Sweep.",
      assigneeAgentId: agentId, priority: "medium", status: "active",
      concurrencyPolicy: "coalesce_if_active", catchUpPolicy: "skip_missed", variables: [],
    }, { userId });
    const { trigger } = await svc.createTrigger(routine.id,
      { kind: "schedule", enabled: true, cronExpression: "0 14 * * *", timezone: "UTC" }, { userId });
    return { companyId, agentId, userId, svc, routineId: routine.id, triggerId: trigger.id };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  /** Make the schedule due now and let the scheduler fire it. */
  async function fire(f: Fixture) {
    const due = new Date(Date.now() - 1_000);
    await db.update(routineTriggers).set({ nextRunAt: due }).where(eq(routineTriggers.id, f.triggerId));
    await f.svc.tickScheduledTriggers(new Date());
  }
  const runsOf = (f: Fixture) => db.select().from(routineRuns).where(eq(routineRuns.routineId, f.routineId))
    .orderBy(routineRuns.createdAt);
  const agentRunsFor = (f: Fixture, issueId: string) => db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.agentId, f.agentId),
    sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`))
    .then(runs => runs.filter(run => run.startedAt || run.status === "queued"));
  const failureIssues = (f: Fixture) => db.select().from(issues).where(and(
    eq(issues.companyId, f.companyId), eq(issues.originKind, ROUTINE_DISPATCH_FAILURE_ORIGIN_KIND)));

  async function workersPass(f: Fixture) {
    for (let pass = 0; pass < 3; pass += 1) {
      await heartbeat.resumeQueuedRuns();
      await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
      await heartbeat.drainActiveRunExecutions();
    }
  }
  async function resume(f: Fixture) {
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agentId));
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    await driver.onReady!(agent as never);
    await workersPass(f);
  }

  it("keeps the run while the assignee is paused and runs it once after resume", async () => {
    const f = await seed();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));

    await fire(f);
    const [run] = await runsOf(f);
    expect(run).toMatchObject({ status: "issue_created" });
    expect(run!.linkedIssueId).toBeTruthy();
    const issueId = run!.linkedIssueId!;
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue).toMatchObject({ status: "todo", assigneeAgentId: f.agentId });
    expect(await failureIssues(f)).toEqual([]);

    // While paused, nothing runs and recovery does not escalate the kept issue.
    await workersPass(f);
    expect(await agentRunsFor(f, issueId)).toHaveLength(0);
    const [held] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(held!.status).toBe("todo");

    await resume(f);
    const runs = await agentRunsFor(f, issueId);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("succeeded");
    // Resuming again (or another reconciler pass) delivers nothing more.
    await resume(f);
    expect(await agentRunsFor(f, issueId)).toHaveLength(1);
    const intents = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.status, "deferred_issue_execution")));
    expect(intents).toEqual([]);
  }, 180_000);

  it("fails a run whose assignee is terminated and tells the owner in one issue", async () => {
    const f = await seed();
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, f.agentId));

    await fire(f);
    const first = await runsOf(f);
    expect(first).toEqual([expect.objectContaining({ status: "failed" })]);
    const [failure] = await failureIssues(f);
    expect(failure).toMatchObject({ status: "todo", assigneeUserId: f.userId, originId: f.routineId });
    expect(failure!.description).toContain(first[0]!.id);
    expect(failure!.description).toContain("Daily security sweep");

    // The scheduler moved on to the next tick rather than throwing.
    const [trigger] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, f.triggerId));
    expect(trigger!.nextRunAt!.getTime()).toBeGreaterThan(Date.now());

    await fire(f);
    const second = await runsOf(f);
    expect(second).toHaveLength(2);
    expect(second[1]).toMatchObject({ status: "failed" });
    expect(await failureIssues(f)).toHaveLength(1);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, failure!.id));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain(second[1]!.id);
  }, 180_000);
});
