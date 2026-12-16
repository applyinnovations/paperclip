import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  createDb,
  externalObjectMentions,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueExecutionDecisions,
  issueWorkProducts,
  issues,
  pluginEntities,
  plugins,
  principalPermissionGrants,
} from "@paperclipai/db";
import type { IssueExecutionPolicy } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { heartbeatService } from "../services/heartbeat.js";
import {
  REVIEWED_SHA_RELAXED_ACTIVITY_ACTION,
  reviewedShaRelaxedStageIds,
} from "../services/reviewed-sha-relax.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

function policy(stages: Array<Partial<IssueExecutionPolicy["stages"][number]> & { id: string }>): IssueExecutionPolicy {
  return {
    mode: "normal",
    commentRequired: true,
    stages: stages.map((stage) => ({
      type: "review",
      approvalsNeeded: 1,
      participants: [{ id: "p1", type: "agent", agentId: "reviewer" }],
      ...stage,
    })) as IssueExecutionPolicy["stages"],
  };
}

describe("reviewedShaRelaxedStageIds", () => {
  const previous = policy([
    { id: "review", requireReviewedSha: true },
    { id: "approval", type: "approval", participants: [{ id: "p2", type: "user", userId: "u1" }] },
  ]);

  it("returns the stages whose requireReviewedSha goes off when nothing else changes", () => {
    const next = policy([
      { id: "review", participants: [{ id: "regenerated", type: "agent", agentId: "reviewer" }] },
      { id: "approval", type: "approval", participants: [{ id: "p2", type: "user", userId: "u1" }] },
    ]);
    expect(reviewedShaRelaxedStageIds(previous, next)).toEqual(["review"]);
  });

  it.each([
    { name: "nothing relaxed", next: previous },
    {
      name: "a participant swapped",
      next: policy([
        { id: "review", participants: [{ id: "p1", type: "agent", agentId: "someone-else" }] },
        { id: "approval", type: "approval", participants: [{ id: "p2", type: "user", userId: "u1" }] },
      ]),
    },
    {
      name: "stages reordered",
      next: policy([
        { id: "approval", type: "approval", participants: [{ id: "p2", type: "user", userId: "u1" }] },
        { id: "review" },
      ]),
    },
    { name: "a stage removed", next: policy([{ id: "review" }]) },
    {
      name: "a stage id changed",
      next: policy([
        { id: "review-2" },
        { id: "approval", type: "approval", participants: [{ id: "p2", type: "user", userId: "u1" }] },
      ]),
    },
    {
      name: "another stage gains requireReviewedSha",
      next: policy([
        { id: "review" },
        { id: "approval", type: "approval", participants: [{ id: "p2", type: "user", userId: "u1" }], requireReviewedSha: true },
      ]),
    },
  ])("returns null when $name", ({ next }) => {
    expect(reviewedShaRelaxedStageIds(previous, next)).toBeNull();
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres reviewed-SHA relax route tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const PR_URL = "https://github.com/example/repo/pull/298";

describeEmbeddedPostgres("manager relaxes requireReviewedSha (APP-3751)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-reviewed-sha-relax-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    await db.delete(issueExecutionDecisions);
    await db.delete(issueComments);
    await db.delete(externalObjectMentions);
    await db.delete(issueWorkProducts);
    await db.delete(plugins);
    await db.delete(heartbeatRunEvents);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(companyMemberships);
    await db.delete(principalPermissionGrants);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  /** CTO manages the implementer and the reviewer; a peer sits outside that chain. */
  async function seedCompany(prefix: string) {
    const companyId = randomUUID();
    const ctoAgentId = randomUUID();
    const implementerAgentId = randomUUID();
    const reviewerAgentId = randomUUID();
    const peerAgentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `${prefix} Company`,
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    const agent = (id: string, name: string, reportsTo: string | null) => ({
      id,
      companyId,
      name: `${prefix} ${name}`,
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
      reportsTo,
    });
    await db.insert(agents).values([agent(ctoAgentId, "CTO", null), agent(peerAgentId, "Peer", null)]);
    await db.insert(agents).values([
      agent(implementerAgentId, "Implementer", ctoAgentId),
      agent(reviewerAgentId, "Reviewer", ctoAgentId),
    ]);
    return { companyId, ctoAgentId, implementerAgentId, reviewerAgentId, peerAgentId };
  }

  type Seeded = Awaited<ReturnType<typeof seedCompany>>;

  /**
   * APP-3571's shape: the SHA-flagged review requested changes, so the issue
   * is back with the implementer; its text links a PR it does not own.
   */
  async function seedChangesRequested(seeded: Seeded, identifier: string) {
    const issueId = randomUUID();
    const stageId = randomUUID();
    const participantId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId: seeded.companyId,
      identifier,
      title: `Verify ${identifier}`,
      description: `Verify ${PR_URL} in production.`,
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: seeded.implementerAgentId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: participantId, type: "agent", agentId: seeded.reviewerAgentId }],
          requireReviewedSha: true,
        }],
      },
      executionState: {
        status: "changes_requested",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: seeded.reviewerAgentId },
        returnAssignee: { type: "agent", agentId: seeded.implementerAgentId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: "changes_requested",
      },
    });
    await db.insert(issueComments).values({
      companyId: seeded.companyId,
      issueId,
      authorAgentId: seeded.implementerAgentId,
      body: `Checked ${PR_URL} after the rollout.`,
    });
    return { issueId, stageId, participantId };
  }

  async function seedRun(companyId: string, agentId: string, issueId: string) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "running",
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
    });
    return runId;
  }

  function app(actor: Record<string, unknown>) {
    const testApp = express();
    testApp.use(express.json());
    testApp.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    testApp.use("/api", issueRoutes(db, {} as any));
    testApp.use(errorHandler);
    return testApp;
  }

  async function asAgent(companyId: string, agentId: string, issueId: string) {
    const runId = await seedRun(companyId, agentId, issueId);
    return request(app({ type: "agent", source: "agent_key", companyId, agentId, runId }));
  }

  function relaxedPolicy(seeded: Seeded, stageId: string, participantId: string, extra: Record<string, unknown> = {}) {
    return {
      mode: "normal",
      commentRequired: true,
      stages: [{
        id: stageId,
        type: "review",
        approvalsNeeded: 1,
        participants: [{ id: participantId, type: "agent", agentId: seeded.reviewerAgentId }],
        ...extra,
      }],
    };
  }

  async function loadIssue(issueId: string) {
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    return issue!;
  }

  /** Let the runs a handoff woke settle, then release the issue for the next actor's run. */
  async function settleRuns(issueId: string) {
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.status, "running"));
    await db.update(issues).set({ executionRunId: null, checkoutRunId: null }).where(eq(issues.id, issueId));
  }

  async function relaxActivities(issueId: string) {
    return db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, REVIEWED_SHA_RELAXED_ACTIVITY_ACTION)));
  }

  it("lets a manager relax the stage, records why, keeps the execution state, and the reviewer then approves without Reviewed-SHA", async () => {
    const seeded = await seedCompany("RSA");
    const { issueId, stageId, participantId } = await seedChangesRequested(seeded, "RSA-1");
    const before = await loadIssue(issueId);

    const cto = await asAgent(seeded.companyId, seeded.ctoAgentId, issueId);
    const relax = await cto.patch(`/api/issues/${issueId}`).send({
      executionPolicy: relaxedPolicy(seeded, stageId, participantId),
      comment: "This issue verifies a PR it does not own; there is no commit of its own to name.",
    });
    expect(relax.status, JSON.stringify(relax.body)).toBe(200);

    const relaxed = await loadIssue(issueId);
    expect((relaxed.executionPolicy as unknown as IssueExecutionPolicy).stages).toEqual([
      expect.not.objectContaining({ requireReviewedSha: true }),
    ]);
    expect((relaxed.executionPolicy as unknown as IssueExecutionPolicy).stages[0]).toMatchObject({ id: stageId, type: "review" });
    expect(relaxed.status).toBe(before.status);
    expect(relaxed.assigneeAgentId).toBe(seeded.implementerAgentId);
    expect(relaxed.executionState).toMatchObject({
      status: "changes_requested",
      currentStageId: stageId,
      returnAssignee: { type: "agent", agentId: seeded.implementerAgentId },
    });

    const activities = await relaxActivities(issueId);
    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({
      actorType: "agent",
      agentId: seeded.ctoAgentId,
      details: expect.objectContaining({
        stageIds: [stageId],
        reason: "This issue verifies a PR it does not own; there is no commit of its own to name.",
      }),
    });

    // The relax comment woke the implementer; let that run settle and release
    // the issue. Then the implementer resubmits and the reviewer approves
    // without a Reviewed-SHA.
    await settleRuns(issueId);
    const implementer = await asAgent(seeded.companyId, seeded.implementerAgentId, issueId);
    const resubmit = await implementer.patch(`/api/issues/${issueId}`).send({
      status: "done",
      comment: "Verified again.",
    });
    expect(resubmit.status, JSON.stringify(resubmit.body)).toBe(200);
    expect(await loadIssue(issueId)).toMatchObject({ status: "in_review", assigneeAgentId: seeded.reviewerAgentId });

    await settleRuns(issueId);
    const reviewer = await asAgent(seeded.companyId, seeded.reviewerAgentId, issueId);
    const approve = await reviewer.patch(`/api/issues/${issueId}`).send({
      decision: "approve",
      comment: "Verification evidence checks out.",
    });
    expect(approve.status, JSON.stringify(approve.body)).toBe(200);
    expect(await loadIssue(issueId)).toMatchObject({ status: "done" });
    const decisions = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toEqual([expect.objectContaining({ stageId, outcome: "approved" })]);
  });

  it.each([
    { name: "the assignee", actor: "implementerAgentId" as const, state: "changes_requested" as const },
    { name: "an implementer (the return assignee)", actor: "implementerAgentId" as const, state: "in_review" as const },
    { name: "the stage participant", actor: "reviewerAgentId" as const, state: "in_review" as const },
    { name: "an agent outside the chain of command", actor: "peerAgentId" as const, state: "in_review" as const },
  ])("refuses $name with reviewed_sha_relax_not_manager", async ({ actor, state }) => {
    const seeded = await seedCompany("RSN");
    const { issueId, stageId, participantId } = await seedChangesRequested(seeded, "RSN-1");
    if (state === "in_review") {
      await db.update(issues).set({
        status: "in_review",
        assigneeAgentId: seeded.reviewerAgentId,
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: seeded.reviewerAgentId },
          returnAssignee: { type: "agent", agentId: seeded.implementerAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      }).where(eq(issues.id, issueId));
    }
    const client = await asAgent(seeded.companyId, seeded[actor], issueId);
    const res = await client.patch(`/api/issues/${issueId}`).send({
      executionPolicy: relaxedPolicy(seeded, stageId, participantId),
      comment: "Not a PR build.",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ code: "reviewed_sha_relax_not_manager", stageIds: [stageId] });
    expect((await loadIssue(issueId)).executionPolicy).toMatchObject({ stages: [{ requireReviewedSha: true }] });
    expect(await relaxActivities(issueId)).toHaveLength(0);
  });

  it("refuses a manager who implemented the issue and then reassigned it to a subordinate", async () => {
    const seeded = await seedCompany("RSF");
    const { issueId, stageId, participantId } = await seedChangesRequested(seeded, "RSF-1");
    const stored = await loadIssue(issueId);
    // The CTO built the work first, then handed the issue down through the
    // real route, so the reassignment is recorded the way production records it.
    await db.update(issues).set({
      assigneeAgentId: seeded.ctoAgentId,
      executionPolicy: null,
      executionState: null,
    }).where(eq(issues.id, issueId));
    await db.insert(principalPermissionGrants).values({
      companyId: seeded.companyId,
      principalType: "agent",
      principalId: seeded.ctoAgentId,
      permissionKey: "tasks:assign",
    });
    const ctoAsImplementer = await asAgent(seeded.companyId, seeded.ctoAgentId, issueId);
    const reassign = await ctoAsImplementer.patch(`/api/issues/${issueId}`).send({
      assigneeAgentId: seeded.implementerAgentId,
    });
    expect(reassign.status, JSON.stringify(reassign.body)).toBe(200);
    await settleRuns(issueId);
    await db.update(issues).set({
      assigneeAgentId: seeded.implementerAgentId,
      executionPolicy: stored.executionPolicy,
      executionState: stored.executionState,
    }).where(eq(issues.id, issueId));

    const cto = await asAgent(seeded.companyId, seeded.ctoAgentId, issueId);
    const res = await cto.patch(`/api/issues/${issueId}`).send({
      executionPolicy: relaxedPolicy(seeded, stageId, participantId),
      comment: "Not a PR build.",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ code: "reviewed_sha_relax_not_manager", stageIds: [stageId] });
    expect((await loadIssue(issueId)).executionPolicy).toMatchObject({ stages: [{ requireReviewedSha: true }] });
    expect(await relaxActivities(issueId)).toHaveLength(0);
  });

  it("refuses a manager whose run created a work product on the issue", async () => {
    const seeded = await seedCompany("RSW");
    const { issueId, stageId, participantId } = await seedChangesRequested(seeded, "RSW-1");
    const ctoBuildRunId = await seedRun(seeded.companyId, seeded.ctoAgentId, issueId);
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, ctoBuildRunId));
    await db.insert(issueWorkProducts).values({
      companyId: seeded.companyId,
      issueId,
      type: "artifact",
      provider: "paperclip",
      title: "Verification notes",
      status: "active",
      createdByRunId: ctoBuildRunId,
    });

    const cto = await asAgent(seeded.companyId, seeded.ctoAgentId, issueId);
    const res = await cto.patch(`/api/issues/${issueId}`).send({
      executionPolicy: relaxedPolicy(seeded, stageId, participantId),
      comment: "Not a PR build.",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ code: "reviewed_sha_relax_not_manager", stageIds: [stageId] });
    expect((await loadIssue(issueId)).executionPolicy).toMatchObject({ stages: [{ requireReviewedSha: true }] });
    expect(await relaxActivities(issueId)).toHaveLength(0);
  });

  it("refuses a relax without a reason with reviewed_sha_relax_reason_required", async () => {
    const seeded = await seedCompany("RSR");
    const { issueId, stageId, participantId } = await seedChangesRequested(seeded, "RSR-1");
    const cto = await asAgent(seeded.companyId, seeded.ctoAgentId, issueId);
    const res = await cto.patch(`/api/issues/${issueId}`).send({
      executionPolicy: relaxedPolicy(seeded, stageId, participantId),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ code: "reviewed_sha_relax_reason_required" });
    expect((await loadIssue(issueId)).executionPolicy).toMatchObject({ stages: [{ requireReviewedSha: true }] });
  });

  it.each([
    {
      name: "a pull_request work product",
      seed: async (companyId: string, issueId: string) => {
        await db.insert(issueWorkProducts).values({
          companyId,
          issueId,
          type: "pull_request",
          provider: "github",
          title: "example/repo#298",
          url: PR_URL,
          status: "open",
        });
      },
    },
    {
      name: "an issue-scoped plugin entity with a PR URL",
      seed: async (companyId: string, issueId: string) => {
        const pluginId = randomUUID();
        await db.insert(plugins).values({
          id: pluginId,
          pluginKey: "test.github",
          packageName: "@test/github",
          version: "1.0.0",
          manifestJson: {
            id: "test.github",
            apiVersion: 1,
            version: "1.0.0",
            displayName: "GitHub",
            description: "Links issues to pull requests",
            author: "Test",
            categories: ["connector"],
            capabilities: [],
            entrypoints: { worker: "worker.js" },
          },
        });
        await db.insert(pluginEntities).values({
          pluginId,
          companyId,
          scopeKind: "issue",
          scopeId: issueId,
          entityType: "link",
          externalId: PR_URL,
        });
      },
    },
    {
      name: "a plugin-sourced pull request mention",
      seed: async (companyId: string, issueId: string) => {
        await db.insert(externalObjectMentions).values({
          companyId,
          sourceIssueId: issueId,
          sourceKind: "plugin",
          providerKey: "github",
          objectType: "pull_request",
          sanitizedDisplayUrl: PR_URL,
        });
      },
    },
  ])("refuses an issue that owns a PR through $name with reviewed_sha_relax_pr_owned", async ({ seed }) => {
    const seeded = await seedCompany("RSP");
    const { issueId, stageId, participantId } = await seedChangesRequested(seeded, "RSP-1");
    await seed(seeded.companyId, issueId);
    const cto = await asAgent(seeded.companyId, seeded.ctoAgentId, issueId);
    const res = await cto.patch(`/api/issues/${issueId}`).send({
      executionPolicy: relaxedPolicy(seeded, stageId, participantId),
      comment: "Not a PR build.",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ code: "reviewed_sha_relax_pr_owned", pullRequests: [PR_URL] });
    expect(await relaxActivities(issueId)).toHaveLength(0);
    expect((await loadIssue(issueId)).executionPolicy).toMatchObject({ stages: [{ requireReviewedSha: true }] });
  });

  it("does not count a PR mention derived from the issue's text as ownership", async () => {
    const seeded = await seedCompany("RST");
    const { issueId, stageId, participantId } = await seedChangesRequested(seeded, "RST-1");
    await db.insert(externalObjectMentions).values({
      companyId: seeded.companyId,
      sourceIssueId: issueId,
      sourceKind: "description",
      providerKey: "github",
      objectType: "pull_request",
      sanitizedDisplayUrl: PR_URL,
    });
    const cto = await asAgent(seeded.companyId, seeded.ctoAgentId, issueId);
    const res = await cto.patch(`/api/issues/${issueId}`).send({
      executionPolicy: relaxedPolicy(seeded, stageId, participantId),
      comment: "The description names the PR under verification; this issue owns none.",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await relaxActivities(issueId)).toHaveLength(1);
  });

  it.each([
    {
      name: "a participant change",
      next: (seeded: Seeded, stageId: string) => ({
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: stageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ type: "agent", agentId: seeded.peerAgentId }],
        }],
      }),
    },
    {
      name: "an added stage",
      next: (seeded: Seeded, stageId: string, participantId: string) => ({
        ...relaxedPolicy(seeded, stageId, participantId),
        stages: [
          ...relaxedPolicy(seeded, stageId, participantId).stages,
          { id: randomUUID(), type: "approval", approvalsNeeded: 1, participants: [{ type: "agent", agentId: seeded.ctoAgentId }] },
        ],
      }),
    },
  ])("still protects the stage against $name with execution_policy_stages_protected", async ({ next }) => {
    const seeded = await seedCompany("RSX");
    const { issueId, stageId, participantId } = await seedChangesRequested(seeded, "RSX-1");
    const cto = await asAgent(seeded.companyId, seeded.ctoAgentId, issueId);
    const res = await cto.patch(`/api/issues/${issueId}`).send({
      executionPolicy: next(seeded, stageId, participantId),
      comment: "Not a PR build.",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ code: "execution_policy_stages_protected" });
    expect((await loadIssue(issueId)).executionPolicy).toMatchObject({ stages: [{ id: stageId, requireReviewedSha: true }] });
    expect(await relaxActivities(issueId)).toHaveLength(0);
  });

  it.each([
    {
      name: "a replaced stage id",
      next: (seeded: Seeded, participantId: string) => relaxedPolicy(seeded, randomUUID(), participantId),
    },
    { name: "a removed policy", next: () => null },
  ])("blocks $name with execution_stage_removal_locked", async ({ next }) => {
    const seeded = await seedCompany("RSL");
    const { issueId, participantId } = await seedChangesRequested(seeded, "RSL-1");
    const originalPolicy = (await loadIssue(issueId)).executionPolicy;
    const cto = await asAgent(seeded.companyId, seeded.ctoAgentId, issueId);
    const res = await cto.patch(`/api/issues/${issueId}`).send({
      executionPolicy: next(seeded, participantId),
      comment: "Not a PR build.",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.code).toBe("execution_stage_removal_locked");
    expect((await loadIssue(issueId)).executionPolicy).toEqual(originalPolicy);
    expect(await relaxActivities(issueId)).toHaveLength(0);
  });
});
