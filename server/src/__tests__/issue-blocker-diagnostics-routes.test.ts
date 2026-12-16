import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  issueRecoveryActions,
  issueRelations,
  issues,
  projects,
  workspaceOperations,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { uniqueIssuePrefix } from "./helpers/issue-prefix.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres blocker diagnostic route tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

type Db = ReturnType<typeof createDb>;
type CompanyRow = typeof companies.$inferSelect;
type AgentRow = typeof agents.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;
type IssueRow = typeof issues.$inferSelect;

function createApp(db: Db, actor: Express.Request["actor"]) {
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

function boardActor(company: CompanyRow): Express.Request["actor"] {
  return {
    type: "board",
    userId: "board-user",
    companyIds: [company.id],
    memberships: [{ companyId: company.id, membershipRole: "operator", status: "active" }],
    isInstanceAdmin: true,
    source: "local_implicit",
  };
}

function agentActor(company: CompanyRow, agent: AgentRow, runId: string): Express.Request["actor"] {
  return {
    type: "agent",
    agentId: agent.id,
    companyId: company.id,
    runId,
    source: "agent_jwt",
  };
}

async function seedCompany(db: Db, label = "Diagnostics") {
  const nonce = randomUUID().slice(0, 8);
  const [company] = await db.insert(companies).values({
    name: `${label} ${nonce}`,
    issuePrefix: uniqueIssuePrefix("DG"),
    defaultResponsibleUserId: "board-user",
  }).returning();
  return company!;
}

async function seedAgent(db: Db, companyId: string, permissions: Record<string, unknown> = {}) {
  const [agent] = await db.insert(agents).values({
    companyId,
    name: `Agent ${randomUUID().slice(0, 6)}`,
    role: "engineer",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
    permissions,
  }).returning();
  return agent!;
}

async function seedProject(db: Db, companyId: string, name: string) {
  const [project] = await db.insert(projects).values({
    companyId,
    name,
    status: "in_progress",
  }).returning();
  return project!;
}

async function seedIssue(
  db: Db,
  input: {
    companyId: string;
    projectId?: string | null;
    title: string;
    status?: string;
    assigneeAgentId?: string | null;
    parentId?: string | null;
  },
) {
  const [issue] = await db.insert(issues).values({
    companyId: input.companyId,
    projectId: input.projectId ?? null,
    parentId: input.parentId ?? null,
    title: input.title,
    status: input.status ?? "todo",
    priority: "medium",
    assigneeAgentId: input.assigneeAgentId ?? null,
    responsibleUserId: "board-user",
  }).returning();
  return issue!;
}

async function blockIssue(db: Db, companyId: string, blockerIssueId: string, blockedIssueId: string) {
  await db.insert(issueRelations).values({
    companyId,
    issueId: blockerIssueId,
    relatedIssueId: blockedIssueId,
    type: "blocks",
  });
}

/**
 * An active execution recovery hold the agent cannot leave `blocked` past
 * (`assertAgentMayLeaveBlocked` answers 409): a failed native run with an
 * active watchdog recovery action that has no automatic continuation.
 */
async function seedExecutionRecoveryHold(db: Db, companyId: string, agentId: string, issueId: string) {
  const runId = randomUUID();
  await db.insert(heartbeatRuns).values({
    id: runId,
    companyId,
    agentId,
    issueId,
    scopeKind: "issue",
    status: "failed",
    runtimeMode: "native",
    finishedAt: new Date(Date.now() - 60_000),
    contextSnapshot: { issueId },
  });
  const [action] = await db.insert(issueRecoveryActions).values({
    companyId,
    sourceIssueId: issueId,
    kind: "active_run_watchdog",
    status: "active",
    cause: "native_restart_recovery_blocked",
    fingerprint: runId,
    nextAction: "Inspect the interrupted run before continuing.",
    evidence: { runId },
  }).returning();
  return action!;
}

/** A done blocker whose execution workspace has not recorded workspace_finalize. */
async function seedPendingFinalizeBlocker(db: Db, input: { companyId: string; projectId: string; title: string }) {
  const [workspace] = await db.insert(executionWorkspaces).values({
    companyId: input.companyId,
    projectId: input.projectId,
    mode: "shared_workspace",
    strategyType: "project_primary",
    name: "Blocker workspace",
    status: "active",
    providerType: "local_fs",
  }).returning();
  const [blocker] = await db.insert(issues).values({
    companyId: input.companyId,
    projectId: input.projectId,
    title: input.title,
    status: "done",
    priority: "medium",
    responsibleUserId: "board-user",
    executionWorkspaceId: workspace!.id,
  }).returning();
  await db.insert(workspaceOperations).values({
    companyId: input.companyId,
    executionWorkspaceId: workspace!.id,
    issueId: blocker!.id,
    phase: "worktree_prepare",
    status: "succeeded",
    startedAt: new Date(Date.now() - 60_000),
  });
  return blocker!;
}

async function attachLowTrustRun(db: Db, fixture: {
  company: CompanyRow;
  agent: AgentRow;
  allowedProject: ProjectRow;
  root: IssueRow;
  visibleBlocker: IssueRow;
}) {
  const executionPolicy = {
    authorizationPolicy: {
      trustBoundary: {
        mode: LOW_TRUST_REVIEW_PRESET,
        companyId: fixture.company.id,
        projectIds: [fixture.allowedProject.id],
        rootIssueId: fixture.root.id,
        issueIds: [fixture.root.id, fixture.visibleBlocker.id],
        allowedAgentIds: [],
      },
    },
  };
  await db.update(agents).set({
    permissions: {
      trustPreset: LOW_TRUST_REVIEW_PRESET,
      authorizationPolicy: executionPolicy.authorizationPolicy,
    },
  }).where(eq(agents.id, fixture.agent.id));
  fixture.agent.permissions = {
    trustPreset: LOW_TRUST_REVIEW_PRESET,
    authorizationPolicy: executionPolicy.authorizationPolicy,
  };

  const [run] = await db.insert(heartbeatRuns).values({
    companyId: fixture.company.id,
    agentId: fixture.agent.id,
    status: "running",
    contextSnapshot: {
      issueId: fixture.root.id,
      executionPolicy,
    },
  }).returning();
  await db.update(issues).set({
    assigneeAgentId: fixture.agent.id,
    checkoutRunId: run!.id,
    executionRunId: run!.id,
    executionPolicy,
  }).where(eq(issues.id, fixture.root.id));
  return run!;
}

describeEmbeddedPostgres("issue blocker diagnostics route", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-blocker-diagnostics-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueRecoveryActions);
    await db.delete(workspaceOperations);
    await db.delete(issueRelations);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(agents);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("returns stale-blocker diagnosis and anomaly flags for a done blocker on a blocked issue", async () => {
    const company = await seedCompany(db);
    const agent = await seedAgent(db, company.id);
    const project = await seedProject(db, company.id, "Core");
    const root = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Ship root",
      status: "blocked",
      assigneeAgentId: agent.id,
    });
    const blocker = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Finished blocker",
      status: "done",
    });
    await blockIssue(db, company.id, blocker.id, root.id);

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${root.id}/diagnostics/blockers`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      diagnosis: expect.stringContaining("stale blocker hold"),
      readiness: {
        allBlockersDone: true,
        isDependencyReady: true,
        unresolvedBlockerCount: 0,
        pendingFinalizeBlockerCount: 0,
      },
      omittedUnauthorizedBlockerCount: 0,
      truncated: false,
    });
    expect(res.body.executionRecoveryHold).toBeNull();
    expect(res.body.blockers).toHaveLength(1);
    expect(res.body.blockers[0]).toMatchObject({
      id: blocker.id,
      status: "done",
      isDependencyReady: true,
      flags: ["done_but_blocking"],
    });
  });

  it("does not flag done_but_blocking on a mixed open and done blocker set", async () => {
    const company = await seedCompany(db);
    const project = await seedProject(db, company.id, "Core");
    const root = await seedIssue(db, { companyId: company.id, projectId: project.id, title: "Mixed root", status: "blocked" });
    const doneBlocker = await seedIssue(db, { companyId: company.id, projectId: project.id, title: "Done sibling", status: "done" });
    const openBlocker = await seedIssue(db, { companyId: company.id, projectId: project.id, title: "Open sibling", status: "in_progress" });
    await blockIssue(db, company.id, doneBlocker.id, root.id);
    await blockIssue(db, company.id, openBlocker.id, root.id);

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${root.id}/diagnostics/blockers`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.readiness).toMatchObject({ isDependencyReady: false, unresolvedBlockerCount: 1 });
    expect(res.body.diagnosis).toContain("Open sibling, which is in_progress");
    expect(res.body.diagnosis).not.toContain("stale blocker hold");
    expect(res.body.executionRecoveryHold).toBeNull();
    const byId = new Map(res.body.blockers.map((blocker: { id: string }) => [blocker.id, blocker]));
    expect(byId.get(doneBlocker.id)).toMatchObject({ isUnresolved: false, isDependencyReady: true, flags: [] });
    expect(byId.get(openBlocker.id)).toMatchObject({ isUnresolved: true, isDependencyReady: false, flags: [] });
  });

  it("reports workspace_finalize_pending without done_but_blocking while a done blocker is finalizing", async () => {
    const company = await seedCompany(db);
    const project = await seedProject(db, company.id, "Core");
    const root = await seedIssue(db, { companyId: company.id, projectId: project.id, title: "Finalize root", status: "blocked" });
    const finalizing = await seedPendingFinalizeBlocker(db, { companyId: company.id, projectId: project.id, title: "Finalizing blocker" });
    const doneBlocker = await seedIssue(db, { companyId: company.id, projectId: project.id, title: "Finalized blocker", status: "done" });
    await blockIssue(db, company.id, finalizing.id, root.id);
    await blockIssue(db, company.id, doneBlocker.id, root.id);

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${root.id}/diagnostics/blockers`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.readiness).toMatchObject({ isDependencyReady: false, pendingFinalizeBlockerCount: 1 });
    expect(res.body.diagnosis).toContain("finish workspace finalization");
    const byId = new Map(res.body.blockers.map((blocker: { id: string }) => [blocker.id, blocker]));
    expect(byId.get(finalizing.id)).toMatchObject({
      status: "done",
      isPendingFinalize: true,
      isDependencyReady: false,
      flags: ["workspace_finalize_pending"],
    });
    expect(byId.get(doneBlocker.id)).toMatchObject({ isPendingFinalize: false, flags: [] });
  });

  it("flags a cancelled blocker without a false done_but_blocking on its done siblings", async () => {
    const company = await seedCompany(db);
    const project = await seedProject(db, company.id, "Core");
    const root = await seedIssue(db, { companyId: company.id, projectId: project.id, title: "Cancelled root", status: "blocked" });
    const doneBlocker = await seedIssue(db, { companyId: company.id, projectId: project.id, title: "Done sibling", status: "done" });
    const cancelledBlocker = await seedIssue(db, { companyId: company.id, projectId: project.id, title: "Cancelled sibling", status: "cancelled" });
    await blockIssue(db, company.id, doneBlocker.id, root.id);
    await blockIssue(db, company.id, cancelledBlocker.id, root.id);

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${root.id}/diagnostics/blockers`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.readiness).toMatchObject({ isDependencyReady: false });
    expect(res.body.diagnosis).toContain("which is cancelled");
    const byId = new Map(res.body.blockers.map((blocker: { id: string }) => [blocker.id, blocker]));
    expect(byId.get(cancelledBlocker.id)).toMatchObject({ flags: ["cancelled_blocker_in_set"] });
    expect(byId.get(doneBlocker.id)).toMatchObject({ flags: [] });
  });

  it("surfaces an active execution recovery hold instead of done_but_blocking on an all-done blocked issue", async () => {
    const company = await seedCompany(db);
    const agent = await seedAgent(db, company.id);
    const project = await seedProject(db, company.id, "Core");
    const root = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Recovery held root",
      status: "blocked",
      assigneeAgentId: agent.id,
    });
    const doneBlocker = await seedIssue(db, { companyId: company.id, projectId: project.id, title: "Done blocker", status: "done" });
    await blockIssue(db, company.id, doneBlocker.id, root.id);
    const action = await seedExecutionRecoveryHold(db, company.id, agent.id, root.id);

    const app = createApp(db, boardActor(company));
    const res = await request(app).get(`/api/issues/${root.id}/diagnostics/blockers`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.readiness).toMatchObject({ allBlockersDone: true, isDependencyReady: true });
    expect(res.body.executionRecoveryHold).toEqual({
      recoveryActionId: action.id,
      cause: "native_restart_recovery_blocked",
      nextAction: expect.any(String),
    });
    expect(res.body.blockers[0]).toMatchObject({ id: doneBlocker.id, isDependencyReady: true, flags: [] });
    expect(res.body.diagnosis).toContain("active execution recovery hold (native_restart_recovery_blocked)");
    expect(res.body.diagnosis).toContain("not a stale blocker hold");

    const wakes = await request(app).get(`/api/issues/${root.id}/diagnostics/wakes`);
    expect(wakes.status, JSON.stringify(wakes.body)).toBe(200);
    expect(wakes.body.diagnosis).toContain("active execution recovery hold");
    expect(wakes.body.diagnosis).not.toContain("likely a stale blocker hold");

    const subtree = await request(app).get(`/api/issues/${root.id}/diagnostics/subtree`);
    expect(subtree.status, JSON.stringify(subtree.body)).toBe(200);
    const rootNode = subtree.body.nodes.find((node: { issue: { id: string } }) => node.issue.id === root.id);
    expect(rootNode).toMatchObject({
      executionRecoveryHold: { recoveryActionId: action.id },
      blockers: [expect.objectContaining({ id: doneBlocker.id, flags: [] })],
    });

    // The hold is the gate the diagnostics describe: the assignee agent cannot
    // move the all-done issue out of blocked until the hold is released.
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id,
      agentId: agent.id,
      status: "running",
      contextSnapshot: { issueId: root.id },
    }).returning();
    const leave = await request(createApp(db, agentActor(company, agent, run!.id)))
      .patch(`/api/issues/${root.id}`)
      .send({ status: "todo" });
    expect(leave.status, JSON.stringify(leave.body)).toBe(409);
    expect(leave.body.details).toMatchObject({ recoveryActionId: action.id });
  });

  it("keeps the stale-hold diagnosis on an all-done blocked issue once its recovery hold is resolved", async () => {
    const company = await seedCompany(db);
    const agent = await seedAgent(db, company.id);
    const project = await seedProject(db, company.id, "Core");
    const root = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Released root",
      status: "blocked",
      assigneeAgentId: agent.id,
    });
    const doneBlocker = await seedIssue(db, { companyId: company.id, projectId: project.id, title: "Done blocker", status: "done" });
    await blockIssue(db, company.id, doneBlocker.id, root.id);
    const action = await seedExecutionRecoveryHold(db, company.id, agent.id, root.id);
    await db.update(issueRecoveryActions)
      .set({ status: "resolved", outcome: "blocked", resolvedAt: new Date() })
      .where(eq(issueRecoveryActions.id, action.id));

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${root.id}/diagnostics/blockers`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.executionRecoveryHold).toBeNull();
    expect(res.body.diagnosis).toContain("stale blocker hold");
    expect(res.body.blockers[0]).toMatchObject({ id: doneBlocker.id, flags: ["done_but_blocking"] });
  });

  it("does not flag done_but_blocking when part of the blocker set is outside the actor's authorization boundary", async () => {
    const company = await seedCompany(db);
    const agent = await seedAgent(db, company.id);
    const allowedProject = await seedProject(db, company.id, "Allowed");
    const hiddenProject = await seedProject(db, company.id, "Hidden");
    const root = await seedIssue(db, { companyId: company.id, projectId: allowedProject.id, title: "Scoped root", status: "blocked" });
    const visibleBlocker = await seedIssue(db, { companyId: company.id, projectId: allowedProject.id, title: "Visible done", status: "done" });
    const hiddenBlocker = await seedIssue(db, { companyId: company.id, projectId: hiddenProject.id, title: "Hidden done", status: "done" });
    await blockIssue(db, company.id, visibleBlocker.id, root.id);
    await blockIssue(db, company.id, hiddenBlocker.id, root.id);
    const run = await attachLowTrustRun(db, { company, agent, allowedProject, root, visibleBlocker });

    const res = await request(createApp(db, agentActor(company, agent, run.id)))
      .get(`/api/issues/${root.id}/diagnostics/blockers`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.omittedUnauthorizedBlockerCount).toBe(1);
    expect(res.body.blockers).toEqual([expect.objectContaining({ id: visibleBlocker.id, flags: [] })]);
  });

  it("returns null diagnosis for an unblocked issue with no blocker relations", async () => {
    const company = await seedCompany(db);
    const project = await seedProject(db, company.id, "Core");
    const issue = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Ready work",
      status: "todo",
    });

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${issue.id}/diagnostics/blockers`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.diagnosis).toBeNull();
    expect(res.body.blockers).toEqual([]);
    expect(res.body.readiness).toMatchObject({
      allBlockersDone: true,
      isDependencyReady: true,
      unresolvedBlockerCount: 0,
      pendingFinalizeBlockerCount: 0,
    });
  });

  it("omits unauthorized blocker nodes and derives diagnosis only from visible data", async () => {
    const company = await seedCompany(db);
    const agent = await seedAgent(db, company.id);
    const allowedProject = await seedProject(db, company.id, "Allowed");
    const hiddenProject = await seedProject(db, company.id, "Hidden");
    const hiddenMarker = `HIDDEN-BLOCKER-${randomUUID()}`;
    const root = await seedIssue(db, {
      companyId: company.id,
      projectId: allowedProject.id,
      title: "Scoped root",
      status: "blocked",
    });
    const visibleBlocker = await seedIssue(db, {
      companyId: company.id,
      projectId: allowedProject.id,
      title: "Visible blocker",
      status: "in_progress",
    });
    const hiddenBlocker = await seedIssue(db, {
      companyId: company.id,
      projectId: hiddenProject.id,
      title: hiddenMarker,
      status: "cancelled",
    });
    await blockIssue(db, company.id, visibleBlocker.id, root.id);
    await blockIssue(db, company.id, hiddenBlocker.id, root.id);
    const run = await attachLowTrustRun(db, { company, agent, allowedProject, root, visibleBlocker });

    const res = await request(createApp(db, agentActor(company, agent, run.id)))
      .get(`/api/issues/${root.id}/diagnostics/blockers`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.blockers).toHaveLength(1);
    expect(res.body.blockers[0]).toMatchObject({
      id: visibleBlocker.id,
      status: "in_progress",
      isUnresolved: true,
    });
    expect(res.body.readiness).toBeNull();
    expect(res.body.omittedUnauthorizedBlockerCount).toBe(1);
    expect(res.body.diagnosis).toContain("authorization boundary");
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(hiddenBlocker.id);
    expect(serialized).not.toContain(hiddenMarker);
    expect(serialized).not.toContain("cancelled");
    expect(serialized).not.toContain("payload");
    expect(serialized).not.toContain("details");
    expect(serialized).not.toContain("triggerDetail");
    expect(serialized).not.toContain("error");
  });

  it("denies cross-company issue reads", async () => {
    const companyA = await seedCompany(db, "Company A");
    const companyB = await seedCompany(db, "Company B");
    const agentB = await seedAgent(db, companyB.id);
    const projectA = await seedProject(db, companyA.id, "A");
    const issueA = await seedIssue(db, {
      companyId: companyA.id,
      projectId: projectA.id,
      title: "Company A issue",
      status: "blocked",
    });
    const [runB] = await db.insert(heartbeatRuns).values({
      companyId: companyB.id,
      agentId: agentB.id,
      status: "running",
      contextSnapshot: { issueId: issueA.id },
    }).returning();

    const res = await request(createApp(db, agentActor(companyB, agentB, runB!.id)))
      .get(`/api/issues/${issueA.id}/diagnostics/blockers`);

    // Uniform 404 so cross-tenant ids are indistinguishable from missing ones.
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body.error).toBe("Issue not found");
  });

  it("caps blocker output and withholds readiness when truncated", async () => {
    const company = await seedCompany(db);
    const project = await seedProject(db, company.id, "Core");
    const root = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Wide blocked issue",
      status: "blocked",
    });
    const blockerRows = [];
    for (let index = 0; index < 101; index += 1) {
      blockerRows.push({
        companyId: company.id,
        projectId: project.id,
        title: `Blocker ${String(index).padStart(3, "0")}`,
        status: "done",
        priority: "medium",
        responsibleUserId: "board-user",
      });
    }
    const insertedBlockers = await db.insert(issues).values(blockerRows).returning();
    await db.insert(issueRelations).values(insertedBlockers.map((blocker) => ({
      companyId: company.id,
      issueId: blocker.id,
      relatedIssueId: root.id,
      type: "blocks" as const,
    })));

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${root.id}/diagnostics/blockers`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.blockers).toHaveLength(100);
    expect(res.body.truncated).toBe(true);
    expect(res.body.readiness).toBeNull();
    expect(res.body.omittedUnauthorizedBlockerCount).toBeNull();
    expect(res.body.diagnosis).toContain("truncated at 100 blockers");
    expect(res.body.caps).toEqual({ maxBlockers: 100 });
  });
});
