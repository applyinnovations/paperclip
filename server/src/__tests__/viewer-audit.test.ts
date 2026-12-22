import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  agents,
  approvals,
  authUsers,
  companyMemberships,
  heartbeatRuns,
  instanceUserRoles,
  issueApprovals,
  issueComments,
  issueInboxArchives,
  issueReadStates,
  issues,
  issueThreadInteractions,
} from "@paperclipai/db";
import {
  formatIssueExecutionStageApprovalId,
  ISSUE_SUMMARIES_MAX_IDS,
  type InboxMineSnapshot,
} from "@paperclipai/shared";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { agentRoutes } from "../routes/agents.js";
import { issueRoutes } from "../routes/issues.js";
import { sidebarBadgeRoutes } from "../routes/sidebar-badges.js";
import { viewerAuditRoutes } from "../routes/viewer-audit.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import {
  checkViewerAuditGrantsConfigAtStartup,
  createViewerAuditGrantsSource,
  parseViewerAuditGrantsFile,
  readViewerAuditGrantsConfig,
  viewerAuditGrantsAllow,
  type ViewerAuditGrant,
  type ViewerAuditGrantsState,
} from "../services/viewer-audit.js";
import {
  describeEmbeddedPostgres,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
} from "./helpers/route-test-harness.js";

const CALLER_COMPANY = "a9d886a3-e526-461c-95d6-d2d0d6b6c722";
const TARGET_COMPANY_1 = "0b6f3c0e-1c1d-4c39-9d43-6a3f9d1c2e01";
const TARGET_COMPANY_2 = "7c2a5d4e-8f60-4b1a-a3c2-1d9e8f7a6b55";
const VIEWER_USER_ID = "user-viewer-1";
const CONFIG_PATH = "/etc/paperclip-viewer-audit/grants.json";

const SAMPLE_GRANT = {
  callerCompanyId: CALLER_COMPANY,
  callerAgentUrlKeys: ["verifier"],
  viewerUserId: VIEWER_USER_ID,
  targetCompanyIds: [TARGET_COMPANY_1, TARGET_COMPANY_2],
};

function parsedGrants(entry: Record<string, unknown> = SAMPLE_GRANT): readonly ViewerAuditGrant[] {
  const result = parseViewerAuditGrantsFile({ grants: [entry] });
  if (result.status !== "enabled") {
    throw new Error(result.status === "invalid" ? result.error : "disabled");
  }
  return result.grants;
}

