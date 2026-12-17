import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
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
import type { IssueExecutionPolicy, IssueExecutionState } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { heartbeatService } from "../services/heartbeat.js";
import { issueService } from "../services/issues.js";
import { projectService } from "../services/projects.js";
import { normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { EXECUTION_STAGE_RETURNED_FOR_REWORK_ACTION } from "../services/execution-stage-conflict-return.js";
import {
  INHERITED_EXECUTION_POLICY_CLEARED_ACTION,
  executionPolicyMatchesProjectDefault,
} from "../services/human-assigned-execution-policy-guard.js";
import { grantTaskAssignment } from "./helpers/task-assignment.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) {
  console.warn(
    `Skipping conflict-return and human-handoff tests on this host: ${support.reason ?? "unsupported environment"}`,
  );
}

const BOARD_USER_ID = "board-user-1";
const OTHER_BOARD_USER_ID = "board-user-2";
const SAMPLE_PR_URL = "https://github.com/example/repo/pull/783";

describe("executionPolicyMatchesProjectDefault", () => {
  it("matches structurally identical policies with different per-issue stage/participant UUIDs", () => {
    const reviewerId = randomUUID();
    const projectDefault = {
      stages: [
        {
          id: randomUUID(),
          type: "review" as const,
          approvalsNeeded: 1 as const,
          requireReviewedSha: true,
          participants: [{ id: randomUUID(), type: "agent" as const, agentId: reviewerId, userId: null }],
        },
        {
          id: randomUUID(),
          type: "approval" as const,
          approvalsNeeded: 1 as const,
          participants: [{ id: randomUUID(), type: "user" as const, agentId: null, userId: BOARD_USER_ID }],
        },
      ],
    };
    const issuePolicy = normalizeIssueExecutionPolicy({
      stages: [
        {
          type: "review",
          requireReviewedSha: true,
          participants: [{ type: "agent", agentId: reviewerId }],
        },
        {
          type: "approval",
          participants: [{ type: "user", userId: BOARD_USER_ID }],
        },
      ],
    });
    expect(executionPolicyMatchesProjectDefault(issuePolicy, projectDefault)).toBe(true);
  });

  it("returns false when the issue has custom stages or extra participants", () => {
    const reviewerId = randomUUID();
    const projectDefault = {
      stages: [
        {
          id: randomUUID(),
          type: "review" as const,
          approvalsNeeded: 1 as const,
          requireReviewedSha: true,
          participants: [{ id: randomUUID(), type: "agent" as const, agentId: reviewerId, userId: null }],
        },
      ],
    };
    const customPolicy = normalizeIssueExecutionPolicy({
      stages: [
        {
          type: "review",
          requireReviewedSha: true,
          participants: [{ type: "agent", agentId: reviewerId }],
        },
        {
          type: "approval",
          participants: [{ type: "user", userId: BOARD_USER_ID }],
        },
      ],
    });
    expect(executionPolicyMatchesProjectDefault(customPolicy, projectDefault)).toBe(false);
  });
});

