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
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueExecutionDecisions,
  issueWorkProducts,
  issues,
  projects,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { heartbeatService } from "../services/heartbeat.js";
import { issueService } from "../services/issues.js";
import { projectService } from "../services/projects.js";
import { EXECUTION_POLICY_STAGE_WAIVED_ACTION } from "../services/execution-policy-stage-waiver.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) {
  console.warn(`Skipping execution policy stage waiver tests on this host: ${support.reason ?? "unsupported environment"}`);
}

const OTHER_REPO_PR = "https://github.com/example/deployments/pull/836";

type Stage = { id: string; type: string; requireReviewedSha?: boolean };

/**
 * APP-3779: the CTO may drop an unsatisfied SHA-flagged review stage on an
 * issue with no pull request, with a recorded reason. Reproduces APP-2339: an
 * agent-created ops child inherits the project's SHA review stage and a
 * comment links another repository's PR, so the no-PR waiver can't apply.
 */
(support.supported ? describe : describe.skip)("CTO waiver of a SHA-flagged review stage (APP-3779)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-stage-waiver-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    await db.delete(issueExecutionDecisions);
    await db.delete(issueComments);
    await db.delete(issueWorkProducts);
    await db.delete(heartbeatRunEvents);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed(extraStages: Array<Record<string, unknown>> = []) {
    const companyId = randomUUID();
    const engineerId = randomUUID();
    const reviewerId = randomUUID();
    const ctoId = randomUUID();
    const prefix = `W${companyId.slice(0, 5).toUpperCase().replace(/[^A-Z]/g, "X")}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Waiver fixture",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values(
      [
        [engineerId, "Engineer", "engineer"],
        [reviewerId, "Code Reviewer", "engineer"],
        [ctoId, "CTO", "cto"],
      ].map(([id, name, role]) => ({
        id: id!,
        companyId,
        name: name!,
        role: role!,
        status: "idle" as const,
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })),
    );
    const project = await projectService(db).create(companyId, {
      name: "Deployments",
      executionWorkspacePolicy: {
        enabled: false,
        defaultIssueExecutionPolicy: {
          stages: [
            { type: "review", requireReviewedSha: true, participants: [{ type: "agent", agentId: reviewerId }] },
            ...extraStages,
          ],
        },
      },
    } as never);
    const parent = await issueService(db).create(companyId, {
      title: "Build: roll out the new ingress",
      projectId: project.id,
      assigneeAgentId: engineerId,
      status: "in_progress",
    });
    return { companyId, engineerId, reviewerId, ctoId, parentId: parent.id };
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

  /** The APP-2339 shape: an agent-created ops child with the inherited SHA stage and a foreign PR link. */
  async function strandedChild(seeded: Awaited<ReturnType<typeof seed>>) {
    const engineer = await asAgent(seeded.companyId, seeded.engineerId, seeded.parentId);
    const created = await engineer
      .post(`/api/issues/${seeded.parentId}/children`)
      .send({ title: "Ops: rotate the ingress certificate", assigneeAgentId: seeded.engineerId, status: "todo" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const issueId = created.body.id as string;
    const stages = (created.body.executionPolicy?.stages ?? []) as Stage[];
    const shaStage = stages.find((stage) => stage.type === "review" && stage.requireReviewedSha === true);
    expect(shaStage, JSON.stringify(created.body.executionPolicy)).toBeDefined();
    await db.insert(issueComments).values({
      companyId: seeded.companyId,
      issueId,
      authorAgentId: seeded.engineerId,
      body: `Rotated; the manifest change shipped in ${OTHER_REPO_PR}.`,
    });
    return { issueId, stages, shaStage: shaStage! };
  }

  async function storedPolicy(issueId: string) {
    const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
    return row!;
  }

  async function waivedActivity(issueId: string) {
    return db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, EXECUTION_POLICY_STAGE_WAIVED_ACTION)));
  }

  it("lets the CTO drop the stranded SHA stage with a recorded reason, then close with no SHA", async () => {
    const seeded = await seed();
    const { issueId, shaStage } = await strandedChild(seeded);

    // Unchanged: the stage still needs a Reviewed-SHA, since the comment names a PR.
    await db.update(issues).set({
      status: "in_review",
      assigneeAgentId: seeded.reviewerId,
      executionState: {
        status: "pending",
        currentStageId: shaStage.id,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: seeded.reviewerId },
        returnAssignee: { type: "agent", agentId: seeded.engineerId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, issueId));
    const reviewer = await asAgent(seeded.companyId, seeded.reviewerId, issueId);
    const approve = await reviewer.patch(`/api/issues/${issueId}`).send({ decision: "approve", comment: "Looks fine." });
    expect(approve.status, JSON.stringify(approve.body)).toBe(422);
    expect(approve.body.details).toMatchObject({ code: "reviewed_sha_required", stageId: shaStage.id });

    const engineer = await asAgent(seeded.companyId, seeded.engineerId, issueId);
    const engineerStrip = await engineer
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: null, comment: "No PR here; dropping the review." });
    expect(engineerStrip.status, JSON.stringify(engineerStrip.body)).toBe(422);
    expect(engineerStrip.body.details).toMatchObject({ code: "execution_policy_stages_protected", reason: "not_cto" });

    const cto = await asAgent(seeded.companyId, seeded.ctoId, issueId);
    const silent = await cto.patch(`/api/issues/${issueId}`).send({ executionPolicy: null });
    expect(silent.status, JSON.stringify(silent.body)).toBe(422);
    expect(silent.body.details).toMatchObject({ code: "execution_policy_stages_protected", reason: "reason_required" });
    expect(await waivedActivity(issueId)).toHaveLength(0);
    expect((await storedPolicy(issueId)).executionPolicy).toMatchObject({ stages: [{ id: shaStage.id }] });

    const reason = "Ops task with no PR of its own; deployments#836 is referenced, not shipped here.";
    const waived = await cto.patch(`/api/issues/${issueId}`).send({ executionPolicy: null, comment: reason });
    expect(waived.status, JSON.stringify(waived.body)).toBe(200);
    expect(waived.body.executionPolicy ?? null).toBeNull();
    const [activity] = await waivedActivity(issueId);
    const [comment] = await db
      .select()
      .from(issueComments)
      .where(and(eq(issueComments.issueId, issueId), eq(issueComments.body, reason)));
    expect(comment).toBeDefined();
    expect(activity).toMatchObject({ actorType: "agent", actorId: seeded.ctoId, agentId: seeded.ctoId });
    expect(activity!.details).toMatchObject({ stageIds: [shaStage.id], commentId: comment!.id });

    // Back with the engineer (a fresh run owns it), the issue closes with no Reviewed-SHA anywhere.
    const closeRunId = await seedRun(seeded.companyId, seeded.engineerId, issueId);
    await db
      .update(issues)
      .set({ assigneeAgentId: seeded.engineerId, status: "in_progress", executionRunId: closeRunId, checkoutRunId: closeRunId })
      .where(eq(issues.id, issueId));
    const close = await request(
      app({ type: "agent", source: "agent_key", companyId: seeded.companyId, agentId: seeded.engineerId, runId: closeRunId }),
    )
      .patch(`/api/issues/${issueId}`)
      .send({ status: "done", comment: "Certificate rotated." });
    expect(close.status, JSON.stringify(close.body)).toBe(200);
    expect(close.body.status).toBe("done");
    const decisions = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(0);
  });

  it("never lets the CTO drop a board approval stage", async () => {
    const seeded = await seed([{ type: "approval", participants: [{ type: "user", userId: "board-user-1" }] }]);
    const { issueId, stages } = await strandedChild(seeded);
    expect(stages.map((stage) => stage.type)).toEqual(["review", "approval"]);
    const cto = await asAgent(seeded.companyId, seeded.ctoId, issueId);

    const all = await cto.patch(`/api/issues/${issueId}`).send({ executionPolicy: null, comment: "Not code." });
    expect(all.status, JSON.stringify(all.body)).toBe(422);
    expect(all.body.details).toMatchObject({ code: "execution_policy_stages_protected", reason: "stage_not_sha_review" });

    const approvalOnly = await cto
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: { stages: [stages[0]] }, comment: "Not code." });
    expect(approvalOnly.status, JSON.stringify(approvalOnly.body)).toBe(422);
    expect(approvalOnly.body.details).toMatchObject({ reason: "stage_not_sha_review" });
    expect(await waivedActivity(issueId)).toHaveLength(0);
    expect(((await storedPolicy(issueId)).executionPolicy as { stages: Stage[] }).stages).toHaveLength(2);
  });

  it("never lets the CTO drop a plain review stage", async () => {
    const seeded = await seed();
    const { issueId, shaStage } = await strandedChild(seeded);
    await db.update(issues).set({
      executionPolicy: {
        ...((await storedPolicy(issueId)).executionPolicy as Record<string, unknown>),
        stages: [{ ...shaStage, requireReviewedSha: false }],
      },
    }).where(eq(issues.id, issueId));
    const cto = await asAgent(seeded.companyId, seeded.ctoId, issueId);
    const res = await cto.patch(`/api/issues/${issueId}`).send({ executionPolicy: null, comment: "Not code." });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ reason: "stage_not_sha_review" });
  });

  it("never lets the CTO drop the SHA stage when the issue has a pull_request work product", async () => {
    const seeded = await seed();
    const { issueId } = await strandedChild(seeded);
    await db.insert(issueWorkProducts).values({
      companyId: seeded.companyId,
      issueId,
      type: "pull_request",
      provider: "github",
      title: "example/app#900",
      url: "https://github.com/example/app/pull/900",
      status: "open",
    });
    const cto = await asAgent(seeded.companyId, seeded.ctoId, issueId);
    const res = await cto.patch(`/api/issues/${issueId}`).send({ executionPolicy: null, comment: "Not code." });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({ code: "execution_policy_stages_protected", reason: "has_pull_request" });
    expect(await waivedActivity(issueId)).toHaveLength(0);
  });
});