describe("viewer audit grants configuration", () => {
  it("is disabled unless PAPERCLIP_VIEWER_AUDIT_GRANTS_FILE is set", () => {
    expect(readViewerAuditGrantsConfig({})).toEqual({ status: "disabled" });
    expect(readViewerAuditGrantsConfig({ PAPERCLIP_VIEWER_AUDIT_GRANTS_FILE: "   " })).toEqual({ status: "disabled" });
    expect(checkViewerAuditGrantsConfigAtStartup({})).toEqual({ status: "disabled" });
  });

  it("parses valid grants and matches normalized UUIDs, URL keys, and viewer IDs", () => {
    const grants = parsedGrants({
      ...SAMPLE_GRANT,
      callerCompanyId: CALLER_COMPANY.toUpperCase(),
      targetCompanyIds: [TARGET_COMPANY_1.toUpperCase()],
    });
    expect(
      viewerAuditGrantsAllow(grants, {
        callerCompanyId: CALLER_COMPANY,
        callerAgentUrlKey: "verifier",
        targetCompanyId: TARGET_COMPANY_1,
        viewerUserId: VIEWER_USER_ID,
      }),
    ).toBe(true);
    expect(
      viewerAuditGrantsAllow(grants, {
        callerCompanyId: CALLER_COMPANY,
        callerAgentUrlKey: "other-agent",
        targetCompanyId: TARGET_COMPANY_1,
        viewerUserId: VIEWER_USER_ID,
      }),
    ).toBe(false);
    expect(
      viewerAuditGrantsAllow(grants, {
        callerCompanyId: CALLER_COMPANY,
        callerAgentUrlKey: "verifier",
        targetCompanyId: TARGET_COMPANY_2,
        viewerUserId: VIEWER_USER_ID,
      }),
    ).toBe(false);
  });

  it.each([
    ["unknown root key", { grants: [SAMPLE_GRANT], extra: true }, "unknown key"],
    ["missing grants array", {}, "grants"],
    ["empty grants array", { grants: [] }, "list at least one grant"],
    ["non-object grant entry", { grants: ["bad"] }, "must be an object"],
    ["unknown grant key", { grants: [{ ...SAMPLE_GRANT, scope: "all" }] }, "unknown key"],
    ["invalid callerCompanyId", { grants: [{ ...SAMPLE_GRANT, callerCompanyId: "not-a-uuid" }] }, "callerCompanyId"],
    ["empty callerAgentUrlKeys", { grants: [{ ...SAMPLE_GRANT, callerAgentUrlKeys: [] }] }, "callerAgentUrlKeys"],
    ["non-canonical agent key", { grants: [{ ...SAMPLE_GRANT, callerAgentUrlKeys: ["Verifier Agent"] }] }, "callerAgentUrlKeys"],
    ["empty viewerUserId", { grants: [{ ...SAMPLE_GRANT, viewerUserId: "   " }] }, "viewerUserId"],
    ["whitespace-padded viewerUserId", { grants: [{ ...SAMPLE_GRANT, viewerUserId: ` ${VIEWER_USER_ID} ` }] }, "viewerUserId"],
    ["empty targetCompanyIds", { grants: [{ ...SAMPLE_GRANT, targetCompanyIds: [] }] }, "targetCompanyIds"],
    ["invalid targetCompanyId UUID", { grants: [{ ...SAMPLE_GRANT, targetCompanyIds: ["company-1"] }] }, "targetCompanyIds"],
  ])("rejects %s", (_label, document, expectedMessage) => {
    const result = parseViewerAuditGrantsFile(document);
    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.error).toContain(expectedMessage);
  });

  it("refuses startup on unreadable or invalid JSON/schema files", () => {
    const env = { PAPERCLIP_VIEWER_AUDIT_GRANTS_FILE: CONFIG_PATH };
    expect(
      checkViewerAuditGrantsConfigAtStartup(env, {
        readConfigFile: () => JSON.stringify({ grants: [SAMPLE_GRANT] }),
      }),
    ).toEqual({ status: "enabled", grantCount: 1 });

    expect(() =>
      checkViewerAuditGrantsConfigAtStartup(env, {
        readConfigFile: () => {
          throw new Error("ENOENT");
        },
      }),
    ).toThrow(`cannot read ${CONFIG_PATH}`);

    expect(() =>
      checkViewerAuditGrantsConfigAtStartup(env, {
        readConfigFile: () => "{ broken",
      }),
    ).toThrow("not valid JSON");

    expect(() =>
      checkViewerAuditGrantsConfigAtStartup(env, {
        readConfigFile: () => JSON.stringify({ grants: [] }),
      }),
    ).toThrow("list at least one grant");
  });

  it("reloads on file signature change and keeps last good grants on invalid edits", () => {
    const file = { signature: "1", text: JSON.stringify({ grants: [SAMPLE_GRANT] }) };
    const readConfigFile = vi.fn(() => file.text);
    const logError = vi.fn();
    const source = createViewerAuditGrantsSource(
      { PAPERCLIP_VIEWER_AUDIT_GRANTS_FILE: CONFIG_PATH },
      { statConfigFile: () => file.signature, readConfigFile, logError },
    );

    const first = source();
    expect(first.enabled).toBe(true);
    expect(source()).toEqual(first);
    expect(readConfigFile).toHaveBeenCalledTimes(1);

    file.signature = "2";
    file.text = "{ invalid json";
    const fallback = source();
    expect(fallback.enabled).toBe(true);
    expect(fallback.enabled && fallback.grants.length).toBe(1);
    expect(logError).toHaveBeenCalledTimes(1);

    file.signature = "3";
    file.text = JSON.stringify({
      grants: [{ ...SAMPLE_GRANT, targetCompanyIds: [TARGET_COMPANY_1] }],
    });
    const reloaded = source();
    expect(reloaded.enabled).toBe(true);
    expect(reloaded.enabled && reloaded.grants[0]!.targetCompanyIds.has(TARGET_COMPANY_2)).toBe(false);
    expect(readConfigFile).toHaveBeenCalledTimes(3);
  });
});

