import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companies,
  companySkills,
  costEvents,
  createDb,
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { HttpError } from "../errors.ts";
import { createAgentLifecycle, startAgentLifecycle } from "../services/agent-lifecycle.ts";
import { heartbeatService } from "../services/heartbeat.ts";
import { issueService } from "../services/issues.ts";
import {
  issueMonitorAgentHoldCause,
  issueMonitorDispatchSkippedComment,
} from "../services/heartbeat/issue-monitor-agent-hold.ts";
import {
  applyIssueExecutionPolicyTransition,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
} from "../services/issue-execution-policy.ts";

// The process fixture does not consume skills; skip the cold catalog expansion.
vi.mock("../services/company-skills.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/company-skills.js")>();
  return { ...actual, companySkillService: (...args: Parameters<typeof actual.companySkillService>) => {
    const service = actual.companySkillService(...args);
    return { ...service, withRuntimeSkillEntries: async <T>(_companyId: string,
      options: Parameters<typeof service.withRuntimeSkillEntries>[1],
      consume: (entries: Awaited<ReturnType<typeof service.listRuntimeSkillEntries>>) => T | Promise<T>) => {
      await options.selectVersions?.([]);
      return consume([]);
    } };
  } };
});

describe("issueMonitorAgentHoldCause", () => {
  it("holds for a paused, pending-approval or budget-blocked agent", () => {
    expect(issueMonitorAgentHoldCause(new HttpError(409, "Agent is not invokable", { reason: "paused" })))
      .toBe("agent_paused");
    expect(issueMonitorAgentHoldCause(new HttpError(409, "Agent is not invokable", { reason: "pending_approval" })))
      .toBe("agent_pending_approval");
    expect(issueMonitorAgentHoldCause(new HttpError(409, "Budget exceeded", { scopeType: "agent", scopeId: "a" })))
      .toBe("budget_blocked");
  });

  it("does not hold for other refusals", () => {
    expect(issueMonitorAgentHoldCause(new HttpError(409, "Agent is not invokable", { reason: "terminated" }))).toBeNull();
    expect(issueMonitorAgentHoldCause(new HttpError(409, "Agent is not invokable"))).toBeNull();
    expect(issueMonitorAgentHoldCause(new HttpError(422, "Invalid", { reason: "paused" }))).toBeNull();
    expect(issueMonitorAgentHoldCause(new Error("boom"))).toBeNull();
  });

  it("formats the dispatch-skipped comment", () => {
    const body = issueMonitorDispatchSkippedComment({ issueLabel: "APP-1", reason: "Agent is terminated", attemptCount: 2 });
    expect(body).toContain("APP-1 because it could not be dispatched: Agent is terminated");
    expect(body).toContain("- Attempt count: 2");
  });
});

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_ISSUE_MONITOR_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue monitor agent hold tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("issue monitor while the agent cannot run", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!external) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-monitor-hold-");
    db = createDb(external ?? tempDb!.connectionString);
  }, 20_000);

  afterEach(async () => {
    const heartbeat = heartbeatService(db);
    await heartbeat.drainActiveRunExecutions();
    const pending = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(sql`${heartbeatRuns.status} in ('queued', 'running', 'scheduled_retry')`);
    for (const run of pending) await heartbeat.cancelRun(run.id, "Monitor fixture teardown", { suppressImmediateRecovery: true });
    await heartbeat.drainActiveRunExecutions();
    for (const table of [heartbeatRunEvents, issueRecoveryActions, issueComments, activityLog, environmentLeases,
      workspaceRuntimeServices, issues, costEvents, heartbeatRuns, agentWakeupRequests, agentRuntimeState, agents,
      companySkills, companies]) {
      await db.delete(table);
    }
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedFixture(agentStatus: "paused" | "terminated", options: { holds?: string[] } = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const nextCheckAt = new Date("2026-04-11T12:30:00.000Z");
    const issuePrefix = `H${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const monitor = { nextCheckAt: nextCheckAt.toISOString(), notes: "Check deploy", scheduledBy: "assignee" };

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Monitor Bot",
      role: "engineer",
      status: agentStatus,
      ...(options.holds ? {
        lifecycleState: "paused", lifecycleHolds: options.holds, pauseReason: options.holds[0] ?? null, pausedAt: new Date(),
      } : {}),
      adapterType: "process",
      adapterConfig: { command: process.execPath, args: ["-e", ""], cwd: process.cwd() },
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Watch external deploy",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
      executionPolicy: { mode: "normal", commentRequired: true, stages: [], monitor },
      executionState: {
        status: "idle",
        currentStageId: null,
        currentStageIndex: null,
        currentStageType: null,
        currentParticipant: null,
        returnAssignee: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        monitor: {
          status: "scheduled",
          nextCheckAt: nextCheckAt.toISOString(),
          lastTriggeredAt: null,
          attemptCount: 0,
          notes: "Check deploy",
          scheduledBy: "assignee",
          serviceName: null,
          externalRef: null,
          timeoutAt: null,
          maxAttempts: null,
          recoveryPolicy: null,
          clearedAt: null,
          clearReason: null,
        },
      },
      monitorNextCheckAt: nextCheckAt,
      monitorAttemptCount: 0,
      monitorNotes: "Check deploy",
      monitorScheduledBy: "assignee",
    });
    return { companyId, agentId, issueId, nextCheckAt };
  }

  async function recordFinishedRun(f: { companyId: string; agentId: string; issueId: string }, status: "succeeded" | "cancelled") {
    await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.agentId, invocationSource: "assignment", scopeKind: "issue",
      issueId: f.issueId, nativeIssueId: f.issueId, runtimeMode: "native", status,
      contextSnapshot: { issueId: f.issueId }, startedAt: new Date(Date.now() - 60_000), finishedAt: new Date(),
      ...(status === "cancelled" ? { errorCode: "run_superseded", error: "Superseded" } : {}),
    });
  }

  async function expectStillWaiting(f: { agentId: string; issueId: string; nextCheckAt: Date }) {
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(issue).toMatchObject({ status: "in_progress", monitorNextCheckAt: f.nextCheckAt });
    expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({ status: "scheduled", clearReason: null });
    expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId))).toHaveLength(0);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId))).toHaveLength(0);
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(agent.status).toBe("paused");
    return issue;
  }

  const monitorDeferral = async (issueId: string) => {
    const [issue] = await db.select({ executionState: issues.executionState }).from(issues).where(eq(issues.id, issueId));
    return (issue.executionState as Record<string, unknown> | null)?.monitorDeferral as Record<string, unknown> | undefined;
  };

  const dueWakes = async (agentId: string) => (await db.select().from(agentWakeupRequests)
    .where(eq(agentWakeupRequests.agentId, agentId)))
    .filter((wake) => wake.reason === "issue_monitor_due" && wake.status !== "skipped");

  it("keeps a due monitor while its agent is paused and fires it once the agent can run", async () => {
    const { issueId, agentId, nextCheckAt } = await seedFixture("paused");
    const heartbeat = heartbeatService(db);

    const held = await heartbeat.tickIssueMonitors(new Date("2026-04-11T12:31:00.000Z"));
    expect(held).toMatchObject({ triggered: 0, skipped: 1 });
    const [waiting] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(waiting).toMatchObject({ monitorNextCheckAt: nextCheckAt, monitorWakeRequestedAt: null, monitorAttemptCount: 0 });
    expect(parseIssueExecutionState(waiting.executionState)?.monitor).toMatchObject({ status: "scheduled" });
    const deferred = await db.select().from(activityLog).where(eq(activityLog.entityId, issueId));
    expect(deferred.map((row) => row.action)).not.toContain("issue.monitor_skipped");
    expect(deferred.find((row) => row.action === "issue.monitor_deferred")?.details).toMatchObject({
      reason: "agent_not_invokable",
      blockerCause: "agent_paused",
    });

    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, agentId));
    const fired = await heartbeat.tickIssueMonitors(new Date("2026-04-11T12:32:00.000Z"));
    expect(fired.triggered).toBe(1);
    const [triggered] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(triggered.monitorNextCheckAt).toBeNull();
    expect(triggered.monitorAttemptCount).toBe(1);
    const dueWakes = (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId)))
      .filter((wake) => wake.reason === "issue_monitor_due" && wake.status !== "skipped");
    expect(dueWakes).toHaveLength(1);
  });

  it.each([
    { holds: ["manual"], run: "succeeded" as const },
    { holds: ["manual"], run: "cancelled" as const },
    { holds: ["budget"], run: null },
  ])("keeps a $holds-paused owner's monitored task waiting after a $run run", async ({ holds, run }) => {
    const f = await seedFixture("paused", { holds });
    if (run) await recordFinishedRun(f, run);
    const heartbeat = heartbeatService(db);

    for (let sweep = 0; sweep < 3; sweep += 1) {
      await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    }

    await expectStillWaiting(f);
    expect(await dueWakes(f.agentId)).toHaveLength(0);
  });

  it("keeps a manually paused owner's monitor across pause/resume and wakes it on resume without backoff", async () => {
    const f = await seedFixture("paused", { holds: ["manual"] });
    await recordFinishedRun(f, "succeeded");
    const heartbeat = heartbeatService(db);
    const lifecycle = startAgentLifecycle(db, {
      requiredPluginIds: async () => [], runHost: async () => "complete", runPlugin: async () => "complete",
    }, () => true);
    try {
      for (const cycle of [0, 1]) {
        if (cycle === 1) {
          await createAgentLifecycle(db).pauseAgent(f.agentId);
          await lifecycle.sweep();
        }
        await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
        await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
        await expectStillWaiting(f);

        // The overdue monitor is deferred while the owner is paused.
        expect(await heartbeat.tickIssueMonitors(new Date("2026-04-11T12:31:00.000Z"))).toMatchObject({ triggered: 0 });
        expect(await monitorDeferral(f.issueId)).toMatchObject({
          reason: "agent_not_invokable", retryAt: "2026-04-11T12:31:30.000Z",
        });
        await expectStillWaiting(f);

        await createAgentLifecycle(db).resumeAgent(f.agentId);
        await lifecycle.sweep();
        const [resumed] = await db.select().from(agents).where(eq(agents.id, f.agentId));
        expect(resumed.status).not.toBe("paused");
        // Resume drops the paused-owner backoff without touching the schedule.
        expect(await monitorDeferral(f.issueId)).toBeUndefined();
        const [restored] = await db.select().from(issues).where(eq(issues.id, f.issueId));
        expect(restored).toMatchObject({ status: "in_progress", monitorNextCheckAt: f.nextCheckAt });
        if (cycle === 1) {
          // Before the old retryAt: the monitor fires now, once.
          expect(await heartbeat.tickIssueMonitors(new Date("2026-04-11T12:31:05.000Z"))).toMatchObject({ triggered: 1 });
          expect(await dueWakes(f.agentId)).toHaveLength(1);
          const [fired] = await db.select().from(issues).where(eq(issues.id, f.issueId));
          expect(fired.status).toBe("in_progress");
        }
      }
      expect(await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId))).toHaveLength(0);
    } finally {
      await lifecycle.stop();
    }
  });

  it("wakes a replacement assignee chosen while the owner is paused, without the owner's backoff", async () => {
    const f = await seedFixture("paused", { holds: ["manual"] });
    const heartbeat = heartbeatService(db);
    expect(await heartbeat.tickIssueMonitors(new Date("2026-04-11T12:31:00.000Z"))).toMatchObject({ triggered: 0 });
    expect(await monitorDeferral(f.issueId)).toMatchObject({ reason: "agent_not_invokable" });

    const replacementId = randomUUID();
    await db.insert(agents).values({
      id: replacementId, companyId: f.companyId, name: "Replacement Bot", role: "engineer", status: "idle",
      adapterType: "process", adapterConfig: { command: process.execPath, args: ["-e", ""], cwd: process.cwd() },
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } }, permissions: {},
    });
    const [existing] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    const policy = normalizeIssueExecutionPolicy(existing.executionPolicy ?? null);
    // The same transition the issue route applies to an assignee-only change.
    const { patch } = applyIssueExecutionPolicyTransition({
      issue: existing, policy, previousPolicy: policy,
      requestedAssigneePatch: { assigneeAgentId: replacementId }, actor: { agentId: null, userId: "board-user" },
    });
    await issueService(db).update(f.issueId, { assigneeAgentId: replacementId, ...patch });

    const [reassigned] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(reassigned).toMatchObject({ status: "in_progress", assigneeAgentId: replacementId, monitorNextCheckAt: f.nextCheckAt });
    expect(parseIssueExecutionState(reassigned.executionState)?.monitor).toMatchObject({ status: "scheduled" });
    expect(await monitorDeferral(f.issueId)).toBeUndefined();

    expect(await heartbeat.tickIssueMonitors(new Date("2026-04-11T12:31:05.000Z"))).toMatchObject({ triggered: 1 });
    expect(await dueWakes(replacementId)).toHaveLength(1);
    expect(await dueWakes(f.agentId)).toHaveLength(0);
  });

  it("still stops a monitored task whose owner was terminated", async () => {
    const f = await seedFixture("terminated");
    await heartbeatService(db).reconcileStrandedAssignedIssues({ companyId: f.companyId });
    await heartbeatService(db).reconcileStrandedAssignedIssues({ companyId: f.companyId });
    const [saved] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(saved.status).toBe("blocked");
    const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(actions.map((action) => ({ kind: action.kind, ownerType: action.ownerType })))
      .toEqual([{ kind: "stranded_assigned_issue", ownerType: "board" }]);
  });

  it("clears a monitor whose agent can no longer run and leaves a visible comment", async () => {
    const { issueId } = await seedFixture("terminated");
    const heartbeat = heartbeatService(db);

    const result = await heartbeat.tickIssueMonitors(new Date("2026-04-11T12:31:00.000Z"));

    expect(result.skipped).toBe(1);
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue.monitorNextCheckAt).toBeNull();
    expect(parseIssueExecutionState(issue.executionState)?.monitor).toMatchObject({
      status: "cleared",
      clearReason: "dispatch_skipped",
    });
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("could not be dispatched");
  });
});
