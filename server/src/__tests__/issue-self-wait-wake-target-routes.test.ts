import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
  routines,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres self-wait wake target route tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

describeEmbeddedPostgres("agent self-wait wake target guard", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-self-wait-wake-target-routes-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  // Every test seeds its own company; the temporary database is discarded.
  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function createApp(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    return app;
  }

  async function seed(status: "in_progress" | "blocked" = "in_progress") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `W${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: "board-user", name: "Board", email: "board@example.test", createdAt: new Date(), updatedAt: new Date(),
    }).onConflictDoNothing();
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "board-user", status: "active", membershipRole: "admin",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Builder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "manual",
      startedAt: new Date(),
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Ship the change",
      status,
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      executionAgentNameKey: "builder",
      executionLockedAt: new Date(),
      ...(status === "blocked"
        ? { unblockDescriptor: { owner: { agentId }, action: "Wait for org/app-repo#295 to merge" } }
        : {}),
    });
    return { companyId, agentId, runId, issueId };
  }

  function agentActor(companyId: string, agentId: string, runId: string): Express.Request["actor"] {
    return { type: "agent", agentId, companyId, runId, source: "agent_jwt" };
  }

  function boardActor(companyId: string): Express.Request["actor"] {
    return {
      type: "board",
      userId: "board-user",
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "admin", status: "active" }],
      isInstanceAdmin: false,
      source: "session",
    };
  }

  async function seedRoutine(companyId: string, status: string) {
    const routineId = randomUUID();
    await db.insert(routines).values({ id: routineId, companyId, title: `Sweep (${status})`, status });
    return routineId;
  }

  async function issueStatus(issueId: string) {
    return db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]?.status);
  }

  it.each(["task", "child"])("requires a dependency when an agent creates a human wait on a %s", async kind => {
    const { companyId, agentId, runId, issueId } = await seed();
    const res = await request(createApp(agentActor(companyId, agentId, runId)))
      .post(kind === "task" ? `/api/companies/${companyId}/issues` : `/api/issues/${issueId}/children`)
      .send({ title: "Wait for input", status: "blocked", unblockDescriptor: { owner: "board", action: "Decide" } });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error).toContain("blockedByIssueIds");
  });

  it.each(["board", { userId: "board-user" }])("rejects an unsupported human wait for %j", async (owner) => {
    const { companyId, agentId, runId, issueId } = await seed();
    const res = await request(createApp(agentActor(companyId, agentId, runId)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "blocked", unblockDescriptor: { owner, action: "Review the blocker" } });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error).toContain("request_human_input");
    expect(await issueStatus(issueId)).toBe("in_progress");
  });

  it.each(["sweep follow-ups", "check on next sweep", "waiting for CI evidence"])(
    "rejects an agent blocking itself on prose-only %j",
    async (action) => {
      const { companyId, agentId, runId, issueId } = await seed();
      const res = await request(createApp(agentActor(companyId, agentId, runId)))
        .patch(`/api/issues/${issueId}`)
        .send({ status: "blocked", unblockDescriptor: { owner: { agentId }, action } });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.error).toContain("blockedByIssueIds");
      expect(res.body.error).toContain("wakeTarget");
      expect(res.body.error).toContain("in_progress");
      expect(res.body.details).toMatchObject({ code: "prose_only_self_wait" });
      expect(await issueStatus(issueId)).toBe("in_progress");
    },
  );

  it.each([
    ["a structured provider-request issue", {
      action: "Wait for the provider rollout",
      wakeTarget: { kind: "github_issue", repository: "org/provider-repo", number: 1228, waitKind: "provider_request" },
    }],
    ["a structured tracked PR", {
      action: "Wait for the app PR to merge",
      wakeTarget: { kind: "github_pr", repository: "org/app-repo", number: 295 },
    }],
    ["a provider issue named in prose", { action: "Wait for provider rollout on org/provider-repo#1228" }],
    ["a provider issue URL in prose", { action: "Wait for https://github.com/org/provider-repo/issues/1228" }],
    ["a short repo reference beside a provider", { action: "Wait for provider rollout on provider-repo#1228" }],
  ])("accepts an agent blocking itself on %s", async (_label, descriptor) => {
    const { companyId, agentId, runId, issueId } = await seed();
    const res = await request(createApp(agentActor(companyId, agentId, runId)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "blocked", unblockDescriptor: { owner: { agentId }, ...descriptor } });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe("blocked");
    expect(res.body.unblockDescriptor).toMatchObject(descriptor);
  });

  it("accepts a self-wait handed to an active routine", async () => {
    const { companyId, agentId, runId, issueId } = await seed();
    const routineId = await seedRoutine(companyId, "active");
    const res = await request(createApp(agentActor(companyId, agentId, runId)))
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "blocked",
        unblockDescriptor: { owner: { agentId }, action: "sweep follow-ups", wakeTarget: { kind: "routine", routineId } },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.unblockDescriptor.wakeTarget).toEqual({ kind: "routine", routineId });
  });

  it.each(["paused", "archived", "missing", "other_company"] as const)(
    "rejects a self-wait handed to a %s routine",
    async (routineState) => {
      const { companyId, agentId, runId, issueId } = await seed();
      let routineId = randomUUID();
      if (routineState === "paused" || routineState === "archived") {
        routineId = await seedRoutine(companyId, routineState);
      } else if (routineState === "other_company") {
        const otherCompanyId = randomUUID();
        await db.insert(companies).values({
          id: otherCompanyId, name: "Other", issuePrefix: `O${otherCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        });
        routineId = await seedRoutine(otherCompanyId, "active");
      }
      const res = await request(createApp(agentActor(companyId, agentId, runId)))
        .patch(`/api/issues/${issueId}`)
        .send({
          status: "blocked",
          unblockDescriptor: { owner: { agentId }, action: "later sweep", wakeTarget: { kind: "routine", routineId } },
        });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.details).toMatchObject({ code: "unblock_wake_routine_inactive", routineId });
      expect(await issueStatus(issueId)).toBe("in_progress");
    },
  );

  it("rejects an agent rewriting its existing block to a prose-only descriptor", async () => {
    const { companyId, agentId, runId, issueId } = await seed("blocked");
    const res = await request(createApp(agentActor(companyId, agentId, runId)))
      .patch(`/api/issues/${issueId}`)
      .send({ unblockDescriptor: { owner: { agentId }, action: "later sweep" } });

    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ code: "prose_only_self_wait" });
  });

  it("accepts a prose-only self-wait behind a genuine open blocker", async () => {
    const { companyId, agentId, runId, issueId } = await seed();
    const blockerId = randomUUID();
    await db.insert(issues).values({ id: blockerId, companyId, title: "Upstream work", status: "todo", priority: "medium" });
    const res = await request(createApp(agentActor(companyId, agentId, runId)))
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "blocked",
        blockedByIssueIds: [blockerId],
        unblockDescriptor: { owner: { agentId }, action: "sweep follow-ups" },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe("blocked");
  });

  it("leaves board writes of a prose-only agent-owned descriptor unaffected", async () => {
    const { companyId, agentId, issueId } = await seed();
    const res = await request(createApp(boardActor(companyId)))
      .patch(`/api/issues/${issueId}`)
      .send({ status: "blocked", unblockDescriptor: { owner: { agentId }, action: "sweep follow-ups" } });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe("blocked");
  });

  it("rejects a malformed structured wake target at validation", async () => {
    const { companyId, agentId, runId, issueId } = await seed();
    const res = await request(createApp(agentActor(companyId, agentId, runId)))
      .patch(`/api/issues/${issueId}`)
      .send({
        status: "blocked",
        unblockDescriptor: {
          owner: { agentId },
          action: "Wait for the provider",
          wakeTarget: { kind: "github_issue", repository: "provider-repo", number: 0 },
        },
      });

    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(await issueStatus(issueId)).toBe("in_progress");
  });
});
