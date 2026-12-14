import { randomUUID } from "node:crypto";
import express from "express";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  issues,
  principalPermissionGrants,
} from "@paperclipai/db";
import type { IssueExecutionPolicy, IssueExecutionState } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";

vi.mock("../services/issue-assignment-wakeup.js", () => ({
  queueIssueAssignmentWakeup: vi.fn(),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue list execution-policy tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("issue list includeExecutionPolicy", { concurrent: false }, () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const previousPrivacyMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-list-exec-policy-");
    db = createDb(tempDb.connectionString);
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    await import("../routes/issues.js");
  }, 120_000);

  afterEach(async () => {
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(authUsers);
    await db.delete(companies);
  });

  afterAll(async () => {
    if (previousPrivacyMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousPrivacyMode;
    await tempDb?.cleanup();
  });

  async function createApp(companyId: string, userId: string) {
    const { issueRoutes } = await import("../routes/issues.js");
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = {
        type: "board",
        userId,
        companyIds: [companyId],
        source: "session",
        isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    return app;
  }

  function policyFor(reviewerAgentId: string): IssueExecutionPolicy {
    return {
      mode: "normal",
      commentRequired: true,
      stages: [
        {
          id: randomUUID(),
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: reviewerAgentId, userId: null }],
        },
        {
          id: randomUUID(),
          type: "approval",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "user", agentId: null, userId: "board-owner" }],
        },
      ],
    };
  }

  function stateFor(policy: IssueExecutionPolicy, reviewerAgentId: string): IssueExecutionState {
    const stage = policy.stages[0]!;
    return {
      status: "pending",
      currentStageId: stage.id,
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: reviewerAgentId, userId: null },
      returnAssignee: null,
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    };
  }

  async function seedCompany(name: string) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name,
      issuePrefix: `X${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const [reviewer] = await db.insert(agents).values({
      companyId,
      name: "Reviewer",
      role: "qa",
      status: "active",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    }).returning();
    return { companyId, reviewerId: reviewer!.id };
  }

  async function seedMember(companyId: string, userId: string, membershipRole: "owner" | "operator") {
    const now = new Date();
    await db.insert(authUsers).values({ id: userId, name: userId, email: `${userId}@example.test`, createdAt: now, updatedAt: now })
      .onConflictDoNothing();
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole,
      updatedAt: now,
    });
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: userId, membershipRole, grantedByUserId: null });
  }

  async function seedFixture() {
    const ownerId = `owner-${randomUUID()}`;
    const memberId = `member-${randomUUID()}`;
    const home = await seedCompany("Home");
    const other = await seedCompany("Other");
    await seedMember(home.companyId, ownerId, "owner");
    await seedMember(home.companyId, memberId, "operator");
    await seedMember(other.companyId, ownerId, "owner");

    const openPolicy = policyFor(home.reviewerId);
    const openState = stateFor(openPolicy, home.reviewerId);
    const openIssueId = randomUUID();
    await db.insert(issues).values({
      id: openIssueId,
      companyId: home.companyId,
      identifier: "HOME-1",
      title: "Open review",
      status: "in_review",
      priority: "high",
      createdByUserId: ownerId,
      executionPolicy: openPolicy as unknown as Record<string, unknown>,
      executionState: openState as unknown as Record<string, unknown>,
    });

    const privatePolicy = policyFor(home.reviewerId);
    const privateIssueId = randomUUID();
    await db.insert(issues).values({
      id: privateIssueId,
      companyId: home.companyId,
      identifier: "HOME-2",
      title: "Private review",
      status: "in_review",
      priority: "high",
      visibility: "private",
      privacyRootIssueId: privateIssueId,
      responsibleUserId: ownerId,
      createdByUserId: ownerId,
      executionPolicy: privatePolicy as unknown as Record<string, unknown>,
      executionState: stateFor(privatePolicy, home.reviewerId) as unknown as Record<string, unknown>,
    });

    const otherPolicy = policyFor(other.reviewerId);
    const otherIssueId = randomUUID();
    await db.insert(issues).values({
      id: otherIssueId,
      companyId: other.companyId,
      identifier: "OTHER-1",
      title: "Other company review",
      status: "in_review",
      priority: "high",
      createdByUserId: ownerId,
      executionPolicy: otherPolicy as unknown as Record<string, unknown>,
      executionState: stateFor(otherPolicy, other.reviewerId) as unknown as Record<string, unknown>,
    });

    return { home, other, ownerId, memberId, openIssueId, openPolicy, openState, privateIssueId, otherIssueId };
  }

  it("leaves executionPolicy and executionState null unless the caller opts in", async () => {
    const fixture = await seedFixture();
    const app = await createApp(fixture.home.companyId, fixture.memberId);

    const full = await request(app).get(`/api/companies/${fixture.home.companyId}/issues`).query({ status: "in_review" });
    expect(full.status, JSON.stringify(full.body)).toBe(200);
    const fullRow = full.body.find((row: { id: string }) => row.id === fixture.openIssueId);
    expect(fullRow).toBeDefined();
    expect(fullRow.executionPolicy).toBeNull();
    expect(fullRow.executionState).toBeNull();

    for (const view of ["rows", "compact", "index"]) {
      const res = await request(app).get(`/api/companies/${fixture.home.companyId}/issues`).query({ status: "in_review", view });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const row = res.body.find((item: { id: string }) => item.id === fixture.openIssueId);
      expect(row, view).toBeDefined();
      expect(row).not.toHaveProperty("executionPolicy");
      expect(row).not.toHaveProperty("executionState");
    }
  });

  it("returns stored stage policy for readable issues in every view when includeExecutionPolicy=true", async () => {
    const fixture = await seedFixture();
    const app = await createApp(fixture.home.companyId, fixture.memberId);

    for (const query of [
      { status: "in_review", includeExecutionPolicy: "true" },
      { status: "in_review", includeExecutionPolicy: "1", view: "rows" },
      { status: "in_review", includeExecutionPolicy: "true", view: "compact" },
      { status: "in_review", includeExecutionPolicy: "true", view: "index" },
    ]) {
      const res = await request(app).get(`/api/companies/${fixture.home.companyId}/issues`).query(query);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const ids = res.body.map((row: { id: string }) => row.id);
      expect(ids, JSON.stringify(query)).toContain(fixture.openIssueId);
      expect(ids, JSON.stringify(query)).not.toContain(fixture.privateIssueId);
      expect(ids, JSON.stringify(query)).not.toContain(fixture.otherIssueId);
      const row = res.body.find((item: { id: string }) => item.id === fixture.openIssueId);
      expect(row.executionPolicy, JSON.stringify(query)).toEqual(fixture.openPolicy);
      expect(row.executionState, JSON.stringify(query)).toEqual(fixture.openState);
    }
  });

  it("keeps company scoping and read-only authority with includeExecutionPolicy=true", async () => {
    const fixture = await seedFixture();
    const memberApp = await createApp(fixture.home.companyId, fixture.memberId);

    const crossCompany = await request(memberApp)
      .get(`/api/companies/${fixture.other.companyId}/issues`)
      .query({ status: "in_review", includeExecutionPolicy: "true" });
    expect(crossCompany.status).toBe(403);

    const ownerApp = await createApp(fixture.home.companyId, fixture.ownerId);
    const ownerRes = await request(ownerApp)
      .get(`/api/companies/${fixture.home.companyId}/issues`)
      .query({ status: "in_review", includeExecutionPolicy: "true", view: "rows" });
    expect(ownerRes.status, JSON.stringify(ownerRes.body)).toBe(200);
    const ownerIds = ownerRes.body.map((row: { id: string }) => row.id);
    expect(ownerIds).toEqual(expect.arrayContaining([fixture.openIssueId, fixture.privateIssueId]));
    expect(ownerIds).not.toContain(fixture.otherIssueId);

    const [stored] = await db.select({ executionState: issues.executionState }).from(issues)
      .where(eq(issues.id, fixture.openIssueId));
    expect(stored!.executionState).toEqual(fixture.openState);
  });
});
