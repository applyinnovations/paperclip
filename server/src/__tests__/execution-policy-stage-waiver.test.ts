import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  approvals,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueExecutionDecisions,
  issueWorkProducts,
  issues,
  principalPermissionGrants,
  projects,
} from "@paperclipai/db";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { setPluginEventBus } from "../services/activity-log.js";
import { heartbeatService } from "../services/heartbeat.js";
import { issueService } from "../services/issues.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { projectService } from "../services/projects.js";
import { EXECUTION_POLICY_STAGE_WAIVED_ACTION } from "../services/execution-policy-stage-waiver.js";
import type { PluginEventBus } from "../services/plugin-event-bus.js";
import { grantTaskAssignment } from "./helpers/task-assignment.js";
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

type Stage = {
  id: string;
  type: string;
  requireReviewedSha?: boolean;
  addedBy?: { type: "agent" | "user" | "plugin"; id: string };
  boardDecisionRef?: string;
  participants?: Array<{ id?: string; type: string; agentId?: string | null; userId?: string | null }>;
};

// The board-only stage lock takes precedence over the legacy CTO waiver.
(support.supported ? describe : describe.skip)("removal of an inherited review stage", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const emittedPluginEvents: PluginEvent[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-stage-waiver-");
    db = createDb(tempDb.connectionString);
    setPluginEventBus({
      emit: vi.fn(async (event: PluginEvent) => {
        emittedPluginEvents.push(event);
        return { errors: [] };
      }),
    } as unknown as PluginEventBus);
  }, 30_000);

  afterEach(async () => {
    emittedPluginEvents.length = 0;
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    await db.delete(issueExecutionDecisions);
    await db.delete(issueComments);
    await db.delete(issueWorkProducts);
    await db.delete(heartbeatRunEvents);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(approvals);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(principalPermissionGrants);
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
    await grantTaskAssignment(db, companyId, engineerId);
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
    return { companyId, engineerId, reviewerId, ctoId, projectId: project.id, parentId: parent.id };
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

  function asBoard(companyId: string, userId = "board-user-1") {
    return request(
      app({
        type: "board",
        source: "session",
        userId,
        companyIds: [companyId],
        isInstanceAdmin: true,
      }),
    );
  }

  async function seedApproval(
    companyId: string,
    status: "approved" | "pending" | "rejected" = "approved",
  ) {
    const id = randomUUID();
    await db.insert(approvals).values({
      id,
      companyId,
      type: "approve_ceo_strategy",
      status,
      payload: { summary: "Board decision fixture" },
    });
    return id;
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

  it("requires a board decision even when the CTO supplies a reason for removing the SHA stage", async () => {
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
    expect(engineerStrip.status, JSON.stringify(engineerStrip.body)).toBe(403);
    expect(engineerStrip.body.code).toBe("execution_stage_removal_locked");

    const cto = await asAgent(seeded.companyId, seeded.ctoId, issueId);
    const silent = await cto.patch(`/api/issues/${issueId}`).send({ executionPolicy: null });
    expect(silent.status, JSON.stringify(silent.body)).toBe(403);
    expect(silent.body.code).toBe("execution_stage_removal_locked");
    expect(await waivedActivity(issueId)).toHaveLength(0);
    expect((await storedPolicy(issueId)).executionPolicy).toMatchObject({ stages: [{ id: shaStage.id }] });

    const reason = "The certificate rotation has no pull request of its own.";
    const denied = await cto.patch(`/api/issues/${issueId}`).send({ executionPolicy: null, comment: reason });
    expect(denied.status, JSON.stringify(denied.body)).toBe(403);
    expect(denied.body.code).toBe("execution_stage_removal_locked");
    expect((await storedPolicy(issueId)).executionPolicy).toMatchObject({ stages: [{ id: shaStage.id }] });
    expect(await waivedActivity(issueId)).toHaveLength(0);
    const matchingComments = () => db.select().from(issueComments)
      .where(and(eq(issueComments.issueId, issueId), eq(issueComments.body, reason)));
    expect(await matchingComments()).toHaveLength(0);

    const board = request(app({ type: "board", source: "local_implicit", userId: "board-user-1" }));
    const removed = await board.patch(`/api/issues/${issueId}`).send({ executionPolicy: null, comment: reason });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect((await storedPolicy(issueId)).executionPolicy).toBeNull();
    expect(await matchingComments()).toHaveLength(1);
    expect(await waivedActivity(issueId)).toHaveLength(0);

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

  it("never lets the CTO drop a project-default board approval stage, while keeping default application working", async () => {
    const seeded = await seed([{ type: "approval", participants: [{ type: "user", userId: "board-user-1" }] }]);
    const { issueId, stages } = await strandedChild(seeded);
    expect(stages.map((stage) => stage.type)).toEqual(["review", "approval"]);
    // Server-applied default stages have no addedBy (fail closed for CTO removal).
    expect(stages[1]!.addedBy).toBeUndefined();
    const cto = await asAgent(seeded.companyId, seeded.ctoId, issueId);

    const all = await cto.patch(`/api/issues/${issueId}`).send({ executionPolicy: null, comment: "Not code." });
    expect(all.status, JSON.stringify(all.body)).toBe(403);
    expect(all.body.code).toBe("execution_stage_removal_locked");

    const approvalOnly = await cto
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: { stages: [stages[0]] }, comment: "Not code." });
    expect(approvalOnly.status, JSON.stringify(approvalOnly.body)).toBe(422);
    expect(approvalOnly.body.details).toMatchObject({
      code: "execution_policy_stages_protected",
      reason: "stage_not_agent_added",
    });
    expect(await waivedActivity(issueId)).toHaveLength(0);
    expect(((await storedPolicy(issueId)).executionPolicy as { stages: Stage[] }).stages).toHaveLength(2);

    // Board users can still remove pre-existing/default stages.
    const boardRemove = await asBoard(seeded.companyId)
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: { stages: [stages[0]] } });
    expect(boardRemove.status, JSON.stringify(boardRemove.body)).toBe(200);
    expect(((await storedPolicy(issueId)).executionPolicy as { stages: Stage[] }).stages).toHaveLength(1);
  });

  it("rejects agent-added Board approval stages without boardDecisionRef and ignores forged addedBy", async () => {
    const seeded = await seed();
    const engineer = await asAgent(seeded.companyId, seeded.engineerId, seeded.parentId);

    const createRejected = await engineer
      .post(`/api/companies/${seeded.companyId}/issues`)
      .send({
        title: "Build: routine PR with manual board gate",
        projectId: seeded.projectId,
        assigneeAgentId: seeded.engineerId,
        executionPolicy: {
          stages: [
            { type: "review", requireReviewedSha: true, participants: [{ type: "agent", agentId: seeded.reviewerId }] },
            {
              type: "approval",
              participants: [{ type: "user", userId: "board-user-1" }],
              addedBy: { type: "plugin", id: "forged-plugin" },
            },
          ],
        },
      });
    expect(createRejected.status, JSON.stringify(createRejected.body)).toBe(422);
    expect(createRejected.body.details).toMatchObject({ code: "board_approval_stage_not_allowed" });
    expect(String(createRejected.body.error)).toContain("paperclip-plugin-github");
    expect(String(createRejected.body.error)).toContain("boardDecisionRef");

    const childRejected = await engineer
      .post(`/api/issues/${seeded.parentId}/children`)
      .send({
        title: "Child: routine PR with manual board gate",
        assigneeAgentId: seeded.engineerId,
        executionPolicy: {
          stages: [{ type: "approval", participants: [{ type: "user", userId: "board-user-1" }] }],
        },
      });
    expect(childRejected.status, JSON.stringify(childRejected.body)).toBe(422);
    expect(childRejected.body.details).toMatchObject({ code: "board_approval_stage_not_allowed" });

    // PATCH adding a new Board approval stage is also rejected, even with forged addedBy.
    const { issueId, stages } = await strandedChild(seeded);
    const patchEngineer = await asAgent(seeded.companyId, seeded.engineerId, issueId);
    const patchRejected = await patchEngineer
      .patch(`/api/issues/${issueId}`)
      .send({
        executionPolicy: {
          stages: [
            ...stages,
            {
              type: "approval",
              participants: [{ type: "user", userId: "board-user-1" }],
              addedBy: { type: "user", id: "board-user-1" },
            },
          ],
        },
      });
    expect(patchRejected.status, JSON.stringify(patchRejected.body)).toBe(422);
    expect(patchRejected.body.details).toMatchObject({ code: "board_approval_stage_not_allowed" });

    // Agent-only approval stage (no user participants) is still allowed and stamped addedBy=agent.
    const agentApprovalCreated = await engineer
      .post(`/api/companies/${seeded.companyId}/issues`)
      .send({
        title: "Build: internal CTO approval only",
        projectId: seeded.projectId,
        assigneeAgentId: seeded.engineerId,
        executionPolicy: {
          stages: [
            {
              type: "approval",
              participants: [{ type: "agent", agentId: seeded.ctoId }],
              addedBy: { type: "plugin", id: "forged-plugin" },
            },
          ],
        },
      });
    expect(agentApprovalCreated.status, JSON.stringify(agentApprovalCreated.body)).toBe(201);
    const createdStages = (agentApprovalCreated.body.executionPolicy?.stages ?? []) as Stage[];
    expect(createdStages[0]!.addedBy).toEqual({ type: "agent", id: seeded.engineerId });
  });

  it("validates boardDecisionRef on agent-added Board approval stages and protects marker-carrying stages from CTO removal", async () => {
    const seeded = await seed();
    const approvedId = await seedApproval(seeded.companyId, "approved");
    const pendingId = await seedApproval(seeded.companyId, "pending");
    const rejectedId = await seedApproval(seeded.companyId, "rejected");

    const otherCompanyId = randomUUID();
    await db.insert(companies).values({
      id: otherCompanyId,
      name: "Other company",
      issuePrefix: `O${otherCompanyId.slice(0, 5).toUpperCase().replace(/[^A-Z]/g, "X")}`,
      requireBoardApprovalForNewAgents: false,
    });
    const foreignApprovedId = await seedApproval(otherCompanyId, "approved");

    const engineer = await asAgent(seeded.companyId, seeded.engineerId, seeded.parentId);
    for (const badRef of [randomUUID(), "not-a-uuid", pendingId, rejectedId, foreignApprovedId]) {
      const res = await engineer
        .post(`/api/companies/${seeded.companyId}/issues`)
        .send({
          title: `Bad ref ${badRef}`,
          projectId: seeded.projectId,
          assigneeAgentId: seeded.engineerId,
          executionPolicy: {
            stages: [
              {
                type: "approval",
                participants: [{ type: "user", userId: "board-user-1" }],
                boardDecisionRef: badRef,
              },
            ],
          },
        });
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.details).toMatchObject({ code: "invalid_board_decision_ref", boardDecisionRef: badRef });
    }

    // Valid approved approval in the same company succeeds, and forged addedBy is ignored.
    const valid = await engineer
      .post(`/api/companies/${seeded.companyId}/issues`)
      .send({
        title: "Strategic rollout backed by board approval",
        projectId: seeded.projectId,
        assigneeAgentId: seeded.engineerId,
        executionPolicy: {
          stages: [
            {
              type: "approval",
              participants: [{ type: "user", userId: "board-user-1" }],
              boardDecisionRef: approvedId,
              addedBy: { type: "plugin", id: "forged-plugin" },
            },
          ],
        },
      });
    expect(valid.status, JSON.stringify(valid.body)).toBe(201);
    const issueId = valid.body.id as string;
    const [stage] = (valid.body.executionPolicy?.stages ?? []) as Stage[];
    expect(stage!.boardDecisionRef).toBe(approvedId);
    expect(stage!.addedBy).toEqual({ type: "agent", id: seeded.engineerId });

    // CTO cannot remove a stage that carries boardDecisionRef, nor strip boardDecisionRef in-place.
    const cto = await asAgent(seeded.companyId, seeded.ctoId, issueId);
    const removeMarked = await cto
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: null, comment: "Trying to remove marked stage." });
    expect(removeMarked.status, JSON.stringify(removeMarked.body)).toBe(422);
    expect(removeMarked.body.details).toMatchObject({
      code: "execution_policy_stages_protected",
      reason: "stage_not_agent_added",
    });

    const stripMarker = await cto
      .patch(`/api/issues/${issueId}`)
      .send({
        executionPolicy: {
          stages: [{ id: stage!.id, type: "approval", participants: stage!.participants }],
        },
        comment: "Trying to strip boardDecisionRef.",
      });
    expect(stripMarker.status, JSON.stringify(stripMarker.body)).toBe(422);
    expect(stripMarker.body.details).toMatchObject({
      code: "execution_policy_stages_protected",
      reason: "stage_not_agent_added",
    });
  });

  it("keeps plugin-added and board-added Board approval stages working and protects both from CTO removal", async () => {
    const seeded = await seed();
    const { issueId, stages } = await strandedChild(seeded);
    const pluginId = randomUUID();
    const hostServices = buildHostServices(db, pluginId, "paperclip.github", {
      forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }),
    } as any);

    // Plugin appends a Board approval stage (sensitivePaths / boardApprovalFor path).
    const pluginUpdated = await hostServices.issues.update({
      companyId: seeded.companyId,
      issueId,
      patch: {
        executionPolicy: {
          stages: [
            ...stages,
            { type: "approval", participants: [{ type: "user", userId: "board-user-1" }] },
          ],
        },
      } as any,
    });
    const pluginStages = ((pluginUpdated as any).executionPolicy?.stages ?? []) as Stage[];
    expect(pluginStages).toHaveLength(2);
    expect(pluginStages[0]!.addedBy).toBeUndefined();
    expect(pluginStages[1]!.addedBy).toEqual({ type: "plugin", id: pluginId });

    // Agent trying to forge addedBy=agent onto the plugin stage cannot overwrite provenance.
    const engineer = await asAgent(seeded.companyId, seeded.engineerId, issueId);
    const forgeAttempt = await engineer
      .patch(`/api/issues/${issueId}`)
      .send({
        executionPolicy: {
          stages: [
            pluginStages[0],
            { ...pluginStages[1], addedBy: { type: "agent", id: seeded.engineerId } },
          ],
        },
      });
    expect(forgeAttempt.status, JSON.stringify(forgeAttempt.body)).toBe(200);
    const afterForge = ((await storedPolicy(issueId)).executionPolicy as { stages: Stage[] }).stages;
    expect(afterForge[1]!.addedBy).toEqual({ type: "plugin", id: pluginId });

    // CTO cannot remove the plugin-added stage.
    const cto = await asAgent(seeded.companyId, seeded.ctoId, issueId);
    const dropPluginStage = await cto
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: { stages: [pluginStages[0]] }, comment: "Trying to drop plugin board gate." });
    expect(dropPluginStage.status, JSON.stringify(dropPluginStage.body)).toBe(422);
    expect(dropPluginStage.body.details).toMatchObject({
      code: "execution_policy_stages_protected",
      reason: "stage_not_agent_added",
    });

    // Board user adding a Board approval stage succeeds, stamps addedBy=user, and CTO cannot remove it.
    const boardCreated = await asBoard(seeded.companyId, "board-user-42")
      .post(`/api/companies/${seeded.companyId}/issues`)
      .send({
        title: "Board-gated strategic issue",
        projectId: seeded.projectId,
        assigneeAgentId: seeded.engineerId,
        executionPolicy: {
          stages: [{ type: "approval", participants: [{ type: "user", userId: "board-user-42" }] }],
        },
      });
    expect(boardCreated.status, JSON.stringify(boardCreated.body)).toBe(201);
    const boardIssueId = boardCreated.body.id as string;
    const boardStages = (boardCreated.body.executionPolicy?.stages ?? []) as Stage[];
    expect(boardStages[0]!.addedBy).toEqual({ type: "user", id: "board-user-42" });

    const ctoOnBoardIssue = await asAgent(seeded.companyId, seeded.ctoId, boardIssueId);
    const dropBoardStage = await ctoOnBoardIssue
      .patch(`/api/issues/${boardIssueId}`)
      .send({ executionPolicy: null, comment: "Trying to drop user board gate." });
    expect(dropBoardStage.status, JSON.stringify(dropBoardStage.body)).toBe(422);
    expect(dropBoardStage.body.details).toMatchObject({
      code: "execution_policy_stages_protected",
      reason: "stage_not_agent_added",
    });
  });

  it("lets the CTO remove an unsatisfied agent-added Board approval stage with a reason even on a PR issue, and emits issue.updated", async () => {
    const seeded = await seed();
    const { issueId, shaStage } = await strandedChild(seeded);
    const misroutedBoardStageId = randomUUID();
    const reviewedSha = "0123456789abcdef0123456789abcdef01234567";

    // Attach a pull_request work product and put the issue in_review on the misrouted agent-added Board stage
    // after Code Reviewer already approved Stage 1.
    await db.insert(issueWorkProducts).values({
      companyId: seeded.companyId,
      issueId,
      type: "pull_request",
      provider: "github",
      title: "example/app#2216",
      url: "https://github.com/example/app/pull/2216",
      status: "open",
    });
    const decisionId = randomUUID();
    await db.insert(issueExecutionDecisions).values({
      id: decisionId,
      companyId: seeded.companyId,
      issueId,
      stageId: shaStage.id,
      stageType: "review",
      outcome: "approved",
      body: `LGTM.\n\nReviewed-SHA: ${reviewedSha}`,
      actorAgentId: seeded.reviewerId,
      actorUserId: null,
    });
    const misroutedBoardStage = {
      id: misroutedBoardStageId,
      type: "approval" as const,
      approvalsNeeded: 1 as const,
      participants: [{ id: randomUUID(), type: "user" as const, agentId: null, userId: "board-user-1" }],
      addedBy: { type: "agent" as const, id: seeded.engineerId },
    };
    await db
      .update(issues)
      .set({
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: "board-user-1",
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          stages: [shaStage, misroutedBoardStage],
        },
        executionState: {
          status: "pending",
          currentStageId: misroutedBoardStageId,
          currentStageIndex: 1,
          currentStageType: "approval",
          currentParticipant: { type: "user", userId: "board-user-1" },
          returnAssignee: { type: "agent", agentId: seeded.engineerId },
          completedStageIds: [shaStage.id],
          cycleDecisionIds: [decisionId],
          lastDecisionId: decisionId,
          lastDecisionOutcome: "approved",
        },
      })
      .where(eq(issues.id, issueId));

    // Non-CTO cannot remove it (running on the parent/coordination task, since issueId is handed off to the board).
    const engineer = await asAgent(seeded.companyId, seeded.engineerId, seeded.parentId);
    const nonCto = await engineer
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: { stages: [shaStage] }, comment: "Routine PR; not sensitive." });
    expect(nonCto.status, JSON.stringify(nonCto.body)).toBe(422);
    expect(nonCto.body.details).toMatchObject({ code: "execution_policy_stages_protected", reason: "not_cto" });

    // CTO without a comment is refused with reason_required.
    const cto = await asAgent(seeded.companyId, seeded.ctoId, seeded.parentId);
    const noReason = await cto
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: { stages: [shaStage] }, comment: "   " });
    expect(noReason.status, JSON.stringify(noReason.body)).toBe(422);
    expect(noReason.body.details).toMatchObject({ code: "execution_policy_stages_protected", reason: "reason_required" });

    // CTO with a reason succeeds even though the issue has an attached pull_request work product.
    emittedPluginEvents.length = 0;
    const reason = "Misrouted manual board gate; PR touches no sensitive paths.";
    const removed = await cto
      .patch(`/api/issues/${issueId}`)
      .send({ executionPolicy: { stages: [shaStage] }, comment: reason });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    const remainingStages = (removed.body.executionPolicy?.stages ?? []) as Stage[];
    expect(remainingStages.map((s) => s.id)).toEqual([shaStage.id]);

    const [activity] = await waivedActivity(issueId);
    const [comment] = await db
      .select()
      .from(issueComments)
      .where(and(eq(issueComments.issueId, issueId), eq(issueComments.body, reason)));
    expect(comment).toBeDefined();
    expect(activity).toMatchObject({ actorType: "agent", actorId: seeded.ctoId, agentId: seeded.ctoId });
    expect(activity!.details).toMatchObject({
      stageIds: [misroutedBoardStageId],
      stages: [
        {
          id: misroutedBoardStageId,
          type: "approval",
          addedBy: { type: "agent", id: seeded.engineerId },
        },
      ],
      commentId: comment!.id,
      reason,
    });

    // Confirm issue.updated plugin event fires so paperclip-plugin-github re-evaluates the approval check,
    // and Code Reviewer's recorded decision remains intact.
    await vi.waitFor(() => {
      expect(
        emittedPluginEvents.some(
          (event) => event.eventType === "issue.updated" && event.entityId === issueId,
        ),
      ).toBe(true);
    });
    const decisions = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.id).toBe(decisionId);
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
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.code).toBe("execution_stage_removal_locked");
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
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.code).toBe("execution_stage_removal_locked");
    expect(await waivedActivity(issueId)).toHaveLength(0);
  });
});
