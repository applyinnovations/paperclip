import { randomUUID } from "node:crypto";
import { grantTaskAssignment } from "./helpers/task-assignment.js";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, companyMemberships, createDb, heartbeatRuns, instanceSettings, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/index.js";
import { instanceSettingsService } from "../services/instance-settings.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("agent hand-off guard: CI reruns never go to a user", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const workId = randomUUID();
  const runId = randomUUID();
  const boardUserId = "board-user";

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-agent-handoff-guard-routes-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({
      id: companyId, name: "Paperclip", issuePrefix: "HOG", defaultResponsibleUserId: boardUserId,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: boardUserId, status: "active", membershipRole: "owner",
    });
    await db.insert(agents).values({ id: agentId, companyId, name: "Engineer", role: "engineer", adapterType: "codex_local", status: "active" });
    await grantTaskAssignment(db, companyId, agentId);
    await db.insert(issues).values({
      id: workId, companyId, title: "Build the feature", identifier: "HOG-1", issueNumber: 1, status: "in_progress", assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, scopeKind: "issue", issueId: workId, nativeIssueId: workId, status: "running", contextSnapshot: { issueId: workId },
    });
  }, 30_000);
  afterAll(async () => { await database?.cleanup(); });

  const boardActor = { type: "board", userId: boardUserId, source: "local_implicit", isInstanceAdmin: true } as Express.Request["actor"];
  const agentActor = {
    type: "agent", companyId, agentId, runId, source: "agent_jwt", onBehalfOfUserId: null, onBehalfOfMemberships: [],
  } as unknown as Express.Request["actor"];
  function app(actor: Express.Request["actor"]) {
    const instance = express();
    instance.use(express.json());
    instance.use((req, _res, next) => { req.actor = actor; next(); });
    instance.use("/api", issueRoutes(db, {} as never));
    instance.use(errorHandler);
    return instance;
  }
  async function agentIssue(title: string) {
    const id = randomUUID();
    await db.insert(issues).values({ id, companyId, parentId: workId, title, status: "todo", assigneeAgentId: agentId });
    return id;
  }

  it("refuses an agent creating a user-assigned CI rerun, and names the owner and the how-to", async () => {
    const res = await request(app(agentActor))
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Re-run the failed check on X", assigneeUserId: boardUserId, status: "todo" });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error).toContain("Engineer");
    expect(res.body.error).toContain('"Re-run a check"');
    expect(res.body.error).toContain("CTO");
    expect(res.body.details).toMatchObject({ code: "agent_handoff_ci_rerun_refused", field: "title", ownerRole: "Engineer" });
    const created = await db.select().from(issues).where(eq(issues.title, "Re-run the failed check on X"));
    expect(created).toHaveLength(0);
  });

  it("refuses a rerun asked in the description, and through the children route", async () => {
    const res = await request(app(agentActor))
      .post(`/api/issues/${workId}/children`)
      .send({ title: "Unblock the release", description: "Please retry the release once the token is back.", assigneeUserId: boardUserId });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ field: "description", ownerRole: "Release Manager" });
  });

  it("refuses a rerun beyond character 20,000 of the description, and keeps a long legitimate hand-off", async () => {
    const logs = `${"x".repeat(20_001)}\n`;
    const refused = await request(app(agentActor))
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Unblock PR", description: `${logs}Please /retest`, assigneeUserId: boardUserId, status: "todo" });
    expect(refused.status, JSON.stringify(refused.body?.details)).toBe(422);
    expect(refused.body.details).toMatchObject({ code: "agent_handoff_ci_rerun_refused", field: "description", matchedText: "/retest" });

    const id = await agentIssue("Unblock PR #77");
    await db.update(issues).set({ description: `${logs}Please /retest` }).where(eq(issues.id, id));
    const reassigned = await request(app(agentActor))
      .patch(`/api/issues/${id}`)
      .send({ assigneeAgentId: null, assigneeUserId: boardUserId });
    expect(reassigned.status, JSON.stringify(reassigned.body?.details)).toBe(422);

    const legit = await request(app(agentActor))
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Approve the long deploy plan", description: `${logs}Press **Apply this plan** in the console.`, assigneeUserId: boardUserId, status: "todo" });
    expect(legit.status, JSON.stringify(legit.body?.error)).toBe(201);
  });

  it("refuses an agent reassigning a rerun to a user", async () => {
    const id = await agentIssue("Comment /retest on the containers PR #55");
    const res = await request(app(agentActor))
      .patch(`/api/issues/${id}`)
      .send({ assigneeAgentId: null, assigneeUserId: boardUserId });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ code: "agent_handoff_ci_rerun_refused", matchedText: "/retest" });
    const [row] = await db.select().from(issues).where(eq(issues.id, id));
    expect(row?.assigneeAgentId).toBe(agentId);
    expect(row?.assigneeUserId).toBeNull();
  });

  it("checks the title set in the same reassignment", async () => {
    const id = await agentIssue("Unblock PR #12");
    const res = await request(app(agentActor))
      .patch(`/api/issues/${id}`)
      .send({ title: "Rerun CI on PR #12", assigneeAgentId: null, assigneeUserId: boardUserId });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
  });

  it("lets an agent hand a legitimate board step to a user", async () => {
    const applied = await request(app(agentActor))
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Apply this plan", description: "Press **Apply this plan** on the plan check.", assigneeUserId: boardUserId, status: "todo" });
    expect(applied.status, JSON.stringify(applied.body)).toBe(201);
    expect(applied.body.assigneeUserId).toBe(boardUserId);

    const id = await agentIssue("Create key X and record its Secret Manager path here");
    const reassigned = await request(app(agentActor))
      .patch(`/api/issues/${id}`)
      .send({ assigneeAgentId: null, assigneeUserId: boardUserId });
    expect(reassigned.status, JSON.stringify(reassigned.body)).toBe(200);
    expect(reassigned.body.assigneeUserId).toBe(boardUserId);
  });

  it("does not affect board users", async () => {
    const created = await request(app(boardActor))
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Re-run the failed check on Y", assigneeUserId: boardUserId, status: "todo" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const id = await agentIssue("Comment /retest on PR #56");
    const reassigned = await request(app(boardActor))
      .patch(`/api/issues/${id}`)
      .send({ assigneeAgentId: null, assigneeUserId: boardUserId });
    expect(reassigned.status, JSON.stringify(reassigned.body)).toBe(200);
  });

  it("uses the instance pattern list: an empty list turns the guard off, null restores the defaults", async () => {
    const settings = instanceSettingsService(db);
    await settings.updateGeneral({ agentHandoffDenyPatterns: [] });
    try {
      const off = await request(app(agentActor))
        .post(`/api/companies/${companyId}/issues`)
        .send({ title: "Re-run the failed check on Z", assigneeUserId: boardUserId, status: "todo" });
      expect(off.status, JSON.stringify(off.body)).toBe(201);

      await settings.updateGeneral({ agentHandoffDenyPatterns: [String.raw`\bkick the build\b`] });
      const custom = await request(app(agentActor))
        .post(`/api/companies/${companyId}/issues`)
        .send({ title: "Kick the build on main", assigneeUserId: boardUserId, status: "todo" });
      expect(custom.status, JSON.stringify(custom.body)).toBe(422);
    } finally {
      await settings.updateGeneral({ agentHandoffDenyPatterns: null });
    }
    const [row] = await db.select({ general: instanceSettings.general }).from(instanceSettings);
    expect(row?.general).not.toHaveProperty("agentHandoffDenyPatterns");
    const restored = await request(app(agentActor))
      .post(`/api/companies/${companyId}/issues`)
      .send({ title: "Re-run the failed check on W", assigneeUserId: boardUserId, status: "todo" });
    expect(restored.status, JSON.stringify(restored.body)).toBe(422);
  });
});