describeEmbeddedPostgres("viewer-context inbox audit routes", () => {
  const ctx = useEmbeddedPostgres("viewer-audit-routes-");

  async function seedCompany(name: string) {
    const fixture = await seedCompanyWithBoardAccess(ctx.db, name);
    await ctx.db.insert(authUsers).values({
      id: fixture.userId,
      name,
      email: `${fixture.userId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return fixture;
  }

  async function addAgent(companyId: string, name: string) {
    const [agent] = await ctx.db
      .insert(agents)
      .values({
        companyId,
        name,
        adapterType: "process",
        status: "active",
      })
      .returning();
    return agent!;
  }

  async function addRun(companyId: string, agentId: string, status = "running") {
    const [run] = await ctx.db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId,
        status,
      })
      .returning();
    return run!;
  }

  async function addTask(
    companyId: string,
    createdByUserId: string | null,
    values: Partial<typeof issues.$inferInsert> = {},
  ) {
    const [task] = await ctx.db
      .insert(issues)
      .values({
        companyId,
        title: "Audit task",
        status: "todo",
        createdByUserId,
        ...values,
      })
      .returning();
    return task!;
  }

  function createAuditApp(actor: Express.Request["actor"], grantsState: () => ViewerAuditGrantsState) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", viewerAuditRoutes(ctx.db, { grants: grantsState }));
    // Downstream echo route to prove req.actor is never mutated.
    app.get("/api/echo-actor", (req, res) => {
      res.json(req.actor);
    });
    app.use(errorHandler);
    return app;
  }

  function createBoardApp(userId: string | null, actor?: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    if (actor) {
      app.use((req, _res, next) => {
        req.actor = actor;
        next();
      });
    } else {
      app.use(
        actorMiddleware(ctx.db, {
          deploymentMode: "authenticated",
          resolveSession: async () =>
            userId
              ? {
                  session: { id: `session-${userId}`, userId },
                  user: { id: userId, name: "Board viewer", email: `${userId}@example.test` },
                }
              : null,
        }),
      );
    }
    app.use("/api", issueRoutes(ctx.db, {} as never));
    app.use("/api", agentRoutes(ctx.db));
    app.use("/api", sidebarBadgeRoutes(ctx.db));
    app.use(errorHandler);
    return app;
  }

  it("enforces fail-closed authz: disabled -> 404, non-JWT -> 401, terminal/unlisted/non-member -> 403, non-GET -> 405", async () => {
    const callerCompany = await seedCompany("Caller Co");
    const targetCompany = await seedCompany("Target Co");
    const verifier = await addAgent(callerCompany.companyId, "Verifier");
    const otherAgent = await addAgent(callerCompany.companyId, "Other Bot");
    const activeRun = await addRun(callerCompany.companyId, verifier.id, "running");
    const terminalRun = await addRun(callerCompany.companyId, verifier.id, "succeeded");
    const otherAgentRun = await addRun(callerCompany.companyId, otherAgent.id, "running");

    const enabledGrants: ViewerAuditGrantsState = {
      enabled: true,
      grants: [
        {
          callerCompanyId: callerCompany.companyId,
          callerAgentUrlKeys: new Set(["verifier"]),
          viewerUserId: targetCompany.userId,
          targetCompanyIds: new Set([targetCompany.companyId]),
        },
      ],
    };
    const validActor: Express.Request["actor"] = {
      type: "agent",
      source: "agent_jwt",
      agentId: verifier.id,
      companyId: callerCompany.companyId,
      runId: activeRun.id,
    };

    const url = `/api/viewer-audit/companies/${targetCompany.companyId}/sidebar-badges`;

    // 1. Disabled -> 404 (even for GET and POST)
    const disabledApp = createAuditApp(validActor, () => ({ enabled: false }));
    const disabledRes = await request(disabledApp).get(url).query({ viewerUserId: targetCompany.userId }).expect(404);
    expect(disabledRes.headers["cache-control"]).toBe("private, no-store");
    await request(disabledApp).post(url).query({ viewerUserId: targetCompany.userId }).expect(404);

    // 2. Non-GET methods rejected when enabled -> 405 with Allow: GET
    const enabledApp = createAuditApp(validActor, () => enabledGrants);
    for (const method of ["post", "patch", "put", "delete"] as const) {
      const res = await request(enabledApp)[method](url).query({ viewerUserId: targetCompany.userId }).expect(405);
      expect(res.headers.allow).toBe("GET");
    }

    // 3. Non-agent or non-JWT actors -> 401
    const invalidActors: Array<Express.Request["actor"]> = [
      { type: "none", source: "none" },
      { type: "board", userId: targetCompany.userId, source: "session", companyIds: [targetCompany.companyId] },
      { type: "agent", source: "agent_key", agentId: verifier.id, companyId: callerCompany.companyId, runId: activeRun.id },
      { type: "agent", source: "agent_jwt", agentId: verifier.id, companyId: callerCompany.companyId },
    ];
    for (const actor of invalidActors) {
      const app = createAuditApp(actor, () => enabledGrants);
      await request(app).get(url).query({ viewerUserId: targetCompany.userId }).expect(401);
    }

    // 4. Terminal run or missing run -> 403
    const terminalApp = createAuditApp({ ...validActor, runId: terminalRun.id }, () => enabledGrants);
    await request(terminalApp).get(url).query({ viewerUserId: targetCompany.userId }).expect(403);
    const missingRunApp = createAuditApp({ ...validActor, runId: randomUUID() }, () => enabledGrants);
    await request(missingRunApp).get(url).query({ viewerUserId: targetCompany.userId }).expect(403);

    // 5. Missing viewerUserId -> 400
    await request(enabledApp).get(url).expect(400);

    // 6. Unlisted caller company / caller agent / target company / viewerUserId -> 403
    const unlistedAgentApp = createAuditApp(
      { ...validActor, agentId: otherAgent.id, runId: otherAgentRun.id },
      () => enabledGrants,
    );
    await request(unlistedAgentApp).get(url).query({ viewerUserId: targetCompany.userId }).expect(403);
    await request(enabledApp)
      .get(`/api/viewer-audit/companies/${callerCompany.companyId}/sidebar-badges`)
      .query({ viewerUserId: targetCompany.userId })
      .expect(403);
    await request(enabledApp).get(url).query({ viewerUserId: callerCompany.userId }).expect(403);

    // 7. Non-member viewer (even if instance_admin!) -> 403
    const adminNonMemberId = `admin-non-member-${randomUUID()}`;
    await ctx.db.insert(instanceUserRoles).values({ userId: adminNonMemberId, role: "instance_admin" });
    const adminGrantApp = createAuditApp(validActor, () => ({
      enabled: true,
      grants: [
        {
          callerCompanyId: callerCompany.companyId,
          callerAgentUrlKeys: new Set(["verifier"]),
          viewerUserId: adminNonMemberId,
          targetCompanyIds: new Set([targetCompany.companyId]),
        },
      ],
    }));
    await request(adminGrantApp).get(url).query({ viewerUserId: adminNonMemberId }).expect(403);

    // 8. Suspended membership -> 403
    await ctx.db
      .update(companyMemberships)
      .set({ status: "suspended" })
      .where(eq(companyMemberships.principalId, targetCompany.userId));
    await request(enabledApp).get(url).query({ viewerUserId: targetCompany.userId }).expect(403);

    // Restore active membership and verify 200 + req.actor untouched
    await ctx.db
      .update(companyMemberships)
      .set({ status: "active" })
      .where(eq(companyMemberships.principalId, targetCompany.userId));
    const okRes = await request(enabledApp).get(url).query({ viewerUserId: targetCompany.userId }).expect(200);
    expect(okRes.headers["cache-control"]).toBe("private, no-store");
    const actorAfter = await request(enabledApp).get("/api/echo-actor").expect(200);
    expect(actorAfter.body).toEqual(validActor);
  });

  it("delivers cross-company parity across inbox/mine, sidebar-badges, summaries, issues, and observation", async () => {
    const callerCompany = await seedCompany("Audit Caller Co");
    const targetCompany = await seedCompany("Audit Target Co");
    const otherCompany = await seedCompany("Audit Unrelated Co");

    const verifier = await addAgent(callerCompany.companyId, "Verifier");
    const activeRun = await addRun(callerCompany.companyId, verifier.id, "running");
    const targetAgent = await addAgent(targetCompany.companyId, "Worker Bot");
    const viewerUserId = targetCompany.userId;

    const at = (minute: number) => new Date(Date.UTC(2026, 10, 10, 12, minute));

    // 1. Open active task with a human comment & pending execution-stage approval
    const stageId = randomUUID();
    const stageApprovalTask = await addTask(targetCompany.companyId, viewerUserId, {
      identifier: "AUD-1",
      title: "Needs board approval",
      status: "in_review",
      assigneeUserId: viewerUserId,
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "approval",
        currentParticipant: { type: "user", userId: viewerUserId, agentId: null },
        returnAssignee: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
      createdAt: at(1),
      updatedAt: at(20),
    });
    await ctx.db.insert(issueComments).values({
      companyId: targetCompany.companyId,
      issueId: stageApprovalTask.id,
      authorAgentId: targetAgent.id,
      body: "Ready for review",
      createdAt: at(19),
    });

    // 2. Done task with pending addressed interaction (terminal exception -> stays in Mine & unread)
    const doneWithRequest = await addTask(targetCompany.companyId, null, {
      identifier: "AUD-2",
      title: "Done with open request",
      status: "done",
      createdByAgentId: targetAgent.id,
      assigneeAgentId: targetAgent.id,
      completedAt: at(5),
      createdAt: at(1),
      updatedAt: at(18),
    });
    const [pendingInteraction] = await ctx.db
      .insert(issueThreadInteractions)
      .values({
        companyId: targetCompany.companyId,
        issueId: doneWithRequest.id,
        kind: "request_confirmation",
        status: "pending",
        addresseeUserId: viewerUserId,
        effectiveResolverPolicy: "human_only",
        effectiveResolverPolicySource: "requested",
        payload: { version: 1, prompt: "Confirm merge?" },
        createdAt: at(6),
      })
      .returning();

    // 3. Cancelled task with linked actionable stored approval (terminal exception -> stays in Mine & unread)
    const cancelledWithApproval = await addTask(targetCompany.companyId, viewerUserId, {
      identifier: "AUD-3",
      title: "Cancelled with approval",
      status: "cancelled",
      cancelledAt: at(7),
      createdAt: at(1),
      updatedAt: at(17),
    });
    const [pendingApproval] = await ctx.db
      .insert(approvals)
      .values({
        companyId: targetCompany.companyId,
        type: "request_board_approval",
        payload: {},
        status: "pending",
      })
      .returning();
    const [resolvedApproval] = await ctx.db
      .insert(approvals)
      .values({
        companyId: targetCompany.companyId,
        type: "request_board_approval",
        payload: {},
        status: "approved",
        decidedAt: at(8),
      })
      .returning();
    await ctx.db.insert(issueApprovals).values([
      { companyId: targetCompany.companyId, issueId: cancelledWithApproval.id, approvalId: pendingApproval!.id },
      { companyId: targetCompany.companyId, issueId: cancelledWithApproval.id, approvalId: resolvedApproval!.id },
    ]);
    await ctx.db.insert(issueComments).values({
      companyId: targetCompany.companyId,
      issueId: cancelledWithApproval.id,
      authorAgentId: targetAgent.id,
      body: "Pending approval context",
      createdAt: at(8),
    });

    // 4. Plain cancelled archived task (excluded from Mine, archived in summaries)
    const cancelledArchived = await addTask(targetCompany.companyId, viewerUserId, {
      identifier: "AUD-4",
      title: "Cancelled and archived",
      status: "cancelled",
      cancelledAt: at(4),
      createdAt: at(1),
      updatedAt: at(4),
    });
    await ctx.db.insert(issueInboxArchives).values({
      companyId: targetCompany.companyId,
      issueId: cancelledArchived.id,
      userId: viewerUserId,
      archivedAt: at(5),
    });

    // 5. Agent-owned in_progress task with:
    //    - viewer read state at at(10)
    //    - routine agent comment at at(11) (does NOT make unread)
    //    - human comment at at(12)
    //    - agent comment with user:// mention at at(13)
    //    - resolved interaction + pending interaction
    //    - registered secret in a linked run (for redaction check)
    const agentOwnedTask = await addTask(targetCompany.companyId, viewerUserId, {
      identifier: "AUD-5",
      title: "Agent owned task with SECRET_AUDIT_TOKEN_999",
      status: "in_progress",
      assigneeAgentId: targetAgent.id,
      assigneeUserId: null,
      createdAt: at(2),
      updatedAt: at(16),
    });
    await ctx.db.insert(issueReadStates).values({
      companyId: targetCompany.companyId,
      issueId: agentOwnedTask.id,
      userId: viewerUserId,
      lastReadAt: at(10),
    });
    const [routineComment, humanComment, mentionComment] = await ctx.db
      .insert(issueComments)
      .values([
        {
          companyId: targetCompany.companyId,
          issueId: agentOwnedTask.id,
          authorType: "agent",
          authorAgentId: targetAgent.id,
          body: "Routine status update",
          createdAt: at(11),
        },
        {
          companyId: targetCompany.companyId,
          issueId: agentOwnedTask.id,
          authorType: "user",
          authorUserId: otherCompany.userId,
          body: "Human teammate reply",
          createdAt: at(12),
        },
        {
          companyId: targetCompany.companyId,
          issueId: agentOwnedTask.id,
          authorType: "agent",
          authorAgentId: targetAgent.id,
          body: `Hey [Viewer](user://${viewerUserId}) please check this`,
          createdAt: at(13),
        },
      ])
      .returning();
    const [resolvedInteraction] = await ctx.db
      .insert(issueThreadInteractions)
      .values({
        companyId: targetCompany.companyId,
        issueId: agentOwnedTask.id,
        kind: "ask_user_questions",
        status: "answered",
        addresseeUserId: viewerUserId,
        effectiveResolverPolicy: "human_only",
        effectiveResolverPolicySource: "requested",
        payload: { version: 1, prompt: "Resolved question?" },
        createdAt: at(3),
        resolvedAt: at(4),
      })
      .returning();
    const [issueRun] = await ctx.db
      .insert(heartbeatRuns)
      .values({
        companyId: targetCompany.companyId,
        agentId: targetAgent.id,
        issueId: agentOwnedTask.id,
        status: "succeeded",
        contextSnapshot: { issueId: agentOwnedTask.id },
      })
      .returning();
    await createRunSecretRedactionRegistry(ctx.db).register(
      targetCompany.companyId,
      issueRun!.id,
      "SECRET_AUDIT_TOKEN_999",
    );

    // 6. Private task owned by someone else in target company (must NOT leak to viewer)
    const privateIssueId = randomUUID();
    await addTask(targetCompany.companyId, otherCompany.userId, {
      id: privateIssueId,
      identifier: "AUD-99",
      title: "PRIVATE_LEAK_SENTINEL",
      visibility: "private",
      privacyRootIssueId: privateIssueId,
      responsibleUserId: otherCompany.userId,
    });

    // 7. Task in unrelated company (must NOT appear)
    const foreignTask = await addTask(otherCompany.companyId, viewerUserId, {
      title: "FOREIGN_COMPANY_SENTINEL",
    });

    const auditActor: Express.Request["actor"] = {
      type: "agent",
      source: "agent_jwt",
      agentId: verifier.id,
      companyId: callerCompany.companyId,
      runId: activeRun.id,
    };
    const auditApp = createAuditApp(auditActor, () => ({
      enabled: true,
      grants: [
        {
          callerCompanyId: callerCompany.companyId,
          callerAgentUrlKeys: new Set(["verifier"]),
          viewerUserId,
          targetCompanyIds: new Set([targetCompany.companyId]),
        },
      ],
    }));
    const boardApp = createBoardApp(viewerUserId);
    const targetAgentApp = createBoardApp(null, {
      type: "agent",
      source: "agent_key",
      agentId: targetAgent.id,
      companyId: targetCompany.companyId,
    });

    // --- 1. /inbox/mine parity + terminalIssueActions ---
    const [auditMineRes, boardMineRes, agentMineRes] = await Promise.all([
      request(auditApp)
        .get(`/api/viewer-audit/companies/${targetCompany.companyId}/inbox/mine`)
        .query({ viewerUserId })
        .expect(200),
      request(boardApp).get(`/api/companies/${targetCompany.companyId}/inbox/mine`).expect(200),
      request(targetAgentApp).get("/api/agents/me/inbox/mine").query({ userId: viewerUserId }).expect(200),
    ]);
    expect(auditMineRes.headers["cache-control"]).toBe("private, no-store");
    const auditMine = auditMineRes.body as {
      boardMine: InboxMineSnapshot;
      agentMine: Array<{ id: string }>;
      terminalIssueActions: Array<{
        issueId: string;
        identifier: string | null;
        status: string;
        actionableApprovalIds: string[];
        pendingInteractionIds: string[];
      }>;
    };
    expect(auditMine.boardMine).toEqual(boardMineRes.body);
    expect(auditMine.agentMine.map((r) => r.id).sort()).toEqual(
      (agentMineRes.body as Array<{ id: string }>).map((r) => r.id).sort(),
    );
    expect(auditMine.terminalIssueActions).toEqual(
      expect.arrayContaining([
        {
          issueId: doneWithRequest.id,
          identifier: "AUD-2",
          status: "done",
          actionableApprovalIds: [],
          pendingInteractionIds: [pendingInteraction!.id],
        },
        {
          issueId: cancelledWithApproval.id,
          identifier: "AUD-3",
          status: "cancelled",
          actionableApprovalIds: [pendingApproval!.id],
          pendingInteractionIds: [],
        },
      ]),
    );
    expect(JSON.stringify(auditMine)).not.toContain("PRIVATE_LEAK_SENTINEL");
    expect(JSON.stringify(auditMine)).not.toContain("FOREIGN_COMPANY_SENTINEL");

    // --- 2. /sidebar-badges parity + deduplication breakdown ---
    const [auditBadgesRes, boardBadgesRes] = await Promise.all([
      request(auditApp)
        .get(`/api/viewer-audit/companies/${targetCompany.companyId}/sidebar-badges`)
        .query({ viewerUserId })
        .expect(200),
      request(boardApp).get(`/api/companies/${targetCompany.companyId}/sidebar-badges`).expect(200),
    ]);
    expect(auditBadgesRes.body.badges).toEqual(boardBadgesRes.body);
    expect(auditBadgesRes.body.breakdown).toEqual({
      pendingExecutionStageApprovalIssueIds: [stageApprovalTask.id],
      storedActionableApprovalIds: [pendingApproval!.id],
      storedActionableApprovalIssueIds: [cancelledWithApproval.id],
      pendingApprovalOverlapWithUnreadIssueIds: [],
    });
    const { badges, breakdown } = auditBadgesRes.body;
    expect(badges.approvals).toBe(
      breakdown.storedActionableApprovalIds.length + breakdown.pendingExecutionStageApprovalIssueIds.length,
    );
    expect(badges.inbox).toBe(
      badges.approvals + badges.failedRuns + badges.joinRequests + badges.unreadIssueIds.length,
    );
    expect(badges.unreadIssueIds).not.toContain(stageApprovalTask.id);

    // --- 3. /issues/summaries parity + archived on cancelled + max IDs bound ---
    const summaryIds = [
      stageApprovalTask.id,
      cancelledArchived.id,
      agentOwnedTask.id,
      privateIssueId,
      foreignTask.id,
    ];
    const [auditSummariesRes, boardSummariesRes] = await Promise.all([
      request(auditApp)
        .get(`/api/viewer-audit/companies/${targetCompany.companyId}/issues/summaries`)
        .query({ viewerUserId, ids: summaryIds.join(","), navigation: "true" })
        .expect(200),
      request(boardApp)
        .get(`/api/companies/${targetCompany.companyId}/issues/summaries`)
        .query({ ids: summaryIds.join(","), navigation: "true" })
        .expect(200),
    ]);
    const auditSummaries = auditSummariesRes.body as Array<{
      id: string;
      identifier: string | null;
      status: string;
      isUnreadForMe: boolean;
      isArchivedForMe: boolean;
      myLastTouchAt: string | null;
    }>;
    const boardSummaries = boardSummariesRes.body as Array<{
      id: string;
      isUnreadForMe: boolean;
      isArchivedForMe: boolean;
    }>;
    expect(auditSummaries.map((s) => s.id)).toEqual(boardSummaries.map((s) => s.id));
    expect(auditSummaries.map((s) => s.id)).not.toContain(privateIssueId);
    expect(auditSummaries.map((s) => s.id)).not.toContain(foreignTask.id);
    for (const boardRow of boardSummaries) {
      const auditRow = auditSummaries.find((s) => s.id === boardRow.id)!;
      expect(auditRow.isUnreadForMe).toBe(boardRow.isUnreadForMe);
      expect(auditRow.isArchivedForMe).toBe(boardRow.isArchivedForMe);
    }
    const archivedSummary = auditSummaries.find((s) => s.id === cancelledArchived.id)!;
    expect(archivedSummary.isArchivedForMe).toBe(true);
    expect(archivedSummary.isUnreadForMe).toBe(false);
    const agentOwnedSummary = auditSummaries.find((s) => s.id === agentOwnedTask.id)!;
    expect(agentOwnedSummary.myLastTouchAt).toBe(at(10).toISOString());

    const tooManyIds = Array.from({ length: ISSUE_SUMMARIES_MAX_IDS + 1 }, () => randomUUID()).join(",");
    await request(auditApp)
      .get(`/api/viewer-audit/companies/${targetCompany.companyId}/issues/summaries`)
      .query({ viewerUserId, ids: tooManyIds })
      .expect(400);

    // --- 4. /issues filter (status, agentOwned, limit, interaction & approval counts) ---
    const agentOwnedIssuesRes = await request(auditApp)
      .get(`/api/viewer-audit/companies/${targetCompany.companyId}/issues`)
      .query({ viewerUserId, status: "in_progress,done", agentOwned: "true", limit: "10" })
      .expect(200);
    const agentOwnedRows = agentOwnedIssuesRes.body as Array<{
      id: string;
      status: string;
      interactions: { pending: number; resolved: number; pendingForViewer: number };
      approvals: { actionable: number; resolved: number; hasPendingExecutionStageApproval: boolean };
    }>;
    expect(agentOwnedRows.map((r) => r.id).sort()).toEqual([agentOwnedTask.id, doneWithRequest.id].sort());
    expect(agentOwnedRows.find((r) => r.id === doneWithRequest.id)?.interactions).toEqual({
      pending: 1,
      resolved: 0,
      pendingForViewer: 1,
    });
    expect(agentOwnedRows.find((r) => r.id === agentOwnedTask.id)?.interactions).toEqual({
      pending: 0,
      resolved: 1,
      pendingForViewer: 0,
    });

    const cancelledIssuesRes = await request(auditApp)
      .get(`/api/viewer-audit/companies/${targetCompany.companyId}/issues`)
      .query({ viewerUserId, status: "cancelled", limit: "50" })
      .expect(200);
    const cancelledRow = (cancelledIssuesRes.body as Array<{
      id: string;
      approvals: { actionable: number; resolved: number; hasPendingExecutionStageApproval: boolean };
    }>).find((r) => r.id === cancelledWithApproval.id);
    expect(cancelledRow?.approvals).toEqual({
      actionable: 1,
      resolved: 1,
      hasPendingExecutionStageApproval: false,
    });

    // Reject limit > 50
    await request(auditApp)
      .get(`/api/viewer-audit/companies/${targetCompany.companyId}/issues`)
      .query({ viewerUserId, limit: "51" })
      .expect(400);

    // --- 5. /issues/:issueId/observation (comments flags, approvals, interactions, redaction, 404 private) ---
    const obsRes = await request(auditApp)
      .get(`/api/viewer-audit/companies/${targetCompany.companyId}/issues/${agentOwnedTask.id}/observation`)
      .query({ viewerUserId })
      .expect(200);
    expect(obsRes.headers["cache-control"]).toBe("private, no-store");
    expect(JSON.stringify(obsRes.body)).not.toContain("SECRET_AUDIT_TOKEN_999");
    expect(obsRes.body.issue.id).toBe(agentOwnedTask.id);
    expect(obsRes.body.issue.myLastTouchAt).toBe(at(10).toISOString());
    expect(obsRes.body.issue.isUnreadForMe).toBe(true);
    expect(obsRes.body.pendingExecutionStageApprovalId).toBeNull();
    expect(obsRes.body.interactions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: resolvedInteraction!.id,
          kind: "ask_user_questions",
          status: "answered",
          addresseeUserId: viewerUserId,
        }),
      ]),
    );
    const obsComments = obsRes.body.comments as Array<{
      id: string;
      isHumanAuthored: boolean;
      mentionsViewer: boolean;
      authoredAfterMyLastTouchAt: boolean;
    }>;
    expect(obsComments.find((c) => c.id === routineComment!.id)).toMatchObject({
      isHumanAuthored: false,
      mentionsViewer: false,
      authoredAfterMyLastTouchAt: true,
    });
    expect(obsComments.find((c) => c.id === humanComment!.id)).toMatchObject({
      isHumanAuthored: true,
      mentionsViewer: false,
      authoredAfterMyLastTouchAt: true,
    });
    expect(obsComments.find((c) => c.id === mentionComment!.id)).toMatchObject({
      isHumanAuthored: false,
      mentionsViewer: true,
      authoredAfterMyLastTouchAt: true,
    });

    // Execution-stage approval ID exposed on observation for pending stage issue
    const stageObsRes = await request(auditApp)
      .get(`/api/viewer-audit/companies/${targetCompany.companyId}/issues/${stageApprovalTask.id}/observation`)
      .query({ viewerUserId })
      .expect(200);
    expect(stageObsRes.body.pendingExecutionStageApprovalId).toBe(
      formatIssueExecutionStageApprovalId(stageApprovalTask.id, stageId),
    );

    // Linked approvals (both actionable and resolved) exposed on cancelledWithApproval observation
    const approvalObsRes = await request(auditApp)
      .get(`/api/viewer-audit/companies/${targetCompany.companyId}/issues/${cancelledWithApproval.id}/observation`)
      .query({ viewerUserId })
      .expect(200);
    expect((approvalObsRes.body.approvals as Array<{ id: string; status: string }>).map((a) => ({
      id: a.id,
      status: a.status,
    }))).toEqual(
      expect.arrayContaining([
        { id: pendingApproval!.id, status: "pending" },
        { id: resolvedApproval!.id, status: "approved" },
      ]),
    );

    // Private and foreign issues return 404 on observation
    await request(auditApp)
      .get(`/api/viewer-audit/companies/${targetCompany.companyId}/issues/${privateIssueId}/observation`)
      .query({ viewerUserId })
      .expect(404);
    await request(auditApp)
      .get(`/api/viewer-audit/companies/${targetCompany.companyId}/issues/${foreignTask.id}/observation`)
      .query({ viewerUserId })
      .expect(404);

    // Observation also resolves by issue identifier within targetCompanyId
    const byIdentifierRes = await request(auditApp)
      .get(`/api/viewer-audit/companies/${targetCompany.companyId}/issues/AUD-5/observation`)
      .query({ viewerUserId })
      .expect(200);
    expect(byIdentifierRes.body.issue.id).toBe(agentOwnedTask.id);

    // Optional status filter on /inbox/mine applies to agentMine
    const doneOnlyMine = await request(auditApp)
      .get(`/api/viewer-audit/companies/${targetCompany.companyId}/inbox/mine`)
      .query({ viewerUserId, status: "done" })
      .expect(200);
    expect((doneOnlyMine.body.agentMine as Array<{ id: string }>).map((r) => r.id)).toEqual([doneWithRequest.id]);

    // Resolving terminal actions drops those terminal tasks from Mine, terminalIssueActions, and unreadIssueIds
    await ctx.db
      .update(issueThreadInteractions)
      .set({ status: "answered", resolvedAt: at(25) })
      .where(eq(issueThreadInteractions.id, pendingInteraction!.id));
    await ctx.db
      .update(approvals)
      .set({ status: "approved", decidedAt: at(25) })
      .where(eq(approvals.id, pendingApproval!.id));

    const [mineAfterRes, badgesAfterRes] = await Promise.all([
      request(auditApp)
        .get(`/api/viewer-audit/companies/${targetCompany.companyId}/inbox/mine`)
        .query({ viewerUserId })
        .expect(200),
      request(auditApp)
        .get(`/api/viewer-audit/companies/${targetCompany.companyId}/sidebar-badges`)
        .query({ viewerUserId })
        .expect(200),
    ]);
    expect(mineAfterRes.body.terminalIssueActions).toEqual([]);
    expect((mineAfterRes.body.boardMine.issues as Array<{ id: string }>).map((r) => r.id)).not.toContain(doneWithRequest.id);
    expect((mineAfterRes.body.boardMine.issues as Array<{ id: string }>).map((r) => r.id)).not.toContain(cancelledWithApproval.id);
    expect((mineAfterRes.body.agentMine as Array<{ id: string }>).map((r) => r.id)).not.toContain(doneWithRequest.id);
    expect((mineAfterRes.body.agentMine as Array<{ id: string }>).map((r) => r.id)).not.toContain(cancelledWithApproval.id);
    expect(badgesAfterRes.body.badges.unreadIssueIds).not.toContain(doneWithRequest.id);
    expect(badgesAfterRes.body.badges.unreadIssueIds).not.toContain(cancelledWithApproval.id);
  });
});
