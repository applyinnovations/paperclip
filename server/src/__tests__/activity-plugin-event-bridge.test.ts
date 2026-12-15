import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueRelations,
  issues,
} from "@paperclipai/db";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { ISSUE_BLOCKERS_RESOLVED_WAKE_REASON } from "../services/issue-dependency-wakeups.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  persistActivity,
  publishActivity,
  setPluginEventBus,
} from "../services/activity-log.ts";
import type { PluginEventBus } from "../services/plugin-event-bus.ts";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { PaperclipRunnerToolAuthority } from "../services/native-runtime/paperclip-runner-tool-authority.js";

const wakeupCalls = vi.hoisted(
  () => [] as Array<{ agentId: string; wakeup: Record<string, unknown> }>,
);
vi.mock("../services/heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat.js")>();
  return {
    ...actual,
    heartbeatService: (...args: Parameters<typeof actual.heartbeatService>) => {
      const service = actual.heartbeatService(...args);
      return {
        ...service,
        wakeup: async (
          agentId: string,
          wakeup: Record<string, unknown>,
        ) => {
          wakeupCalls.push({ agentId, wakeup });
          return null;
        },
      };
    },
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres activity plugin-event bridge tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("activity log plugin event bridge", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;
  let issuePrefix!: string;
  let issueSeq = 0;
  const emitted: PluginEvent[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-activity-bridge-");
    db = createDb(tempDb.connectionString);
    setPluginEventBus({
      emit: async (event: PluginEvent) => {
        emitted.push(event);
        return { errors: [] };
      },
      forPlugin: () => {
        throw new Error("not used in this test");
      },
      clearPlugin: () => {},
      subscriptionCount: () => 0,
    } satisfies PluginEventBus);
  }, 20_000);

  beforeEach(async () => {
    emitted.length = 0;
    wakeupCalls.length = 0;
    issueSeq = 0;
    companyId = randomUUID();
    issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
  });

  afterEach(async () => {
    await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
  });

  afterAll(async () => {
    setPluginEventBus(null as unknown as PluginEventBus);
    await tempDb?.cleanup();
  });

  async function flushPluginEvents() {
    await new Promise((resolve) => setImmediate(resolve));
  }

  function createRouteApp(actor: {
    type: "board" | "agent";
    userId?: string;
    agentId?: string;
    runId?: string;
  }) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (actor.type === "board") {
        (req as any).actor = {
          type: "board",
          userId: actor.userId ?? "board-user-1",
          source: "session",
          companyIds: [companyId],
          memberships: [{ companyId, status: "active", membershipRole: "operator" }],
          isInstanceAdmin: true,
        };
      } else {
        (req as any).actor = {
          type: "agent",
          agentId: actor.agentId,
          runId: actor.runId,
          companyId,
          source: "agent_key",
          keyId: randomUUID(),
        };
      }
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, {}));
    app.use(errorHandler);
    return app;
  }

  async function createAgent(name: string) {
    const id = randomUUID();
    await db.insert(agents).values({
      id,
      companyId,
      name,
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: { command: "true" },
      runtimeConfig: {},
      permissions: {},
    });
    return id;
  }

  async function createIssueRow(values: Partial<typeof issues.$inferInsert> = {}) {
    issueSeq += 1;
    const id = values.id ?? randomUUID();
    const [row] = await db.insert(issues).values({
      id,
      companyId,
      identifier: `${issuePrefix}-${issueSeq}`,
      title: `Issue ${issueSeq}`,
      status: "todo",
      priority: "high",
      ...values,
    }).returning();
    return row!;
  }

  async function logAndPublish(action: string, entityId: string) {
    const { publication } = await persistActivity(db, {
      companyId,
      actorType: "agent",
      actorId: randomUUID(),
      action,
      entityType: "issue",
      entityId,
    });
    publishActivity(publication);
    // publishPluginDomainEvent emits asynchronously; flush the microtask queue.
    await flushPluginEvents();
    return publication.pluginEvent;
  }

  it("bridges issue.child_created to issue.created for plugin subscribers", async () => {
    const childIssueId = randomUUID();

    const pluginEvent = await logAndPublish("issue.child_created", childIssueId);

    expect(pluginEvent).not.toBeNull();
    expect(pluginEvent?.eventType).toBe("issue.created");
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.eventType).toBe("issue.created");
    expect(emitted[0]?.entityType).toBe("issue");
    expect(emitted[0]?.entityId).toBe(childIssueId);
    expect(emitted[0]?.companyId).toBe(companyId);
  });

  it("keeps passing a native issue.created action through unchanged", async () => {
    const issueId = randomUUID();

    const pluginEvent = await logAndPublish("issue.created", issueId);

    expect(pluginEvent?.eventType).toBe("issue.created");
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.entityId).toBe(issueId);
  });

  it("does not emit a plugin event for unmapped activity actions", async () => {
    const pluginEvent = await logAndPublish("issue.child_reordered", randomUUID());

    expect(pluginEvent).toBeNull();
    expect(emitted).toHaveLength(0);
  });

  it("emits issue.updated with status and _previous.status and wakes the dependent once when an agent completes a blocker", async () => {
    const blockerAgentId = await createAgent("Blocker Agent");
    const dependentAgentId = await createAgent("Dependent Agent");
    const blocker = await createIssueRow({
      title: "Technical prerequisite",
      status: "in_progress",
      assigneeAgentId: blockerAgentId,
    });
    const dependent = await createIssueRow({
      title: "Blocked dependent",
      status: "blocked",
      assigneeAgentId: dependentAgentId,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: blocker.id,
      relatedIssueId: dependent.id,
      type: "blocks",
    });

    const blockerRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: blockerRunId,
      companyId,
      agentId: blockerAgentId,
      issueId: blocker.id,
      status: "running",
      contextSnapshot: { issueId: blocker.id },
    });
    const app = createRouteApp({ type: "agent", agentId: blockerAgentId, runId: blockerRunId });
    const res = await request(app)
      .patch(`/api/issues/${blocker.id}`)
      .send({ status: "done" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    await vi.waitFor(() => {
      const unblockWakes = wakeupCalls.filter(
        (call) => call.wakeup.reason === ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
      );
      expect(unblockWakes).toHaveLength(1);
      expect(unblockWakes[0]).toMatchObject({
        agentId: dependentAgentId,
        wakeup: expect.objectContaining({
          reason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
          payload: expect.objectContaining({
            issueId: dependent.id,
            resolvedBlockerIssueId: blocker.id,
          }),
        }),
      });
    });

    await flushPluginEvents();
    expect(emitted).toContainEqual(
      expect.objectContaining({
        eventType: "issue.updated",
        entityId: blocker.id,
        companyId,
        payload: expect.objectContaining({
          status: "done",
          _previous: expect.objectContaining({ status: "in_progress" }),
        }),
      }),
    );
  });

  it("emits issue.updated and wakes the dependent once when a Board user completes a human prerequisite via PATCH or auto-approval comment", async () => {
    const dependentAgentId = await createAgent("Dependent Agent");
    const boardUserId = "board-user-42";

    // Case 1: Board completes prerequisite via PATCH
    const humanBlocker = await createIssueRow({
      title: "Human prerequisite (PATCH)",
      status: "todo",
      assigneeUserId: boardUserId,
    });
    const dependent1 = await createIssueRow({
      title: "Waiting on human PATCH",
      status: "blocked",
      assigneeAgentId: dependentAgentId,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: humanBlocker.id,
      relatedIssueId: dependent1.id,
      type: "blocks",
    });

    const boardApp = createRouteApp({ type: "board", userId: boardUserId });
    const patchRes = await request(boardApp)
      .patch(`/api/issues/${humanBlocker.id}`)
      .send({ status: "done" });
    expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(200);

    await vi.waitFor(() => {
      const unblockWakes = wakeupCalls.filter(
        (call) =>
          call.wakeup.reason === ISSUE_BLOCKERS_RESOLVED_WAKE_REASON &&
          (call.wakeup.payload as Record<string, unknown>)?.issueId === dependent1.id,
      );
      expect(unblockWakes).toHaveLength(1);
      expect(unblockWakes[0]?.agentId).toBe(dependentAgentId);
    });
    await flushPluginEvents();
    expect(emitted).toContainEqual(
      expect.objectContaining({
        eventType: "issue.updated",
        entityId: humanBlocker.id,
        companyId,
        payload: expect.objectContaining({
          status: "done",
          _previous: expect.objectContaining({ status: "todo" }),
        }),
      }),
    );

    // Case 2: Board completes in_review prerequisite via auto-approval comment
    emitted.length = 0;
    const stageId = randomUUID();
    const reviewBlocker = await createIssueRow({
      title: "Board-approved prerequisite (comment)",
      status: "in_review",
      assigneeUserId: boardUserId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [
          {
            id: stageId,
            type: "approval",
            approvalsNeeded: 1,
            participants: [{ id: randomUUID(), type: "user", userId: boardUserId }],
          },
        ],
      },
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "approval",
        currentParticipant: { type: "user", userId: boardUserId },
        returnAssignee: { type: "agent", agentId: dependentAgentId },
        completionRequested: true,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    });
    const dependent2 = await createIssueRow({
      title: "Waiting on auto-approval comment",
      status: "blocked",
      assigneeAgentId: dependentAgentId,
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: reviewBlocker.id,
      relatedIssueId: dependent2.id,
      type: "blocks",
    });

    const commentRes = await request(boardApp)
      .post(`/api/issues/${reviewBlocker.id}/comments`)
      .send({ body: "## Review: APPROVED\n\nLooks good to ship." });
    expect(commentRes.status, JSON.stringify(commentRes.body)).toBe(201);

    await vi.waitFor(() => {
      const unblockWakes = wakeupCalls.filter(
        (call) =>
          call.wakeup.reason === ISSUE_BLOCKERS_RESOLVED_WAKE_REASON &&
          (call.wakeup.payload as Record<string, unknown>)?.issueId === dependent2.id,
      );
      expect(unblockWakes).toHaveLength(1);
      expect(unblockWakes[0]?.agentId).toBe(dependentAgentId);
    });
    await flushPluginEvents();
    expect(emitted).toContainEqual(
      expect.objectContaining({
        eventType: "issue.updated",
        entityId: reviewBlocker.id,
        companyId,
        payload: expect.objectContaining({
          status: "done",
          _previous: expect.objectContaining({ status: "in_review" }),
        }),
      }),
    );

    // Case 3: Board reopens a done issue via POST /comments (reopen: true)
    emitted.length = 0;
    const reopenRes = await request(boardApp)
      .post(`/api/issues/${humanBlocker.id}/comments`)
      .send({ body: "Please revisit this item.", reopen: true });
    expect(reopenRes.status, JSON.stringify(reopenRes.body)).toBe(201);
    await flushPluginEvents();
    expect(emitted).toContainEqual(
      expect.objectContaining({
        eventType: "issue.updated",
        entityId: humanBlocker.id,
        companyId,
        payload: expect.objectContaining({
          status: "todo",
          _previous: expect.objectContaining({ status: "done" }),
        }),
      }),
    );
  });

  it("emits issue.updated without waking the dependent while another blocker remains open or cancelled", async () => {
    const dependentAgentId = await createAgent("Dependent Agent");
    const blockerA = await createIssueRow({ title: "Blocker A", status: "in_progress" });
    const blockerB = await createIssueRow({ title: "Blocker B (open)", status: "todo" });
    const blockerC = await createIssueRow({ title: "Blocker C (cancelled)", status: "cancelled" });
    const dependentOpen = await createIssueRow({
      title: "Blocked by A and B",
      status: "blocked",
      assigneeAgentId: dependentAgentId,
    });
    const dependentCancelled = await createIssueRow({
      title: "Blocked by A and C",
      status: "blocked",
      assigneeAgentId: dependentAgentId,
    });
    await db.insert(issueRelations).values([
      { companyId, issueId: blockerA.id, relatedIssueId: dependentOpen.id, type: "blocks" },
      { companyId, issueId: blockerB.id, relatedIssueId: dependentOpen.id, type: "blocks" },
      { companyId, issueId: blockerA.id, relatedIssueId: dependentCancelled.id, type: "blocks" },
      { companyId, issueId: blockerC.id, relatedIssueId: dependentCancelled.id, type: "blocks" },
    ]);

    const boardApp = createRouteApp({ type: "board" });
    const resA = await request(boardApp)
      .patch(`/api/issues/${blockerA.id}`)
      .send({ status: "done" });
    expect(resA.status, JSON.stringify(resA.body)).toBe(200);

    await flushPluginEvents();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(emitted).toContainEqual(
      expect.objectContaining({
        eventType: "issue.updated",
        entityId: blockerA.id,
        companyId,
        payload: expect.objectContaining({
          status: "done",
          _previous: expect.objectContaining({ status: "in_progress" }),
        }),
      }),
    );
    const wakesAfterA = wakeupCalls.filter(
      (call) => call.wakeup.reason === ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
    );
    expect(wakesAfterA).toHaveLength(0);

    // Completing blocker B unblocks dependentOpen (once), while dependentCancelled still stays un-woken.
    const resB = await request(boardApp)
      .patch(`/api/issues/${blockerB.id}`)
      .send({ status: "done" });
    expect(resB.status, JSON.stringify(resB.body)).toBe(200);

    await vi.waitFor(() => {
      const wakes = wakeupCalls.filter(
        (call) => call.wakeup.reason === ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
      );
      expect(wakes).toHaveLength(1);
      expect((wakes[0]?.wakeup.payload as Record<string, unknown>)?.issueId).toBe(dependentOpen.id);
    });
  });

  it("emits issue.relations.updated when editing blockedByIssueIds via PATCH or native set_dependencies, and emits issue.updated across all status transitions", async () => {
    const agentId = await createAgent("Runner Agent");
    const prereq1 = await createIssueRow({ title: "Prereq 1", status: "todo", assigneeAgentId: agentId });
    const prereq2 = await createIssueRow({ title: "Prereq 2", status: "todo", assigneeAgentId: agentId });
    const target = await createIssueRow({
      title: "Target",
      status: "todo",
      assigneeAgentId: agentId,
    });

    const boardApp = createRouteApp({ type: "board" });

    // Verify all status transitions via PATCH emit issue.updated with status + _previous.status
    const statusSteps: Array<{ from: string; to: string; extra?: Record<string, unknown> }> = [
      { from: "todo", to: "in_progress" },
      { from: "in_progress", to: "in_review" },
      { from: "in_review", to: "blocked", extra: { blockedByIssueIds: [prereq2.id] } },
      { from: "blocked", to: "todo", extra: { blockedByIssueIds: [] } },
      { from: "todo", to: "cancelled" },
      { from: "cancelled", to: "done" },
    ];
    for (const step of statusSteps) {
      emitted.length = 0;
      const res = await request(boardApp)
        .patch(`/api/issues/${prereq1.id}`)
        .send({ status: step.to, ...step.extra });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      await flushPluginEvents();
      expect(emitted).toContainEqual(
        expect.objectContaining({
          eventType: "issue.updated",
          entityId: prereq1.id,
          companyId,
          payload: expect.objectContaining({
            status: step.to,
            _previous: expect.objectContaining({ status: step.from }),
          }),
        }),
      );
    }

    // Verify PATCH blockedByIssueIds emits issue.relations.updated
    emitted.length = 0;
    const patchRelRes = await request(boardApp)
      .patch(`/api/issues/${target.id}`)
      .send({ blockedByIssueIds: [prereq1.id] });
    expect(patchRelRes.status, JSON.stringify(patchRelRes.body)).toBe(200);
    await flushPluginEvents();
    expect(emitted).toContainEqual(
      expect.objectContaining({
        eventType: "issue.relations.updated",
        entityId: target.id,
        companyId,
      }),
    );

    // Verify native set_dependencies emits issue.relations.updated
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      issueId: target.id,
      status: "running",
      runtimeMode: "native",
      nativeIssueId: target.id,
      contextSnapshot: { issueId: target.id },
    });
    await db.update(issues)
      .set({ status: "in_progress", executionRunId: runId })
      .where(sql`${issues.id} = ${target.id}`);
    const authority = new PaperclipRunnerToolAuthority(db, {
      companyId,
      agentId,
      issueId: target.id,
      runId,
    });
    emitted.length = 0;
    await authority.execute({
      tool: "set_dependencies",
      callId: randomUUID(),
      arguments: {
        idempotencyKey: `deps-${randomUUID()}`,
        blockedByTaskIds: [prereq1.id, prereq2.id],
      },
    });
    await flushPluginEvents();
    expect(emitted).toContainEqual(
      expect.objectContaining({
        eventType: "issue.relations.updated",
        entityId: target.id,
        companyId,
      }),
    );
  });
});