(support.supported ? describe : describe.skip)(
  "execution stage conflict return & human-assigned stage inheritance guards (APP-5697)",
  () => {
    let db!: ReturnType<typeof createDb>;
    let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

    beforeAll(async () => {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-conflict-return-");
      db = createDb(tempDb.connectionString);
    }, 30_000);

    afterEach(async () => {
      await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
      await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
    });

    afterAll(async () => {
      await tempDb?.cleanup();
    });

    async function seedCompany(options?: { includeBoardApprovalDefault?: boolean }) {
      const companyId = randomUUID();
      const ctoId = randomUUID();
      const flowCoordinatorId = randomUUID();
      const mergeResolverId = randomUUID();
      const engineerId = randomUUID();
      const bystanderEngineerId = randomUUID();
      const reviewerId = randomUUID();
      const prefix = `C${companyId.slice(0, 5).toUpperCase().replace(/[^A-Z]/g, "X")}`;

      await db.insert(companies).values({
        id: companyId,
        name: "Conflict return fixture",
        issuePrefix: prefix,
        requireBoardApprovalForNewAgents: false,
      });

      await db.insert(companyMemberships).values([
        {
          companyId,
          principalType: "user",
          principalId: BOARD_USER_ID,
          status: "active",
          membershipRole: "owner",
        },
        {
          companyId,
          principalType: "user",
          principalId: OTHER_BOARD_USER_ID,
          status: "active",
          membershipRole: "admin",
        },
      ]);

      await db.insert(agents).values([
        {
          id: ctoId,
          companyId,
          name: "CTO",
          role: "cto",
          reportsTo: null,
          status: "idle" as const,
          adapterType: "codex_local",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        },
        {
          id: flowCoordinatorId,
          companyId,
          name: "Flow Coordinator",
          role: "agent",
          reportsTo: ctoId,
          status: "idle" as const,
          adapterType: "codex_local",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        },
        {
          id: mergeResolverId,
          companyId,
          name: "Merge Resolver",
          role: "engineer",
          reportsTo: ctoId,
          status: "idle" as const,
          adapterType: "codex_local",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        },
        {
          id: engineerId,
          companyId,
          name: "Engineer",
          role: "engineer",
          reportsTo: ctoId,
          status: "idle" as const,
          adapterType: "codex_local",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        },
        {
          id: bystanderEngineerId,
          companyId,
          name: "Bystander Engineer",
          role: "engineer",
          reportsTo: ctoId,
          status: "idle" as const,
          adapterType: "codex_local",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        },
        {
          id: reviewerId,
          companyId,
          name: "Code Reviewer",
          role: "agent",
          reportsTo: ctoId,
          status: "idle" as const,
          adapterType: "codex_local",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        },
      ]);

      for (const agentId of [ctoId, flowCoordinatorId, mergeResolverId, engineerId, bystanderEngineerId]) {
        await grantTaskAssignment(db, companyId, agentId);
      }

      const defaultStages: Array<Record<string, unknown>> = [
        {
          type: "review",
          requireReviewedSha: true,
          participants: [{ type: "agent", agentId: reviewerId }],
        },
      ];
      if (options?.includeBoardApprovalDefault) {
        defaultStages.push({
          type: "approval",
          participants: [{ type: "user", userId: BOARD_USER_ID }],
        });
      }

      const project = await projectService(db).create(companyId, {
        name: "Code Project",
        executionWorkspacePolicy: {
          enabled: false,
          defaultIssueExecutionPolicy: {
            stages: defaultStages,
          },
        },
      } as never);

      return {
        companyId,
        projectId: project.id,
        ctoId,
        flowCoordinatorId,
        mergeResolverId,
        engineerId,
        bystanderEngineerId,
        reviewerId,
      };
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

    async function seedRun(companyId: string, agentId: string, issueId?: string) {
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "running",
        contextSnapshot: issueId ? { issueId, wakeReason: "issue_assigned" } : { wakeReason: "issue_assigned" },
      });
      return runId;
    }

    async function asAgent(companyId: string, agentId: string, issueId?: string) {
      const runId = await seedRun(companyId, agentId, issueId);
      return request(app({ type: "agent", source: "agent_key", companyId, agentId, runId }));
    }

    function asBoard(companyId: string, userId = BOARD_USER_ID) {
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

    async function seedPrIssueInStage(
      seeded: Awaited<ReturnType<typeof seedCompany>>,
      mode: "escalated_hold" | "stage2_board_approval" | "non_pr_stage2_approval",
    ) {
      const policy = normalizeIssueExecutionPolicy({
        maxReviewRounds: 2,
        stages: [
          {
            type: "review",
            ...(mode === "non_pr_stage2_approval" ? {} : { requireReviewedSha: true }),
            participants: [{ type: "agent", agentId: seeded.reviewerId }],
          },
          {
            type: "approval",
            participants: [{ type: "user", userId: BOARD_USER_ID }],
          },
        ],
      })!;
      const [reviewStage, approvalStage] = policy.stages;
      const priorDecisionId = randomUUID();
      const executionState: IssueExecutionState =
        mode === "escalated_hold"
          ? {
              status: "pending",
              currentStageId: reviewStage!.id,
              currentStageAttemptId: randomUUID(),
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "user", agentId: null, userId: BOARD_USER_ID },
              returnAssignee: { type: "agent", agentId: seeded.engineerId, userId: null },
              reviewRequest: null,
              completedStageIds: [],
              lastDecisionId: priorDecisionId,
              lastDecisionOutcome: "changes_requested",
              changesRequestedCount: 2,
              cycleDecisionIds: [priorDecisionId],
            }
          : {
              status: "pending",
              currentStageId: approvalStage!.id,
              currentStageAttemptId: randomUUID(),
              currentStageIndex: 1,
              currentStageType: "approval",
              currentParticipant: { type: "user", agentId: null, userId: BOARD_USER_ID },
              returnAssignee: { type: "agent", agentId: seeded.engineerId, userId: null },
              reviewRequest: null,
              completedStageIds: [reviewStage!.id],
              lastDecisionId: priorDecisionId,
              lastDecisionOutcome: "approved",
              changesRequestedCount: 0,
              cycleDecisionIds: [priorDecisionId],
            };

      const created = await issueService(db).create(seeded.companyId, {
        title: "Build: PR waiting on Board",
        projectId: seeded.projectId,
        status: "todo",
        assigneeAgentId: seeded.engineerId,
        executionPolicy: { ...policy },
      });

      await db
        .update(issues)
        .set({
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: BOARD_USER_ID,
          executionPolicy: { ...policy },
          executionState: { ...executionState },
        })
        .where(eq(issues.id, created.id));

      await db.insert(issueExecutionDecisions).values({
        id: priorDecisionId,
        companyId: seeded.companyId,
        issueId: created.id,
        stageId: reviewStage!.id,
        stageType: "review",
        actorAgentId: seeded.reviewerId,
        outcome: mode === "escalated_hold" ? "changes_requested" : "approved",
        body:
          mode === "escalated_hold"
            ? "Round 2 changes requested"
            : `Reviewed-SHA: ${"a".repeat(40)}`,
      });

      if (mode !== "non_pr_stage2_approval") {
        await db.insert(issueWorkProducts).values({
          companyId: seeded.companyId,
          projectId: seeded.projectId,
          issueId: created.id,
          type: "pull_request",
          provider: "github",
          externalId: "example/repo#783",
          title: "PR #783",
          status: "open",
          reviewState: "approved",
          url: SAMPLE_PR_URL,
          isPrimary: true,
        });
      }

      return { issueId: created.id, policy, reviewStage: reviewStage!, approvalStage: approvalStage! };
    }

    describe("Conflict return for escalatedHold and Stage 2 Board approval issues", () => {
      it.each([
        ["Flow Coordinator", "flowCoordinatorId", "flow_coordinator"],
        ["CTO", "ctoId", "cto"],
      ] as const)(
        "%s can return an in_review issue in escalatedHold to todo assigned to Merge Resolver, preserving policy and logging audit",
        async (_label, actorKey, expectedAuthority) => {
          const seeded = await seedCompany({ includeBoardApprovalDefault: true });
          const { issueId, policy, reviewStage } = await seedPrIssueInStage(seeded, "escalated_hold");
          const actorAgentId = seeded[actorKey];
          const client = await asAgent(seeded.companyId, actorAgentId);

          const res = await client.patch(`/api/issues/${issueId}`).send({
            status: "todo",
            assigneeAgentId: seeded.mergeResolverId,
            comment: "PR #783 is CONFLICTING (DIRTY); returning to Merge Resolver for rebase.",
          });

          expect(res.status, JSON.stringify(res.body)).toBe(200);
          expect(res.body.status).toBe("todo");
          expect(res.body.assigneeAgentId).toBe(seeded.mergeResolverId);
          expect(res.body.assigneeUserId).toBeNull();
          expect(res.body.executionPolicy.stages.map((s: { id: string }) => s.id)).toEqual(
            policy.stages.map((s) => s.id),
          );
          expect(res.body.executionState).toMatchObject({
            status: "changes_requested",
            currentStageId: reviewStage.id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: null,
            completedStageIds: [],
            changesRequestedCount: 0,
            cycleDecisionIds: [],
            returnAssignee: { type: "agent", agentId: seeded.mergeResolverId, userId: null },
          });

          const auditRows = await db
            .select()
            .from(activityLog)
            .where(
              and(
                eq(activityLog.entityId, issueId),
                eq(activityLog.action, EXECUTION_STAGE_RETURNED_FOR_REWORK_ACTION),
              ),
            );
          expect(auditRows).toHaveLength(1);
          expect(auditRows[0]!.details).toMatchObject({
            actingAgentId: actorAgentId,
            authority: expectedAuthority,
            priorStageId: reviewStage.id,
            priorStageType: "review",
            priorParticipant: { type: "user", agentId: null, userId: BOARD_USER_ID },
            wasEscalatedHold: true,
            newAssigneeAgentId: seeded.mergeResolverId,
            comment: "PR #783 is CONFLICTING (DIRTY); returning to Merge Resolver for rebase.",
          });
        },
      );

      it("allows an agent manager of returnAssignee to return an escalated issue without explicit assigneeAgentId (falls back to returnAssignee)", async () => {
        const seeded = await seedCompany({ includeBoardApprovalDefault: true });
        const emId = randomUUID();
        await db.insert(agents).values({
          id: emId,
          companyId: seeded.companyId,
          name: "Engineering Lead",
          role: "engineer",
          reportsTo: seeded.ctoId,
          status: "idle" as const,
          adapterType: "codex_local",
          adapterConfig: {},
          runtimeConfig: {},
          permissions: {},
        });
        await grantTaskAssignment(db, seeded.companyId, emId);
        await db
          .update(agents)
          .set({ reportsTo: emId })
          .where(eq(agents.id, seeded.engineerId));

        const { issueId, reviewStage } = await seedPrIssueInStage(seeded, "escalated_hold");
        const manager = await asAgent(seeded.companyId, emId);

        const res = await manager.patch(`/api/issues/${issueId}`).send({
          status: "todo",
          comment: "PR #783 has merge conflicts; returning to original engineer for rebase.",
        });

        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.status).toBe("todo");
        expect(res.body.assigneeAgentId).toBe(seeded.engineerId);
        expect(res.body.assigneeUserId).toBeNull();
        expect(res.body.executionState).toMatchObject({
          status: "changes_requested",
          currentStageId: reviewStage.id,
          completedStageIds: [],
          changesRequestedCount: 0,
          cycleDecisionIds: [],
          returnAssignee: { type: "agent", agentId: seeded.engineerId, userId: null },
        });

        const auditRows = await db
          .select()
          .from(activityLog)
          .where(
            and(
              eq(activityLog.entityId, issueId),
              eq(activityLog.action, EXECUTION_STAGE_RETURNED_FOR_REWORK_ACTION),
            ),
          );
        expect(auditRows).toHaveLength(1);
        expect(auditRows[0]!.details).toMatchObject({
          actingAgentId: emId,
          authority: "return_assignee_manager",
          newAssigneeAgentId: seeded.engineerId,
        });
      });

      it.each([
        ["Flow Coordinator", "flowCoordinatorId", "flow_coordinator"],
        ["CTO", "ctoId", "cto"],
      ] as const)(
        "%s can return an in_review issue awaiting Stage 2 Board approval to todo assigned to Merge Resolver, and rebase must re-earn Stage 1 + Stage 2",
        async (_label, actorKey, expectedAuthority) => {
          const seeded = await seedCompany({ includeBoardApprovalDefault: true });
          const { issueId, policy, reviewStage, approvalStage } = await seedPrIssueInStage(
            seeded,
            "stage2_board_approval",
          );
          const actorAgentId = seeded[actorKey];
          const coordinator = await asAgent(seeded.companyId, actorAgentId);

          const returned = await coordinator.patch(`/api/issues/${issueId}`).send({
            status: "todo",
            assigneeAgentId: seeded.mergeResolverId,
            comment: "PR #783 became CONFLICTING while awaiting Board approval; returning to Merge Resolver.",
          });

          expect(returned.status, JSON.stringify(returned.body)).toBe(200);
          expect(returned.body.status).toBe("todo");
          expect(returned.body.assigneeAgentId).toBe(seeded.mergeResolverId);
          expect(returned.body.assigneeUserId).toBeNull();
          expect(returned.body.executionPolicy.stages.map((s: { id: string }) => s.id)).toEqual(
            policy.stages.map((s) => s.id),
          );
          expect(returned.body.executionState).toMatchObject({
            status: "changes_requested",
            currentStageId: reviewStage.id,
            currentStageIndex: 0,
            currentStageType: "review",
            completedStageIds: [],
            changesRequestedCount: 0,
            cycleDecisionIds: [],
            returnAssignee: { type: "agent", agentId: seeded.mergeResolverId, userId: null },
          });

          const auditRows = await db
            .select()
            .from(activityLog)
            .where(
              and(
                eq(activityLog.entityId, issueId),
                eq(activityLog.action, EXECUTION_STAGE_RETURNED_FOR_REWORK_ACTION),
              ),
            );
          expect(auditRows).toHaveLength(1);
          expect(auditRows[0]!.details).toMatchObject({
            actingAgentId: actorAgentId,
            authority: expectedAuthority,
            priorStageId: approvalStage.id,
            priorStageType: "approval",
            priorParticipant: { type: "user", agentId: null, userId: BOARD_USER_ID },
            wasEscalatedHold: false,
            newAssigneeAgentId: seeded.mergeResolverId,
          });

          // After rebase, Merge Resolver submits for review -> MUST start at Stage 1 Code Reviewer, NOT Stage 2.
          const resolver = await asAgent(seeded.companyId, seeded.mergeResolverId);
          const resubmit = await resolver.patch(`/api/issues/${issueId}`).send({
            status: "in_review",
            comment: "Rebased cleanly onto main.",
          });
          expect(resubmit.status, JSON.stringify(resubmit.body)).toBe(200);
          expect(resubmit.body.status).toBe("in_review");
          expect(resubmit.body.assigneeAgentId).toBe(seeded.reviewerId);
          expect(resubmit.body.executionState).toMatchObject({
            status: "pending",
            currentStageId: reviewStage.id,
            currentStageIndex: 0,
            currentStageType: "review",
            completedStageIds: [],
            cycleDecisionIds: [],
            returnAssignee: { type: "agent", agentId: seeded.mergeResolverId, userId: null },
          });

          // Code Reviewer approves the new SHA -> advances to Stage 2 Board approval.
          const reviewer = await asAgent(seeded.companyId, seeded.reviewerId);
          const reviewApprove = await reviewer.patch(`/api/issues/${issueId}`).send({
            decision: "approve",
            comment: `Rebased diff verified.\n\nReviewed-SHA: ${"b".repeat(40)}`,
          });
          expect(reviewApprove.status, JSON.stringify(reviewApprove.body)).toBe(200);
          expect(reviewApprove.body.status).toBe("in_review");
          expect(reviewApprove.body.assigneeUserId).toBe(BOARD_USER_ID);
          expect(reviewApprove.body.executionState).toMatchObject({
            status: "pending",
            currentStageId: approvalStage.id,
            currentStageIndex: 1,
            currentStageType: "approval",
            completedStageIds: [reviewStage.id],
          });
        },
      );

      it("rejects unauthorized agents and enforces fail-closed security invariants for CTO / Flow Coordinator", async () => {
        const seeded = await seedCompany({ includeBoardApprovalDefault: true });
        const holdIssue = await seedPrIssueInStage(seeded, "escalated_hold");
        const stage2Issue = await seedPrIssueInStage(seeded, "stage2_board_approval");
        const nonPrIssue = await seedPrIssueInStage(seeded, "non_pr_stage2_approval");

        const bystander = await asAgent(seeded.companyId, seeded.bystanderEngineerId);
        const flowCoordinator = await asAgent(seeded.companyId, seeded.flowCoordinatorId);
        const cto = await asAgent(seeded.companyId, seeded.ctoId);

        // Arbitrary engineer rejected on both escalatedHold and Stage 2 Board approval
        const bystanderHold = await bystander.patch(`/api/issues/${holdIssue.issueId}`).send({
          status: "todo",
          assigneeAgentId: seeded.mergeResolverId,
          comment: "Trying to pull back escalated hold.",
        });
        expect(bystanderHold.status, JSON.stringify(bystanderHold.body)).toBe(422);

        const bystanderStage2 = await bystander.patch(`/api/issues/${stage2Issue.issueId}`).send({
          status: "todo",
          assigneeAgentId: seeded.mergeResolverId,
          comment: "Trying to pull back Stage 2.",
        });
        expect(bystanderStage2.status, JSON.stringify(bystanderStage2.body)).toBe(422);

        // Flow Coordinator / CTO cannot approve
        const fcApprove = await flowCoordinator.patch(`/api/issues/${stage2Issue.issueId}`).send({
          decision: "approve",
          comment: "Trying to approve Stage 2.",
        });
        expect(fcApprove.status, JSON.stringify(fcApprove.body)).toBe(422);

        // Flow Coordinator / CTO cannot set status: "done"
        const ctoDone = await cto.patch(`/api/issues/${holdIssue.issueId}`).send({
          status: "done",
          comment: "Trying to close directly.",
        });
        expect(ctoDone.status, JSON.stringify(ctoDone.body)).toBe(422);

        // Flow Coordinator / CTO cannot omit comment (or send whitespace-only comment)
        const fcNoComment = await flowCoordinator.patch(`/api/issues/${holdIssue.issueId}`).send({
          status: "todo",
          assigneeAgentId: seeded.mergeResolverId,
        });
        expect(fcNoComment.status, JSON.stringify(fcNoComment.body)).toBe(422);

        const ctoBlankComment = await cto.patch(`/api/issues/${stage2Issue.issueId}`).send({
          status: "todo",
          assigneeAgentId: seeded.mergeResolverId,
          comment: "   ",
        });
        expect(ctoBlankComment.status, JSON.stringify(ctoBlankComment.body)).toBe(422);

        // Flow Coordinator / CTO cannot drop stages while returning (board-only stage lock -> 403)
        const ctoDropStages = await cto.patch(`/api/issues/${stage2Issue.issueId}`).send({
          status: "todo",
          assigneeAgentId: seeded.mergeResolverId,
          comment: "Trying to drop Board approval stage.",
          executionPolicy: { stages: [stage2Issue.reviewStage] },
        });
        expect(ctoDropStages.status, JSON.stringify(ctoDropStages.body)).toBe(403);

        // Flow Coordinator / CTO cannot modify executionPolicy even while keeping stage IDs
        const fcMutatePolicy = await flowCoordinator.patch(`/api/issues/${stage2Issue.issueId}`).send({
          status: "todo",
          assigneeAgentId: seeded.mergeResolverId,
          comment: "Trying to alter policy during return.",
          executionPolicy: {
            stages: [
              { ...stage2Issue.reviewStage, requireReviewedSha: false },
              stage2Issue.approvalStage,
            ],
          },
        });
        expect(fcMutatePolicy.status, JSON.stringify(fcMutatePolicy.body)).toBe(422);

        // Flow Coordinator / CTO cannot return to a human user or unassign
        const fcToHuman = await flowCoordinator.patch(`/api/issues/${stage2Issue.issueId}`).send({
          status: "todo",
          assigneeUserId: OTHER_BOARD_USER_ID,
          assigneeAgentId: null,
          comment: "Returning to another human.",
        });
        expect(fcToHuman.status, JSON.stringify(fcToHuman.body)).toBe(422);

        // Non-PR issue (neither requireReviewedSha nor attached PR) stays blocked at 422
        const fcNonPr = await flowCoordinator.patch(`/api/issues/${nonPrIssue.issueId}`).send({
          status: "todo",
          assigneeAgentId: seeded.mergeResolverId,
          comment: "Non-PR issue cannot use conflict return.",
        });
        expect(fcNonPr.status, JSON.stringify(fcNonPr.body)).toBe(422);
      });
    });

    describe("Human-assigned stage inheritance clearing & sole-owner self-approval guards", () => {
      it("clears inherited project defaultIssueExecutionPolicy when PATCH reassigns an unstarted non-PR issue to a human user", async () => {
        const seeded = await seedCompany({ includeBoardApprovalDefault: true });
        const engineer = await asAgent(seeded.companyId, seeded.engineerId);

        // Create unstarted agent-assigned issue in code project -> inherits review + board approval defaults.
        const created = await engineer.post(`/api/companies/${seeded.companyId}/issues`).send({
          title: "Board handoff: update DNS record",
          projectId: seeded.projectId,
          status: "todo",
          assigneeAgentId: seeded.engineerId,
        });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        expect(created.body.executionPolicy?.stages).toHaveLength(2);
        const issueId = created.body.id as string;

        // Reassign unstarted non-PR issue to BOARD_USER_ID -> auto-clears inherited policy to null and logs activity.
        const reassigned = await engineer.patch(`/api/issues/${issueId}`).send({
          assigneeUserId: BOARD_USER_ID,
          assigneeAgentId: null,
        });
        expect(reassigned.status, JSON.stringify(reassigned.body)).toBe(200);
        expect(reassigned.body.assigneeUserId).toBe(BOARD_USER_ID);
        expect(reassigned.body.assigneeAgentId).toBeNull();
        expect(reassigned.body.executionPolicy).toBeNull();

        const clearEvents = await db
          .select()
          .from(activityLog)
          .where(
            and(
              eq(activityLog.entityId, issueId),
              eq(activityLog.action, INHERITED_EXECUTION_POLICY_CLEARED_ACTION),
            ),
          );
        expect(clearEvents).toHaveLength(1);
        expect(clearEvents[0]!.details).toMatchObject({
          reason: "reassigned_unstarted_non_pr_issue_to_human",
          projectId: seeded.projectId,
          assigneeUserId: BOARD_USER_ID,
        });

        // Also works for an unassigned backlog issue reassigned to a human (omitting assigneeAgentId).
        const backlogUnassigned = await engineer.post(`/api/companies/${seeded.companyId}/issues`).send({
          title: "Unassigned backlog handoff",
          projectId: seeded.projectId,
          status: "backlog",
        });
        expect(backlogUnassigned.status).toBe(201);
        expect(backlogUnassigned.body.executionPolicy?.stages).toHaveLength(2);
        const backlogReassigned = await engineer.patch(`/api/issues/${backlogUnassigned.body.id}`).send({
          assigneeUserId: BOARD_USER_ID,
        });
        expect(backlogReassigned.status, JSON.stringify(backlogReassigned.body)).toBe(200);
        expect(backlogReassigned.body.executionPolicy).toBeNull();

        // Security invariant: patching status: "done" alongside human reassignment must NOT clear policy to bypass review.
        const bypassAttemptIssue = await engineer.post(`/api/companies/${seeded.companyId}/issues`).send({
          title: "Must not bypass review via human reassignment + done",
          projectId: seeded.projectId,
          status: "todo",
          assigneeAgentId: seeded.engineerId,
        });
        expect(bypassAttemptIssue.status).toBe(201);
        const bypassAttempt = await engineer.patch(`/api/issues/${bypassAttemptIssue.body.id}`).send({
          status: "done",
          assigneeUserId: OTHER_BOARD_USER_ID,
          assigneeAgentId: null,
        });
        expect(bypassAttempt.status, JSON.stringify(bypassAttempt.body)).toBe(200);
        // Execution policy stayed intact and intercepted `done` into Stage 1 `in_review` (Code Reviewer).
        expect(bypassAttempt.body.status).toBe("in_review");
        expect(bypassAttempt.body.assigneeAgentId).toBe(seeded.reviewerId);
        expect(bypassAttempt.body.assigneeUserId).toBeNull();
        expect(bypassAttempt.body.executionPolicy?.stages).toHaveLength(2);
      });

      it("keeps executionPolicy intact on PR-linked, already-reviewed, custom-policy, or started issues when reassigned to a human", async () => {
        const seeded = await seedCompany({ includeBoardApprovalDefault: false });
        const engineer = await asAgent(seeded.companyId, seeded.engineerId);

        // 1. PR-linked unstarted issue keeps its inherited policy.
        const prCreated = await engineer.post(`/api/companies/${seeded.companyId}/issues`).send({
          title: "PR-linked issue",
          projectId: seeded.projectId,
          status: "todo",
          assigneeAgentId: seeded.engineerId,
        });
        expect(prCreated.status).toBe(201);
        await db.insert(issueWorkProducts).values({
          companyId: seeded.companyId,
          projectId: seeded.projectId,
          issueId: prCreated.body.id,
          type: "pull_request",
          provider: "github",
          externalId: "example/repo#901",
          title: "PR #901",
          status: "open",
          url: "https://github.com/example/repo/pull/901",
          isPrimary: true,
        });
        const prReassigned = await engineer.patch(`/api/issues/${prCreated.body.id}`).send({
          assigneeUserId: BOARD_USER_ID,
          assigneeAgentId: null,
        });
        expect(prReassigned.status, JSON.stringify(prReassigned.body)).toBe(200);
        expect(prReassigned.body.executionPolicy?.stages).toHaveLength(1);

        // 2. Issue with a recorded execution decision keeps its inherited policy.
        const reviewedCreated = await engineer.post(`/api/companies/${seeded.companyId}/issues`).send({
          title: "Already-reviewed issue",
          projectId: seeded.projectId,
          status: "todo",
          assigneeAgentId: seeded.engineerId,
        });
        expect(reviewedCreated.status).toBe(201);
        await db.insert(issueExecutionDecisions).values({
          companyId: seeded.companyId,
          issueId: reviewedCreated.body.id,
          stageId: reviewedCreated.body.executionPolicy.stages[0].id,
          stageType: "review",
          actorAgentId: seeded.reviewerId,
          outcome: "changes_requested",
          body: "Needs revision",
        });
        const reviewedReassigned = await engineer.patch(`/api/issues/${reviewedCreated.body.id}`).send({
          assigneeUserId: BOARD_USER_ID,
          assigneeAgentId: null,
        });
        expect(reviewedReassigned.status, JSON.stringify(reviewedReassigned.body)).toBe(200);
        expect(reviewedReassigned.body.executionPolicy?.stages).toHaveLength(1);

        // 3. Issue with custom (non-default) stages keeps its policy.
        const customCreated = await engineer.post(`/api/companies/${seeded.companyId}/issues`).send({
          title: "Custom-policy issue",
          projectId: seeded.projectId,
          status: "todo",
          assigneeAgentId: seeded.engineerId,
          executionPolicy: {
            stages: [
              { type: "review", participants: [{ type: "agent", agentId: seeded.reviewerId }] },
              { type: "approval", participants: [{ type: "user", userId: OTHER_BOARD_USER_ID }] },
            ],
          },
        });
        expect(customCreated.status).toBe(201);
        const customReassigned = await engineer.patch(`/api/issues/${customCreated.body.id}`).send({
          assigneeUserId: BOARD_USER_ID,
          assigneeAgentId: null,
        });
        expect(customReassigned.status, JSON.stringify(customReassigned.body)).toBe(200);
        expect(customReassigned.body.executionPolicy?.stages).toHaveLength(2);

        // 4. Started (in_progress) issue keeps its inherited policy.
        const startedCreated = await engineer.post(`/api/companies/${seeded.companyId}/issues`).send({
          title: "Started issue",
          projectId: seeded.projectId,
          status: "in_progress",
          assigneeAgentId: seeded.engineerId,
        });
        expect(startedCreated.status).toBe(201);
        const startedReassigned = await engineer.patch(`/api/issues/${startedCreated.body.id}`).send({
          assigneeUserId: BOARD_USER_ID,
          assigneeAgentId: null,
        });
        expect(startedReassigned.status, JSON.stringify(startedReassigned.body)).toBe(200);
        expect(startedReassigned.body.executionPolicy?.stages).toHaveLength(1);
      });

      it("fails fast with 422 execution_stage_unreachable when creating or PATCHing a user-assigned issue with a sole-owner approval stage", async () => {
        const seeded = await seedCompany({ includeBoardApprovalDefault: true });
        const engineer = await asAgent(seeded.companyId, seeded.engineerId);
        const board = asBoard(seeded.companyId, BOARD_USER_ID);

        // 1. POST /companies/:companyId/issues with assigneeUserId + sole-owner approval stage -> 422
        const badCreate = await engineer.post(`/api/companies/${seeded.companyId}/issues`).send({
          title: "Human task with self-approval deadlock",
          projectId: seeded.projectId,
          status: "todo",
          assigneeUserId: BOARD_USER_ID,
          executionPolicy: {
            stages: [
              { type: "review", participants: [{ type: "agent", agentId: seeded.reviewerId }] },
              { type: "approval", participants: [{ type: "user", userId: BOARD_USER_ID }] },
            ],
          },
        });
        expect(badCreate.status, JSON.stringify(badCreate.body)).toBe(422);
        expect(badCreate.body.details).toMatchObject({
          code: "execution_stage_unreachable",
          stageIndex: 1,
          stageType: "approval",
          reason: "executor_is_only_participant",
        });

        // 2. POST /issues/:id/children with assigneeUserId + sole-owner approval stage -> 422
        const parent = await engineer.post(`/api/companies/${seeded.companyId}/issues`).send({
          title: "Parent issue",
          projectId: seeded.projectId,
          status: "todo",
          assigneeAgentId: seeded.engineerId,
        });
        expect(parent.status).toBe(201);

        const badChild = await engineer.post(`/api/issues/${parent.body.id}/children`).send({
          title: "Child human task with self-approval deadlock",
          projectId: seeded.projectId,
          status: "todo",
          assigneeUserId: BOARD_USER_ID,
          executionPolicy: {
            stages: [
              { type: "approval", participants: [{ type: "user", userId: BOARD_USER_ID }] },
            ],
          },
        });
        expect(badChild.status, JSON.stringify(badChild.body)).toBe(422);
        expect(badChild.body.details).toMatchObject({
          code: "execution_stage_unreachable",
          stageIndex: 0,
          stageType: "approval",
          reason: "executor_is_only_participant",
        });

        // 3. PATCH attaching a sole-owner approval stage to an existing human-assigned issue -> 422
        const humanIssue = await engineer.post(`/api/companies/${seeded.companyId}/issues`).send({
          title: "Clean human handoff",
          projectId: seeded.projectId,
          status: "todo",
          assigneeUserId: BOARD_USER_ID,
        });
        expect(humanIssue.status).toBe(201);
        expect(humanIssue.body.executionPolicy).toBeNull();

        const badPolicyPatch = await engineer.patch(`/api/issues/${humanIssue.body.id}`).send({
          executionPolicy: {
            stages: [
              { type: "approval", participants: [{ type: "user", userId: BOARD_USER_ID }] },
            ],
          },
        });
        expect(badPolicyPatch.status, JSON.stringify(badPolicyPatch.body)).toBe(422);
        expect(badPolicyPatch.body.details).toMatchObject({
          code: "execution_stage_unreachable",
          stageIndex: 0,
          stageType: "approval",
          reason: "executor_is_only_participant",
        });

        // 4. PATCH reassigning a PR-linked issue with a sole-owner approval stage to that sole approver -> 422
        const prIssue = await engineer.post(`/api/companies/${seeded.companyId}/issues`).send({
          title: "PR issue with Board approval stage",
          projectId: seeded.projectId,
          status: "todo",
          assigneeAgentId: seeded.engineerId,
        });
        expect(prIssue.status).toBe(201);
        await db.insert(issueWorkProducts).values({
          companyId: seeded.companyId,
          projectId: seeded.projectId,
          issueId: prIssue.body.id,
          type: "pull_request",
          provider: "github",
          externalId: "example/repo#902",
          title: "PR #902",
          status: "open",
          url: "https://github.com/example/repo/pull/902",
          isPrimary: true,
        });

        const badReassign = await engineer.patch(`/api/issues/${prIssue.body.id}`).send({
          assigneeUserId: BOARD_USER_ID,
          assigneeAgentId: null,
        });
        expect(badReassign.status, JSON.stringify(badReassign.body)).toBe(422);
        expect(badReassign.body.details).toMatchObject({
          code: "execution_stage_unreachable",
          stageIndex: 1,
          stageType: "approval",
          reason: "executor_is_only_participant",
        });

        // 5. Multi-approver approval stage (including a second user) IS reachable -> succeeds (201)
        const multiApprover = await board.post(`/api/companies/${seeded.companyId}/issues`).send({
          title: "Human task with alternate approver",
          projectId: seeded.projectId,
          status: "todo",
          assigneeUserId: BOARD_USER_ID,
          executionPolicy: {
            stages: [
              {
                type: "approval",
                participants: [
                  { type: "user", userId: BOARD_USER_ID },
                  { type: "user", userId: OTHER_BOARD_USER_ID },
                ],
              },
            ],
          },
        });
        expect(multiApprover.status, JSON.stringify(multiApprover.body)).toBe(201);
      });
    });
  },
);
