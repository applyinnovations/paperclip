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
import { conflict } from "../errors.js";
import {
  ROUTINE_DISPATCH_HOLD_MAX_MS,
  ROUTINE_DISPATCH_HOLD_RETRY_MS,
  ROUTINE_DISPATCH_WAKEUP_CLAIM_STALE_MS,
  withPendingDispatchWakeup,
} from "../services/routine-dispatch-hold.js";
import { issueService } from "../services/issues.js";
import { heartbeatService } from "../services/heartbeat.js";
import { createLifecycleDriver } from "../services/agent-lifecycle-driver.js";
import { routineService } from "../services/routines.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping routine dispatch tests: ${recoveryPostgresSupport.reason}`);

/**
 * APP-2772: a scheduled routine run whose assignee cannot take the wake is not
 * lost. A paused assignee keeps the run's issue and gets one run for it when it
 * resumes. A pending approval or a budget block keeps the issue too, and the
 * routine scheduler retries the wake within the same firing until the hold
 * lifts or its window ends. A run that cannot be dispatched is recorded as
 * failed and surfaced to the routine's responsible user in one issue per cause.
 */
describePostgres("scheduled routine runs whose assignee is not invokable", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let driver: ReturnType<typeof createLifecycleDriver>;
  const adapterType = "routine_dispatch_test";
  const oldHome = process.env.PAPERCLIP_HOME;
  const oldApiUrl = process.env.PAPERCLIP_API_URL;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("routine-dispatch-not-invokable-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-routine-dispatch-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_API_URL = "http://localhost:3100";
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
    if (oldApiUrl === undefined) delete process.env.PAPERCLIP_API_URL; else process.env.PAPERCLIP_API_URL = oldApiUrl;
    if (home) await rm(home, { recursive: true, force: true });
  });

  /** A daily schedule about twelve hours away, so the next cron tick is never
   * due during a test and the hold window is the six-hour cap. */
  const farCron = () => `0 ${(new Date().getUTCHours() + 12) % 24} * * *`;

  /** A heartbeat whose wake is refused as pending approval while `refusing` is set. */
  function pendingApprovalHeartbeat() {
    const state = { refusing: true };
    const stub = {
      ...heartbeat,
      wakeup: ((...args: Parameters<typeof heartbeat.wakeup>) => state.refusing
        ? Promise.reject(conflict("Agent is not invokable in its current state", { status: "pending_approval", reason: "pending_approval" }))
        : heartbeat.wakeup(...args)) as typeof heartbeat.wakeup,
    };
    return { state, stub };
  }

  /**
   * A database whose first write resolving a hold as dispatched fails, as a
   * transient error would after the wake was already queued.
   */
  function failingFirstDispatchResolutionDb() {
    const state = { failures: 0 };
    const wrapped = new Proxy(db, {
      get(target, prop) {
        if (prop === "update") {
          return (table: unknown) => {
            const builder = target.update(table as typeof routineRuns);
            if (table !== routineRuns) return builder;
            return new Proxy(builder, {
              get(b, p) {
                if (p !== "set") { const v = Reflect.get(b, p, b); return typeof v === "function" ? v.bind(b) : v; }
                return (values: Record<string, unknown>) => {
                  const hold = (values.triggerPayload as Record<string, any> | undefined)?.dispatchHold;
                  if (state.failures === 0 && hold?.outcome === "dispatched") {
                    state.failures += 1;
                    return { where: () => Promise.reject(new Error("connection terminated unexpectedly")) };
                  }
                  return b.set(values as never);
                };
              },
            });
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as typeof db;
    return { state, db: wrapped };
  }

  async function seed(options: { heartbeat?: typeof heartbeat; db?: typeof db } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), projectId = randomUUID();
    const userId = `owner-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Routine fixture", issuePrefix: `R${companyId.slice(0, 6)}`,
      defaultResponsibleUserId: userId, requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Security Watch", adapterType, status: "idle", adapterConfig: {} });
    await db.insert(projects).values({ id: projectId, companyId, name: "Routines", status: "in_progress" });
    const svc = routineService(options.db ?? db, { heartbeat: options.heartbeat ?? heartbeat });
    const routine = await svc.create(companyId, {
      projectId, goalId: null, parentIssueId: null, title: "Daily security sweep", description: "Sweep.",
      assigneeAgentId: agentId, priority: "medium", status: "active",
      concurrencyPolicy: "coalesce_if_active", catchUpPolicy: "skip_missed", variables: [],
    }, { userId });
    const { trigger } = await svc.createTrigger(routine.id,
      { kind: "schedule", enabled: true, cronExpression: farCron(), timezone: "UTC" }, { requester: null, userId });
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

  const triggerOf = (f: Fixture) => db.select().from(routineTriggers).where(eq(routineTriggers.id, f.triggerId)).then(rows => rows[0]!);
  /** A scheduler tick after the hold's retry interval, with no trigger due. */
  const tickLater = (f: Fixture, ms = ROUTINE_DISPATCH_HOLD_RETRY_MS + 1_000) => f.svc.tickScheduledTriggers(new Date(Date.now() + ms));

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
  it("keeps the run while the company is budget-blocked and dispatches it once the block lifts, in the same firing", async () => {
    const f = await seed();
    await db.update(companies).set({ pauseReason: "budget", pausedAt: new Date() }).where(eq(companies.id, f.companyId));

    await fire(f);
    const [run] = await runsOf(f);
    expect(run).toMatchObject({ status: "issue_created" });
    expect(run!.triggerPayload).toMatchObject({ dispatchHold: expect.objectContaining({ cause: "budget_blocked" }) });
    const issueId = run!.linkedIssueId!;
    const { nextRunAt } = await triggerOf(f);
    expect(await f.svc.nextScheduledTriggerAt()).toBeLessThan(nextRunAt!.getTime());

    // While blocked: retries keep waiting, recovery does not escalate, nothing runs.
    await tickLater(f);
    await workersPass(f);
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]).toMatchObject({ status: "todo", assigneeAgentId: f.agentId });
    expect(await agentRunsFor(f, issueId)).toHaveLength(0);
    expect(await failureIssues(f)).toEqual([]);

    await db.update(companies).set({ pauseReason: null, pausedAt: null }).where(eq(companies.id, f.companyId));
    await tickLater(f, 2 * ROUTINE_DISPATCH_HOLD_RETRY_MS + 2_000);
    await workersPass(f);
    const runs = await agentRunsFor(f, issueId);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("succeeded");
    // The same firing was delivered: no extra routine run, the schedule did not move.
    expect(await runsOf(f)).toHaveLength(1);
    expect((await triggerOf(f)).nextRunAt).toEqual(nextRunAt);
    expect((await runsOf(f))[0]!.triggerPayload).toMatchObject({ dispatchHold: expect.objectContaining({ outcome: "dispatched" }) });

    // Later ticks deliver nothing more.
    await tickLater(f, 4 * ROUTINE_DISPATCH_HOLD_RETRY_MS);
    await workersPass(f);
    expect(await agentRunsFor(f, issueId)).toHaveLength(1);
  }, 180_000);

  it("keeps the run through a pending-approval refusal and dispatches it once approved", async () => {
    const { state, stub } = pendingApprovalHeartbeat();
    const f = await seed({ heartbeat: stub });

    await fire(f);
    const [run] = await runsOf(f);
    expect(run).toMatchObject({ status: "issue_created" });
    expect(run!.triggerPayload).toMatchObject({ dispatchHold: expect.objectContaining({ cause: "agent_pending_approval" }) });
    const issueId = run!.linkedIssueId!;
    const { nextRunAt } = await triggerOf(f);

    await tickLater(f);
    expect(await agentRunsFor(f, issueId)).toHaveLength(0);

    state.refusing = false;
    await tickLater(f, 2 * ROUTINE_DISPATCH_HOLD_RETRY_MS + 2_000);
    await workersPass(f);
    expect(await agentRunsFor(f, issueId)).toHaveLength(1);
    expect(await runsOf(f)).toHaveLength(1);
    expect((await triggerOf(f)).nextRunAt).toEqual(nextRunAt);
  }, 180_000);

  it("fails a held run when its window ends and tells the owner in one issue", async () => {
    const { stub } = pendingApprovalHeartbeat();
    const f = await seed({ heartbeat: stub });

    await fire(f);
    const [run] = await runsOf(f);
    const issueId = run!.linkedIssueId!;
    await f.svc.tickScheduledTriggers(new Date(run!.triggeredAt.getTime() + ROUTINE_DISPATCH_HOLD_MAX_MS + 1_000));

    const [expired] = await runsOf(f);
    expect(expired).toMatchObject({ status: "failed" });
    expect(expired!.failureReason).toContain("hold window ended");
    expect(await db.select().from(issues).where(eq(issues.id, issueId))).toEqual([]);
    const [failure] = await failureIssues(f);
    expect(failure).toMatchObject({ status: "todo", assigneeUserId: f.userId, originId: f.routineId });
    expect(failure!.description).toContain(run!.id);
  }, 180_000);

  it("keeps a dispatched held run's issue when recording the dispatch fails, and runs it once", async () => {
    const { state, stub } = pendingApprovalHeartbeat();
    const failing = failingFirstDispatchResolutionDb();
    const f = await seed({ heartbeat: stub, db: failing.db });

    await fire(f);
    const [run] = await runsOf(f);
    const issueId = run!.linkedIssueId!;
    const { nextRunAt } = await triggerOf(f);

    // The hold lifts; the wake is queued, then the write resolving the hold fails.
    state.refusing = false;
    const retryAt = Date.now() + 2 * ROUTINE_DISPATCH_HOLD_RETRY_MS + 2_000;
    await f.svc.tickScheduledTriggers(new Date(retryAt));
    expect(failing.state.failures).toBe(1);
    expect((await runsOf(f))[0]).toMatchObject({ status: "issue_created" });
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]).toMatchObject({ status: "todo", assigneeAgentId: f.agentId });
    expect(await failureIssues(f)).toEqual([]);

    // Once the claim goes stale the scheduler finds the queued wake and settles the hold, without a second wake.
    await f.svc.tickScheduledTriggers(new Date(retryAt + 10 * 60 * 1000));
    expect((await runsOf(f))[0]!.triggerPayload).toMatchObject({ dispatchHold: expect.objectContaining({ outcome: "superseded" }) });
    await workersPass(f);
    const runs = await agentRunsFor(f, issueId);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("succeeded");
    expect(await runsOf(f)).toHaveLength(1);
    expect((await triggerOf(f)).nextRunAt).toEqual(nextRunAt);

    // Even past the hold window nothing removes the issue or fails the run.
    await f.svc.tickScheduledTriggers(new Date(run!.triggeredAt.getTime() + ROUTINE_DISPATCH_HOLD_MAX_MS + 1_000));
    await workersPass(f);
    expect(await agentRunsFor(f, issueId)).toHaveLength(1);
    expect(await db.select().from(issues).where(eq(issues.id, issueId))).toHaveLength(1);
    expect(await failureIssues(f)).toEqual([]);
  }, 180_000);

  it("leaves no durable wakeup or heartbeat execution when dispatch rolls back in finalizeRun or updateRoutineTouchedState, and runs once on retry", async () => {
    const f = await seed();
    const { trigger } = await f.svc.createTrigger(
      f.routineId,
      { kind: "webhook", enabled: true, signingMode: "none", replayWindowSec: 300 },
      { requester: null, userId: f.userId },
    );
    await db.update(routineTriggers).set({ setupPending: false }).where(eq(routineTriggers.id, trigger.id));

    const fireWebhook = () => f.svc.firePublicTrigger(trigger.publicId!, { payload: { receiver: "paperclip-interim" } });
    const routineIssues = () => db.select({ id: issues.id }).from(issues)
      .where(and(eq(issues.companyId, f.companyId), eq(issues.originKind, "routine_execution"), eq(issues.originId, f.routineId)));
    const companyWakeups = () => db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.companyId, f.companyId));
    const companyExecutions = () => db.select().from(heartbeatRuns)
      .where(eq(heartbeatRuns.companyId, f.companyId));

    // 1. Abort inside finalizeRun (updating routine_runs to issue_created).
    await db.execute(sql.raw(`
      create or replace function app3841_fail_finalize_real() returns trigger language plpgsql as $$
      begin
        if new.status = 'issue_created' then raise exception 'APP-3841 injected finalizeRun failure'; end if;
        return new;
      end $$;
      create trigger app3841_fail_finalize_real before update on routine_runs
        for each row execute function app3841_fail_finalize_real();`));
    try {
      await expect(fireWebhook()).rejects.toThrow();
    } finally {
      await db.execute(sql.raw(`drop trigger if exists app3841_fail_finalize_real on routine_runs;
        drop function if exists app3841_fail_finalize_real();`));
    }
    await workersPass(f);
    expect(await routineIssues()).toEqual([]);
    expect(await runsOf(f)).toEqual([]);
    expect(await companyWakeups()).toEqual([]);
    expect(await companyExecutions()).toEqual([]);

    // 2. Abort inside updateRoutineTouchedState (updating routine_triggers after finalizeRun).
    await db.execute(sql.raw(`
      create or replace function app3841_fail_touch_real() returns trigger language plpgsql as $$
      begin
        if new.last_result like 'Created execution issue %' then raise exception 'APP-3841 injected touch failure'; end if;
        return new;
      end $$;
      create trigger app3841_fail_touch_real before update on routine_triggers
        for each row execute function app3841_fail_touch_real();`));
    try {
      await expect(fireWebhook()).rejects.toThrow();
    } finally {
      await db.execute(sql.raw(`drop trigger if exists app3841_fail_touch_real on routine_triggers;
        drop function if exists app3841_fail_touch_real();`));
    }
    await workersPass(f);
    expect(await routineIssues()).toEqual([]);
    expect(await runsOf(f)).toEqual([]);
    expect(await companyWakeups()).toEqual([]);
    expect(await companyExecutions()).toEqual([]);

    // 3. Retry succeeds cleanly with exactly one issue, one durable wakeup, and one execution.
    const retried = await fireWebhook();
    expect("id" in retried).toBe(true);
    if (!("id" in retried)) throw new Error("Expected dispatched routine run");
    expect(retried.status).toBe("issue_created");
    expect(retried.linkedIssueId).toBeTruthy();
    expect(retried.triggerPayload).toEqual({ receiver: "paperclip-interim" });

    expect(await routineIssues()).toEqual([{ id: retried.linkedIssueId }]);
    const wakeups = await companyWakeups();
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]!.payload).toMatchObject({ issueId: retried.linkedIssueId });

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    await workersPass(f);
    expect((await companyWakeups()).filter((w) => w.source === "assignment")).toHaveLength(1);
    const executions = await agentRunsFor(f, retried.linkedIssueId!);
    expect(executions).toHaveLength(1);
    expect(executions[0]!.status).toBe("succeeded");
  }, 180_000);

  it("recovers an unconsumed persisted wakeup intent after a post-commit crash and preserves held-assignee behavior", async () => {
    const f = await seed();
    await db.update(companies).set({ pauseReason: "budget", pausedAt: new Date() }).where(eq(companies.id, f.companyId));
    const triggeredAt = new Date();
    const issue = await issueService(db).create(f.companyId, {
      title: "Recovered routine run",
      description: "Sweep.",
      status: "todo",
      priority: "medium",
      assigneeAgentId: f.agentId,
      responsibleUserId: f.userId,
      trustExplicitResponsibleUserId: true,
      originKind: "routine_execution",
      originId: f.routineId,
    });
    const prepared = withPendingDispatchWakeup(
      { receiver: "paperclip-interim" },
      {
        issueId: issue.id,
        mutation: "create",
        responsibleUserId: f.userId,
        requestedByActorType: "system",
        requestedByActorId: null,
        source: "webhook",
        triggeredAt: triggeredAt.toISOString(),
        nextRunAt: null,
        claimedAt: triggeredAt.toISOString(),
      },
    );
    const [run] = await db.insert(routineRuns).values({
      companyId: f.companyId,
      routineId: f.routineId,
      source: "webhook",
      status: "issue_created",
      triggeredAt,
      linkedIssueId: issue.id,
      triggerPayload: prepared.triggerPayload,
      responsibleUserId: f.userId,
    }).returning();

    // Scheduler knows to wake when the abandoned claim expires, and recovery does not escalate the issue.
    const nextRetryAt = await f.svc.nextScheduledTriggerAt();
    expect(nextRetryAt).not.toBeNull();
    expect(nextRetryAt!).toBeLessThanOrEqual(triggeredAt.getTime() + ROUTINE_DISPATCH_WAKEUP_CLAIM_STALE_MS + 1_000);
    await workersPass(f);
    expect((await db.select().from(issues).where(eq(issues.id, issue.id)))[0]).toMatchObject({ status: "todo", assigneeAgentId: f.agentId });

    // Once stale while still budget-blocked, recovery converts the wakeup intent into a dispatchHold.
    const recoveryAt = triggeredAt.getTime() + ROUTINE_DISPATCH_WAKEUP_CLAIM_STALE_MS + 1_000;
    await f.svc.tickScheduledTriggers(new Date(recoveryAt));
    const [heldRun] = await db.select().from(routineRuns).where(eq(routineRuns.id, run!.id));
    expect(heldRun!.triggerPayload).toMatchObject({
      receiver: "paperclip-interim",
      dispatchHold: expect.objectContaining({ cause: "budget_blocked" }),
    });
    expect(heldRun!.triggerPayload).not.toHaveProperty("dispatchWakeup");
    expect(await agentRunsFor(f, issue.id)).toHaveLength(0);

    // Once the budget block lifts, the held run dispatches exactly once.
    await db.update(companies).set({ pauseReason: null, pausedAt: null }).where(eq(companies.id, f.companyId));
    await f.svc.tickScheduledTriggers(new Date(recoveryAt + ROUTINE_DISPATCH_HOLD_RETRY_MS + 1_000));
    await workersPass(f);
    const executions = await agentRunsFor(f, issue.id);
    expect(executions).toHaveLength(1);
    expect(executions[0]!.status).toBe("succeeded");
  }, 180_000);
});
