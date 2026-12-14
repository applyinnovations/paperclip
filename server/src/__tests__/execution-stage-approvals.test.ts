import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  approvals,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  externalObjects,
  getEmbeddedPostgresTestSupport,
  issueApprovals,
  issueComments,
  issueExecutionDecisions,
  issueWorkProducts,
  issues,
  projects,
  startEmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import {
  formatIssueExecutionStageApprovalId,
  type IssueExecutionPolicy,
  type IssueExecutionState,
} from "@paperclipai/shared";
import { errorHandler } from "../middleware/error-handler.js";
import { heartbeatService } from "../services/heartbeat.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { approvalRoutes } from "../routes/approvals.js";
import { attentionService } from "../services/attention.js";
import {
  getPendingExecutionStageApproval,
  resolveExecutionStageApproval,
} from "../services/execution-stage-approvals.js";
import { ISSUE_EXECUTION_DECISION_RECORDED_ACTION } from "../services/issue-execution-decisions.js";
import { sidebarBadgeService } from "../services/sidebar-badges.js";

const externalUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping execution-stage approvals Postgres tests: ${support.reason}`);
}

const REVIEWED_SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

function createTestApp(db: ReturnType<typeof createDb>, companyId: string, userId = "board-user-1") {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId,
      companyIds: [companyId],
      source: "session",
      isInstanceAdmin: true,
    };
    next();
  });
  app.use("/api", approvalRoutes(db));
  app.use(errorHandler);
  return app;
}

describePostgres("unified execution-stage approvals", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let companyId: string;
  let projectId: string;
  let engineerId: string;
  let reviewerId: string;
  let app: express.Express;

  beforeAll(async () => {
    if (!externalUrl) {
      database = await startEmbeddedPostgresTestDatabase("exec-stage-approvals-");
    }
    db = createDb(externalUrl ?? database!.connectionString, { maxConnections: 2 });
    companyId = randomUUID();
    projectId = randomUUID();
    engineerId = randomUUID();
    reviewerId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Approval Test Org",
      issuePrefix: `AP${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Platform Core",
      status: "in_progress",
    });
    await db.insert(agents).values([
      {
        id: engineerId, companyId, name: "Backend Engineer", role: "engineer", adapterType: "process",
        adapterConfig: { command: process.execPath, args: ["-e", "process.exit(0)"] },
      },
      { id: reviewerId, companyId, name: "Code Reviewer", role: "qa" },
    ]);
    app = createTestApp(db, companyId);
  }, 90_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 }).catch(() => {});
    await database?.cleanup().catch(() => {});
  });

  async function seedPendingBoardIssue(opts: {
    identifier: string;
    title: string;
    priority?: "critical" | "high" | "medium" | "low";
    reviewCreatedAt?: Date;
    withPrWorkProduct?: boolean;
    stageParticipantType?: "user" | "agent";
    status?: string;
    reviewBrief?: string;
    description?: string;
    boardStageType?: "approval" | "review";
    requireReviewedSha?: boolean;
    stageAttemptId?: string | null;
  }) {
    const issueId = randomUUID();
    const reviewStageId = randomUUID();
    const boardStageId = randomUUID();
    const stageAttemptId = opts.stageAttemptId !== undefined ? opts.stageAttemptId : randomUUID();
    const reviewDecisionId = randomUUID();
    const participantType = opts.stageParticipantType ?? "user";

    const policy: IssueExecutionPolicy = {
      mode: "normal",
      commentRequired: true,
      stages: [
        {
          id: reviewStageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: reviewerId, userId: null }],
        },
        {
          id: boardStageId,
          type: opts.boardStageType ?? "approval",
          approvalsNeeded: 1,
          ...(opts.requireReviewedSha ? { requireReviewedSha: true } : {}),
          participants:
            participantType === "user"
              ? [{ id: randomUUID(), type: "user", agentId: null, userId: "board-user-1" }]
              : [{ id: randomUUID(), type: "agent", agentId: reviewerId, userId: null }],
        },
      ],
    };

    const state: IssueExecutionState = {
      status: "pending",
      currentStageId: boardStageId,
      currentStageAttemptId: stageAttemptId,
      currentStageIndex: 1,
      currentStageType: opts.boardStageType ?? "approval",
      currentParticipant:
        participantType === "user"
          ? { type: "user", agentId: null, userId: "board-user-1" }
          : { type: "agent", agentId: reviewerId, userId: null },
      returnAssignee: { type: "agent", agentId: engineerId, userId: null },
      reviewRequest: null,
      completedStageIds: [reviewStageId],
      lastDecisionId: reviewDecisionId,
      lastDecisionOutcome: "approved",
      completionRequested: true,
      cycleDecisionIds: [reviewDecisionId],
    };

    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      identifier: opts.identifier,
      title: opts.title,
      description: opts.description ?? `PR link: https://github.com/acme/platform/pull/42`,
      priority: opts.priority ?? "high",
      status: (opts.status ?? "in_review") as any,
      assigneeUserId: participantType === "user" ? "board-user-1" : null,
      assigneeAgentId: participantType === "agent" ? reviewerId : null,
      createdByAgentId: engineerId,
      executionPolicy: policy as unknown as Record<string, unknown>,
      executionState: state as unknown as Record<string, unknown>,
    });

    const brief =
      opts.reviewBrief ??
      [
        "### Board Approval Brief",
        "- **What this changes:** Enables safe automated rollouts.",
        "- **Why it's needed:** Eliminates manual release bottlenecks.",
        "- **Production impact & blast radius:** Affects deployment controller only; instant rollback.",
        "- **Risks & checks:** All 257 unit tests green.",
        "",
        `Reviewed-SHA: ${REVIEWED_SHA}`,
      ].join("\n");

    await db.insert(issueExecutionDecisions).values({
      id: reviewDecisionId,
      companyId,
      issueId,
      stageId: reviewStageId,
      stageType: "review",
      actorAgentId: reviewerId,
      actorUserId: null,
      outcome: "approved",
      body: brief,
      ...(opts.reviewCreatedAt ? { createdAt: opts.reviewCreatedAt } : {}),
    });

    if (opts.withPrWorkProduct) {
      await db.insert(issueWorkProducts).values({
        companyId,
        projectId,
        issueId,
        type: "pull_request",
        provider: "github",
        externalId: "42",
        title: "acme/platform#42",
        url: "https://github.com/acme/platform/pull/42",
        status: "open",
        reviewState: "approved",
        isPrimary: true,
      });
    }

    return {
      issueId,
      reviewStageId,
      boardStageId,
      stageAttemptId,
      approvalId: formatIssueExecutionStageApprovalId(issueId, boardStageId),
    };
  }

  it("projects pending human execution-stage approvals into /approvals and sidebar badges, while excluding agent stages", async () => {
    const human = await seedPendingBoardIssue({
      identifier: "AP-101",
      title: "Roll out unified approvals workflow",
      withPrWorkProduct: true,
    });
    const agentOnly = await seedPendingBoardIssue({
      identifier: "AP-102",
      title: "Agent-only review stage must not leak",
      stageParticipantType: "agent",
    });

    const listRes = await request(app).get(`/api/companies/${companyId}/approvals?status=pending`);
    expect(listRes.status).toBe(200);
    const items = listRes.body as Array<Record<string, any>>;

    const projected = items.find((item) => item.id === human.approvalId);
    expect(projected).toBeDefined();
    expect(projected!.type).toBe("issue_execution_stage");
    expect(projected!.status).toBe("pending");
    expect(projected!.payload).toMatchObject({
      issueId: human.issueId,
      identifier: "AP-101",
      title: "Roll out unified approvals workflow",
      priority: "high",
      projectName: "Platform Core",
      stageId: human.boardStageId,
      stageType: "approval",
      canRequestChanges: true,
    });
    expect(projected!.payload.latestReview).toMatchObject({
      actorAgentName: "Code Reviewer",
      reviewedSha: REVIEWED_SHA,
    });
    expect(projected!.payload.latestReview.body).toContain("Board Approval Brief");
    expect(projected!.payload.pullRequests).toHaveLength(1);
    expect(projected!.payload.pullRequests[0].url).toBe("https://github.com/acme/platform/pull/42");
    expect(projected!.payload.nextStepSummary).toContain("Release Manager");

    // Non-user (agent) stage must NEVER leak into the human Approvals queue.
    expect(items.some((item) => item.id === agentOnly.approvalId)).toBe(false);

    // Sidebar approvals badge includes the pending human stage and excludes the agent stage.
    const badges = await sidebarBadgeService(db).get(companyId);
    expect(badges.approvals).toBe(1);

    // Attention feed marks the pending human stage inlineResolvable with brief excerpt & approval payload.
    const feed = await attentionService(db).list(companyId, {
      all: true,
      allowUnscopedAll: true,
      userId: "board-user-1",
    });
    const attentionItem = feed.items.find((item) => item.subject.id === human.issueId);
    expect(attentionItem).toBeDefined();
    expect(attentionItem!.inlineResolvable).toBe(true);
    expect(attentionItem!.subject.metadata?.executionStageApprovalId).toBe(human.approvalId);
    expect(attentionItem!.detail?.kind === "generic" ? attentionItem!.detail.summaryExcerpt : "").toContain(
      "Enables safe automated rollouts",
    );

    // Clean up for subsequent tests.
    await db.delete(issues).where(eq(issues.id, human.issueId));
    await db.delete(issues).where(eq(issues.id, agentOnly.issueId));
  });

  it("attaches live GitHub mergeability / CI state from cached snapshots to the PR payload", async () => {
    const seeded = await seedPendingBoardIssue({
      identifier: "AP-150",
      title: "Live PR state",
      withPrWorkProduct: true,
    });
    const listLive = async () => {
      const res = await request(app).get(`/api/companies/${companyId}/approvals?status=pending`);
      expect(res.status).toBe(200);
      const item = (res.body as Array<Record<string, any>>).find((entry) => entry.id === seeded.approvalId);
      return item!.payload.pullRequests[0].live;
    };

    // No snapshot yet: live is null so the UI treats CI as unknown (Blocked / Stale).
    expect(await listLive()).toBeNull();

    const [snapshot] = await db.insert(externalObjects).values({
      companyId,
      providerKey: "github",
      objectType: "pull_request",
      externalId: "acme/platform#pull/42",
      statusKey: "open",
      statusLabel: "Open",
      statusCategory: "open",
      liveness: "fresh",
      lastResolvedAt: new Date("2026-11-30T04:00:00.000Z"),
      data: { provider: "github", state: "open", mergeable: false, mergeableState: "dirty", additions: 12, deletions: 4, changedFiles: 3 },
    }).returning();
    expect(await listLive()).toEqual({
      state: "open",
      mergeable: false,
      mergeableState: "dirty",
      checks: null,
      headSha: null,
      headChecksStale: false,
      additions: 12,
      deletions: 4,
      changedFiles: 3,
      lastResolvedAt: "2026-11-30T04:00:00.000Z",
    });

    const checks = {
      headSha: "abc123",
      state: "passing",
      passed: 2,
      failed: 0,
      pending: 0,
      failedNames: [],
      pendingNames: [],
      requiredContexts: ["ci / test", "ci / lint"],
      requiredApprovingReviewCount: 0,
      approvalGate: "failure",
      approvalGateRequired: true,
    };
    await db.update(externalObjects)
      .set({ data: { provider: "github", state: "open", headSha: "abc123", mergeable: true, mergeableState: "blocked", checks } })
      .where(eq(externalObjects.id, snapshot!.id));
    expect(await listLive()).toMatchObject({
      headSha: "abc123", headChecksStale: false, mergeable: true, mergeableState: "blocked", checks,
    });

    // Head advanced (push) but the cached checks/mergeability are still head
    // abc123's: none of it may vouch for the new head.
    await db.update(externalObjects)
      .set({ data: { provider: "github", state: "open", headSha: "def456", mergeable: true, mergeableState: "blocked", checks } })
      .where(eq(externalObjects.id, snapshot!.id));
    expect(await listLive()).toMatchObject({
      headSha: "def456", headChecksStale: true, mergeable: null, mergeableState: null, checks: null,
    });

    // Checks without a provable head are not trusted either.
    await db.update(externalObjects)
      .set({ data: { provider: "github", state: "open", mergeable: true, mergeableState: "blocked", checks } })
      .where(eq(externalObjects.id, snapshot!.id));
    expect(await listLive()).toMatchObject({ headChecksStale: true, checks: null, mergeableState: null });

    await db.delete(externalObjects).where(eq(externalObjects.id, snapshot!.id));
    await db.delete(issues).where(eq(issues.id, seeded.issueId));
  });

  it("lists the reviewed PR first when the description only mentions background PRs (APP-1974)", async () => {
    const sha = "0479cab1d2e3f4a5b6c7d8e9f001122334455667";
    const seeded = await seedPendingBoardIssue({
      identifier: "AP-1974",
      title: "Tighten egress",
      reviewBrief: [
        "### Board Approval Brief",
        "- **Change (infrastructure#291):** tightens egress policy.",
        "",
        `Reviewed-SHA: ${sha}`,
      ].join("\n"),
    });
    await db
      .update(issues)
      .set({
        description: [
          "Background: https://github.com/acme/infrastructure/pull/290",
          "and https://github.com/acme/infrastructure/pull/289",
        ].join("\n"),
      })
      .where(eq(issues.id, seeded.issueId));
    await db.insert(issueComments).values([
      {
        companyId,
        issueId: seeded.issueId,
        authorAgentId: engineerId,
        body: "PR: https://github.com/acme/infrastructure/pull/291",
      },
      {
        companyId,
        issueId: seeded.issueId,
        authorAgentId: engineerId,
        body: "No PR link in this comment.",
      },
    ]);
    const [snapshot] = await db.insert(externalObjects).values({
      companyId,
      providerKey: "github",
      objectType: "pull_request",
      externalId: "acme/infrastructure#pull/291",
      statusKey: "open",
      statusLabel: "Open",
      statusCategory: "open",
      liveness: "fresh",
      data: { provider: "github", state: "open", headSha: sha },
    }).returning();

    const approval = await getPendingExecutionStageApproval(db, seeded.issueId, seeded.boardStageId);
    const payload = approval!.payload as Record<string, any>;
    expect(payload.latestReview.reviewedSha).toBe(sha);
    expect(payload.pullRequests.map((pr: any) => `${pr.repository}#${pr.number}`)).toEqual([
      "acme/infrastructure#291",
      "acme/infrastructure#290",
      "acme/infrastructure#289",
    ]);
    expect(payload.pullRequests[0]).toMatchObject({
      url: "https://github.com/acme/infrastructure/pull/291",
      live: { headSha: sha, state: "open" },
    });

    await db.delete(externalObjects).where(eq(externalObjects.id, snapshot!.id));
    await db.delete(issues).where(eq(issues.id, seeded.issueId));
  });

  it("approving from /api/approvals/:id/approve updates executionState, records decision + activity, and clears the queue", async () => {
    const seeded = await seedPendingBoardIssue({
      identifier: "AP-103",
      title: "Approve from unified queue",
    });

    const approveRes = await request(app)
      .post(`/api/approvals/${encodeURIComponent(seeded.approvalId)}/approve`)
      .send({ decisionNote: "Ship it." });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.status).toBe("approved");
    expect(approveRes.body.decisionNote).toBe("Ship it.");

    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    expect(updatedIssue!.status).toBe("done");
    expect((updatedIssue!.executionState as any)?.status).toBe("completed");
    expect((updatedIssue!.executionState as any)?.lastDecisionOutcome).toBe("approved");

    const decisions = await db
      .select()
      .from(issueExecutionDecisions)
      .where(
        and(
          eq(issueExecutionDecisions.issueId, seeded.issueId),
          eq(issueExecutionDecisions.stageId, seeded.boardStageId),
        ),
      );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.outcome).toBe("approved");
    expect(decisions[0]!.actorUserId).toBe("board-user-1");
    expect(decisions[0]!.body).toBe("Ship it.");

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, seeded.issueId));
    expect(comments.some((c) => c.body === "Ship it.")).toBe(true);

    const events = await db
      .select()
      .from(activityLog)
      .where(
        and(
          eq(activityLog.entityId, seeded.issueId),
          eq(activityLog.action, ISSUE_EXECUTION_DECISION_RECORDED_ACTION),
        ),
      );
    expect(events).toHaveLength(1);

    // Zero split-brain: immediately gone from pending approvals and sidebar badges.
    const afterList = await request(app).get(`/api/companies/${companyId}/approvals?status=pending`);
    expect(afterList.body.some((item: any) => item.id === seeded.approvalId)).toBe(false);
    expect((await sidebarBadgeService(db).get(companyId)).approvals).toBe(0);

    await db.delete(issues).where(eq(issues.id, seeded.issueId));
  });

  it("enforces expectedExecutionStageId and expectedExecutionStageAttemptId stage fencing on /api/approvals/:id/(approve|request-revision)", async () => {
    const attempt1Id = randomUUID();
    const attempt2Id = randomUUID();
    const seeded = await seedPendingBoardIssue({
      identifier: "AP-6914",
      title: "Fenced board approval from Approvals queue",
      stageAttemptId: attempt1Id,
    });

    try {
      // Projected approval payload exposes stageAttemptId for the Approvals UI fence.
      const detailRes = await request(app).get(`/api/approvals/${encodeURIComponent(seeded.approvalId)}`);
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.payload).toMatchObject({
        stageId: seeded.boardStageId,
        stageAttemptId: attempt1Id,
      });

      // Attempt id without expectedExecutionStageId is rejected with 422.
      const missingStageRes = await request(app)
        .post(`/api/approvals/${encodeURIComponent(seeded.approvalId)}/approve`)
        .send({ decisionNote: "Missing stage id", expectedExecutionStageAttemptId: attempt1Id });
      expect(missingStageRes.status).toBe(422);

      // Mismatched expectedExecutionStageId returns 409 execution_stage_changed without writes.
      const wrongStageRes = await request(app)
        .post(`/api/approvals/${encodeURIComponent(seeded.approvalId)}/approve`)
        .send({
          decisionNote: "Wrong stage",
          expectedExecutionStageId: randomUUID(),
          expectedExecutionStageAttemptId: attempt1Id,
        });
      expect(wrongStageRes.status).toBe(409);
      expect(wrongStageRes.body.details).toMatchObject({ code: "execution_stage_changed" });

      // Stale attempt id on the same stage (e.g. tab from round 1 after resubmit) returns 409 execution_stage_changed.
      const staleAttemptRes = await request(app)
        .post(`/api/approvals/${encodeURIComponent(seeded.approvalId)}/request-revision`)
        .send({
          decisionNote: "Stale revision request from prior round",
          expectedExecutionStageId: seeded.boardStageId,
          expectedExecutionStageAttemptId: attempt2Id,
        });
      expect(staleAttemptRes.status).toBe(409);
      expect(staleAttemptRes.body.details).toMatchObject({
        code: "execution_stage_changed",
        expectedExecutionStageId: seeded.boardStageId,
        expectedExecutionStageAttemptId: attempt2Id,
        currentStageId: seeded.boardStageId,
        currentStageAttemptId: attempt1Id,
      });

      // Another board member submitting with expectedExecutionStageId gets 409 participant mismatch.
      const otherBoardApp = createTestApp(db, companyId, "other-board-member");
      const otherUserRes = await request(otherBoardApp)
        .post(`/api/approvals/${encodeURIComponent(seeded.approvalId)}/approve`)
        .send({
          decisionNote: "Not the active approver",
          expectedExecutionStageId: seeded.boardStageId,
          expectedExecutionStageAttemptId: attempt1Id,
        });
      expect(otherUserRes.status).toBe(409);
      expect(otherUserRes.body.details).toMatchObject({
        code: "execution_stage_participant_mismatch",
        expectedExecutionStageId: seeded.boardStageId,
        expectedExecutionStageAttemptId: attempt1Id,
      });

      // Zero comments or decisions were written by any rejected fenced attempt.
      const commentsBefore = await db.select().from(issueComments).where(eq(issueComments.issueId, seeded.issueId));
      expect(commentsBefore).toHaveLength(0);

      // Matching stage + attempt + active participant succeeds atomically.
      const approveRes = await request(app)
        .post(`/api/approvals/${encodeURIComponent(seeded.approvalId)}/approve`)
        .send({
          decisionNote: "Approved with matching stage fence.",
          expectedExecutionStageId: seeded.boardStageId,
          expectedExecutionStageAttemptId: attempt1Id,
        });
      expect(approveRes.status, JSON.stringify(approveRes.body)).toBe(200);
      expect(approveRes.body.status).toBe("approved");

      // Duplicate / stale submit after resolution returns 409 execution_stage_changed (not 404 or 200).
      const duplicateRes = await request(app)
        .post(`/api/approvals/${encodeURIComponent(seeded.approvalId)}/approve`)
        .send({
          decisionNote: "Duplicate click",
          expectedExecutionStageId: seeded.boardStageId,
          expectedExecutionStageAttemptId: attempt1Id,
        });
      expect(duplicateRes.status).toBe(409);
      expect(duplicateRes.body.details).toMatchObject({
        code: "execution_stage_changed",
        expectedExecutionStageId: seeded.boardStageId,
        expectedExecutionStageAttemptId: attempt1Id,
      });
    } finally {
      await db.delete(issues).where(eq(issues.id, seeded.issueId));
    }
  });

  it("Board approve on a requireReviewedSha review stage waives Reviewed-SHA only when the issue has no linked PR (APP-2025)", async () => {
    const noPr = await seedPendingBoardIssue({
      identifier: "AP-2025A",
      title: "RFC: scheduler redesign",
      description: "Design document for the scheduler; no code change.",
      boardStageType: "review",
      requireReviewedSha: true,
      reviewBrief: "RFC reviewed; reads well.",
    });
    const okRes = await request(app)
      .post(`/api/approvals/${encodeURIComponent(noPr.approvalId)}/approve`)
      .send({});
    expect(okRes.status, JSON.stringify(okRes.body)).toBe(200);
    expect(okRes.body.status).toBe("approved");
    const [approvedIssue] = await db.select().from(issues).where(eq(issues.id, noPr.issueId));
    expect((approvedIssue!.executionState as any)?.status).toBe("completed");

    const prBacked = await seedPendingBoardIssue({
      identifier: "AP-2025B",
      title: "Ship the scheduler",
      boardStageType: "review",
      requireReviewedSha: true,
      withPrWorkProduct: true,
    });
    const rejected = await request(app)
      .post(`/api/approvals/${encodeURIComponent(prBacked.approvalId)}/approve`)
      .send({ decisionNote: "Looks good." });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(422);
    expect(rejected.body.details).toMatchObject({ code: "reviewed_sha_required", stageId: prBacked.boardStageId });

    const accepted = await request(app)
      .post(`/api/approvals/${encodeURIComponent(prBacked.approvalId)}/approve`)
      .send({ decisionNote: `Looks good.\n\nReviewed-SHA: ${REVIEWED_SHA}` });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);

    await db.delete(issues).where(eq(issues.id, noPr.issueId));
    await db.delete(issues).where(eq(issues.id, prBacked.issueId));
  });

  it("requesting changes from /api/approvals/:id/request-revision requires a note and returns the issue to in_progress", async () => {
    const [user] = await db.insert(authUsers).values({
      id: "board-user-1", name: "Reviewer", email: `${companyId}@example.test`,
      createdAt: new Date(), updatedAt: new Date(),
    }).onConflictDoNothing().returning();
    const [actor] = await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "board-user-1", status: "active", membershipRole: "owner",
    }).returning();
    const seeded = await seedPendingBoardIssue({
      identifier: "AP-104",
      title: "Request changes from unified queue",
    });

    const emptyRes = await request(app)
      .post(`/api/approvals/${encodeURIComponent(seeded.approvalId)}/request-revision`)
      .send({ decisionNote: "   " });
    expect(emptyRes.status).toBe(422);

    const revRes = await request(app)
      .post(`/api/approvals/${encodeURIComponent(seeded.approvalId)}/request-revision`)
      .send({ decisionNote: "Please add rollback steps before merging." });
    expect(revRes.status).toBe(200);
    expect(revRes.body.status).toBe("revision_requested");

    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    expect(updatedIssue!.status).toBe("in_progress");
    expect(updatedIssue!.assigneeAgentId).toBe(engineerId);
    expect((updatedIssue!.executionState as any)?.status).toBe("changes_requested");
    expect((updatedIssue!.executionState as any)?.lastDecisionOutcome).toBe("changes_requested");

    const afterList = await request(app).get(`/api/companies/${companyId}/approvals?status=pending`);
    expect(afterList.body.some((item: any) => item.id === seeded.approvalId)).toBe(false);

    // The response precedes dispatch. A concurrent DELETE can hold the
    // second pool connection while the wake transaction still locks this issue.
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    const wakes = await db.select({ payload: agentWakeupRequests.payload })
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.companyId, companyId),
        eq(agentWakeupRequests.agentId, engineerId),
        eq(agentWakeupRequests.reason, "execution_changes_requested"),
      ));
    expect(wakes.map(wake => wake.payload?.issueId)).toEqual([seeded.issueId]);

    await db.delete(companyMemberships).where(eq(companyMemberships.id, actor!.id));
    if (user) await db.delete(authUsers).where(eq(authUsers.id, user.id));
    await db.delete(issues).where(eq(issues.id, seeded.issueId));
  });

  it("commits the decision and returns without awaiting the downstream agent wakeup", async () => {
    const seeded = await seedPendingBoardIssue({
      identifier: "AP-107",
      title: "Decision returns before slow wakeup",
    });
    const beforeSnapshot = await getPendingExecutionStageApproval(db, seeded.issueId, seeded.boardStageId);
    expect(beforeSnapshot).not.toBeNull();

    // A wakeup that never settles stands in for a slow heartbeat dispatch.
    const wakeup = vi.fn(() => new Promise<never>(() => {}));
    const result = await resolveExecutionStageApproval(db, {
      issueId: seeded.issueId,
      expectedStageId: seeded.boardStageId,
      action: "request_changes",
      decisionNote: "Please add a rollback note.",
      actor: { actorType: "user", actorId: "board-user-1", agentId: null, runId: null },
      allowBoardOverride: true,
      heartbeat: { wakeup } as any,
      beforeSnapshot,
    });

    expect(result.approval.status).toBe("revision_requested");
    expect((result.approval.payload as any).title).toBe("Decision returns before slow wakeup");
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    expect(updatedIssue!.status).toBe("in_progress");
    expect((updatedIssue!.executionState as any)?.status).toBe("changes_requested");
    await vi.waitFor(() => {
      expect(wakeup).toHaveBeenCalledWith(
        engineerId,
        expect.objectContaining({ reason: "execution_changes_requested" }),
      );
    });

    await db.delete(issues).where(eq(issues.id, seeded.issueId));
  });

  it("resolves Approve (including human handoff) and Request changes without deadlocking when maxConnections=1", async () => {
    const secondBoardUserId = "board-user-2";
    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: "board-user-1",
        status: "active",
        membershipRole: "owner",
      },
      {
        companyId,
        principalType: "user",
        principalId: secondBoardUserId,
        status: "active",
        membershipRole: "member",
      },
    ]);

    const handoffIssueId = randomUUID();
    const stage1Id = randomUUID();
    const stage2Id = randomUUID();
    const handoffPolicy: IssueExecutionPolicy = {
      mode: "normal",
      commentRequired: true,
      stages: [
        {
          id: stage1Id,
          type: "approval",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "user", agentId: null, userId: "board-user-1" }],
        },
        {
          id: stage2Id,
          type: "approval",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "user", agentId: null, userId: secondBoardUserId }],
        },
      ],
    };
    const handoffState: IssueExecutionState = {
      status: "pending",
      currentStageId: stage1Id,
      currentStageIndex: 0,
      currentStageType: "approval",
      currentParticipant: { type: "user", agentId: null, userId: "board-user-1" },
      returnAssignee: { type: "agent", agentId: engineerId, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
      completionRequested: true,
      cycleDecisionIds: [],
    };
    await db.insert(issues).values({
      id: handoffIssueId,
      companyId,
      projectId,
      identifier: "AP-105",
      title: "Single-connection human handoff approval",
      priority: "high",
      status: "in_review",
      assigneeUserId: "board-user-1",
      assigneeAgentId: null,
      createdByAgentId: engineerId,
      executionPolicy: handoffPolicy as unknown as Record<string, unknown>,
      executionState: handoffState as unknown as Record<string, unknown>,
    });

    const returnIssueId = randomUUID();
    const returnStageId = randomUUID();
    const returnPolicy: IssueExecutionPolicy = {
      mode: "normal",
      commentRequired: true,
      stages: [
        {
          id: returnStageId,
          type: "approval",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "user", agentId: null, userId: "board-user-1" }],
        },
      ],
    };
    const returnState: IssueExecutionState = {
      status: "pending",
      currentStageId: returnStageId,
      currentStageIndex: 0,
      currentStageType: "approval",
      currentParticipant: { type: "user", agentId: null, userId: "board-user-1" },
      returnAssignee: { type: "user", agentId: null, userId: secondBoardUserId },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
      completionRequested: true,
      cycleDecisionIds: [],
    };
    await db.insert(issues).values({
      id: returnIssueId,
      companyId,
      projectId,
      identifier: "AP-106",
      title: "Single-connection request changes to human assignee",
      priority: "medium",
      status: "in_review",
      assigneeUserId: "board-user-1",
      assigneeAgentId: null,
      createdByAgentId: engineerId,
      executionPolicy: returnPolicy as unknown as Record<string, unknown>,
      executionState: returnState as unknown as Record<string, unknown>,
    });

    const singleConnDb = createDb(externalUrl ?? database!.connectionString, {
      maxConnections: 1,
    });
    const singleConnApp = createTestApp(singleConnDb, companyId, "board-user-1");
    try {
      const stage1ApprovalId = formatIssueExecutionStageApprovalId(handoffIssueId, stage1Id);
      const approveRes = await request(singleConnApp)
        .post(`/api/approvals/${encodeURIComponent(stage1ApprovalId)}/approve`)
        .send({ decisionNote: "LGTM — handing off to stage 2 human approver." });
      expect(approveRes.status).toBe(200);
      expect(approveRes.body.status).toBe("approved");

      const [updatedHandoff] = await singleConnDb
        .select()
        .from(issues)
        .where(eq(issues.id, handoffIssueId));
      expect(updatedHandoff!.status).toBe("in_review");
      expect(updatedHandoff!.assigneeUserId).toBe(secondBoardUserId);
      expect((updatedHandoff!.executionState as any)?.currentStageId).toBe(stage2Id);

      const returnApprovalId = formatIssueExecutionStageApprovalId(returnIssueId, returnStageId);
      const revRes = await request(singleConnApp)
        .post(`/api/approvals/${encodeURIComponent(returnApprovalId)}/request-revision`)
        .send({ decisionNote: "Need clarification on rollout plan." });
      expect(revRes.status).toBe(200);
      expect(revRes.body.status).toBe("revision_requested");

      const [updatedReturn] = await singleConnDb
        .select()
        .from(issues)
        .where(eq(issues.id, returnIssueId));
      expect(updatedReturn!.status).toBe("in_progress");
      expect(updatedReturn!.assigneeUserId).toBe(secondBoardUserId);
    } finally {
      await singleConnDb.$client.end({ timeout: 0 }).catch(() => {});
      await db.delete(issues).where(eq(issues.id, handoffIssueId));
      await db.delete(issues).where(eq(issues.id, returnIssueId));
      await db.delete(companyMemberships).where(eq(companyMemberships.companyId, companyId));
    }
  });

  it("scopes latestReview to the active review cycle (shows escalated changes_requested, never stale prior-cycle approvals)", async () => {
    const escalatedIssueId = randomUUID();
    const reviewStageId = randomUUID();
    const escalatedStageId = randomUUID();
    const oldCycleApprovedId = randomUUID();
    const currentCycleChangesId = randomUUID();
    const oldSha = "1111111111111111111111111111111111111111";

    const escalatedPolicy: IssueExecutionPolicy = {
      mode: "normal",
      commentRequired: true,
      stages: [
        {
          id: reviewStageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: reviewerId, userId: null }],
        },
        {
          id: escalatedStageId,
          type: "approval",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "user", agentId: null, userId: "board-user-1" }],
        },
      ],
    };
    const escalatedState: IssueExecutionState = {
      status: "pending",
      currentStageId: escalatedStageId,
      currentStageIndex: 1,
      currentStageType: "approval",
      currentParticipant: { type: "user", agentId: null, userId: "board-user-1" },
      returnAssignee: { type: "agent", agentId: engineerId, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: currentCycleChangesId,
      lastDecisionOutcome: "changes_requested",
      completionRequested: true,
      cycleDecisionIds: [currentCycleChangesId],
    };

    await db.insert(issues).values({
      id: escalatedIssueId,
      companyId,
      projectId,
      identifier: "AP-107",
      title: "Escalated after review round cap",
      priority: "high",
      status: "in_review",
      assigneeUserId: "board-user-1",
      assigneeAgentId: null,
      createdByAgentId: engineerId,
      executionPolicy: escalatedPolicy as unknown as Record<string, unknown>,
      executionState: escalatedState as unknown as Record<string, unknown>,
    });

    await db.insert(issueExecutionDecisions).values([
      {
        id: oldCycleApprovedId,
        companyId,
        issueId: escalatedIssueId,
        stageId: reviewStageId,
        stageType: "review",
        outcome: "approved",
        body: `Stale cycle 1 approval brief.\nReviewed-SHA: ${oldSha}`,
        actorAgentId: reviewerId,
        actorUserId: null,
        createdAt: new Date("2026-11-28T10:00:00Z"),
      },
      {
        id: currentCycleChangesId,
        companyId,
        issueId: escalatedIssueId,
        stageId: reviewStageId,
        stageType: "review",
        outcome: "changes_requested",
        body: "Round cap exhausted: migration still lacks downgrade guard.",
        actorAgentId: reviewerId,
        actorUserId: null,
        createdAt: new Date("2026-11-29T10:00:00Z"),
      },
    ]);

    // Reopened issue whose new cycle has only a human gate and empty cycleDecisionIds: []
    // must NOT inherit an unrelated historical approval brief.
    const reopenedIssueId = randomUUID();
    const reopenedGateStageId = randomUUID();
    const historicalDecisionId = randomUUID();
    const reopenedPolicy: IssueExecutionPolicy = {
      mode: "normal",
      commentRequired: true,
      stages: [
        {
          id: reopenedGateStageId,
          type: "approval",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "user", agentId: null, userId: "board-user-1" }],
        },
      ],
    };
    const reopenedState: IssueExecutionState = {
      status: "pending",
      currentStageId: reopenedGateStageId,
      currentStageIndex: 0,
      currentStageType: "approval",
      currentParticipant: { type: "user", agentId: null, userId: "board-user-1" },
      returnAssignee: { type: "agent", agentId: engineerId, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
      completionRequested: true,
      cycleDecisionIds: [],
    };
    await db.insert(issues).values({
      id: reopenedIssueId,
      companyId,
      projectId,
      identifier: "AP-108",
      title: "Reopened human-only gate issue",
      description: "Fresh scope after reopen.",
      priority: "medium",
      status: "in_review",
      assigneeUserId: "board-user-1",
      assigneeAgentId: null,
      createdByAgentId: engineerId,
      executionPolicy: reopenedPolicy as unknown as Record<string, unknown>,
      executionState: reopenedState as unknown as Record<string, unknown>,
    });
    await db.insert(issueExecutionDecisions).values({
      id: historicalDecisionId,
      companyId,
      issueId: reopenedIssueId,
      stageId: randomUUID(),
      stageType: "review",
      outcome: "approved",
      body: `Unrelated old cycle brief.\nReviewed-SHA: ${oldSha}`,
      actorAgentId: reviewerId,
      actorUserId: null,
      createdAt: new Date("2026-11-20T10:00:00Z"),
    });

    try {
      const listRes = await request(app).get(
        `/api/companies/${companyId}/approvals?status=pending`,
      );
      expect(listRes.status).toBe(200);
      const items = listRes.body as Array<Record<string, any>>;

      const escalatedApproval = items.find(
        (item) => item.id === formatIssueExecutionStageApprovalId(escalatedIssueId, escalatedStageId),
      );
      expect(escalatedApproval).toBeDefined();
      expect(escalatedApproval!.payload.latestReview.decisionId).toBe(currentCycleChangesId);
      expect(escalatedApproval!.payload.latestReview.outcome).toBe("changes_requested");
      expect(escalatedApproval!.payload.latestReview.body).toContain("migration still lacks downgrade guard");
      expect(escalatedApproval!.payload.latestReview.reviewedSha).toBeNull();

      const reopenedApproval = items.find(
        (item) => item.id === formatIssueExecutionStageApprovalId(reopenedIssueId, reopenedGateStageId),
      );
      expect(reopenedApproval).toBeDefined();
      expect(reopenedApproval!.payload.latestReview).toBeNull();
    } finally {
      await db.delete(issues).where(eq(issues.id, escalatedIssueId));
      await db.delete(issues).where(eq(issues.id, reopenedIssueId));
    }
  });

  it("never projects a changes-requested review handed to a human as an approval card", async () => {
    const reviewStageId = randomUUID();
    const policy: IssueExecutionPolicy = {
      mode: "normal",
      commentRequired: true,
      stages: [
        {
          id: reviewStageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: reviewerId, userId: null }],
        },
      ],
    };
    const pendingOnHuman = (overrides: Partial<IssueExecutionState>): IssueExecutionState => ({
      status: "pending",
      currentStageId: reviewStageId,
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "user", agentId: null, userId: "board-user-1" },
      returnAssignee: { type: "agent", agentId: engineerId, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: "changes_requested",
      changesRequestedCount: 3,
      ...overrides,
    });
    const insertIssue = (identifier: string, state: IssueExecutionState) => {
      const id = randomUUID();
      return db.insert(issues).values({
        id,
        companyId,
        projectId,
        identifier,
        title: identifier,
        priority: "high",
        status: "in_review",
        assigneeUserId: "board-user-1",
        assigneeAgentId: null,
        createdByAgentId: engineerId,
        executionPolicy: policy as unknown as Record<string, unknown>,
        executionState: state as unknown as Record<string, unknown>,
      }).then(() => id);
    };
    const badgesBefore = await sidebarBadgeService(db).get(companyId);
    // Agent review rounds ran out with changes still requested.
    const exhaustedId = await insertIssue("AP-120", pendingOnHuman({}));
    // A human reviewer's own changes request resets the counter, so their
    // re-review after resubmission is still an approval card.
    const humanRereviewId = await insertIssue("AP-121", pendingOnHuman({ changesRequestedCount: 0 }));

    try {
      const exhaustedApprovalId = formatIssueExecutionStageApprovalId(exhaustedId, reviewStageId);
      const humanRereviewApprovalId = formatIssueExecutionStageApprovalId(humanRereviewId, reviewStageId);

      const listRes = await request(app).get(`/api/companies/${companyId}/approvals?status=pending`);
      expect(listRes.status).toBe(200);
      const ids = (listRes.body as Array<{ id: string }>).map((item) => item.id);
      expect(ids).not.toContain(exhaustedApprovalId);
      expect(ids).toContain(humanRereviewApprovalId);

      const badges = await sidebarBadgeService(db).get(companyId);
      expect(badges.approvals).toBe(badgesBefore.approvals + 1);

      const detailRes = await request(app).get(`/api/approvals/${exhaustedApprovalId}`);
      expect(detailRes.status).toBe(404);

      // The human still sees it in the Inbox as their task, not an approve card.
      const feed = await attentionService(db).list(companyId, {
        all: true,
        allowUnscopedAll: true,
        userId: "board-user-1",
      });
      const item = feed.items.find((entry) => entry.subject.id === exhaustedId);
      expect(item).toBeDefined();
      expect(item!.inlineResolvable).toBe(false);
      expect(item!.subject.metadata?.executionStageApprovalId).toBeUndefined();
    } finally {
      await db.delete(issues).where(eq(issues.id, exhaustedId));
      await db.delete(issues).where(eq(issues.id, humanRereviewId));
    }
  });

  it("orders unified pending Board approvals severity-first across regular issue-linked approvals, execution-stage approvals, and unlinked approvals (APP-5527)", async () => {
    const stageLowOld = await seedPendingBoardIssue({
      identifier: "AP-501",
      title: "Old low stage approval",
      priority: "low",
      reviewCreatedAt: new Date("2026-11-01T00:00:00Z"),
    });
    const stageHighNew = await seedPendingBoardIssue({
      identifier: "AP-502",
      title: "New high stage approval",
      priority: "high",
      reviewCreatedAt: new Date("2026-11-10T00:00:00Z"),
    });
    const stageCritNew = await seedPendingBoardIssue({
      identifier: "AP-503",
      title: "New critical stage approval",
      priority: "critical",
      reviewCreatedAt: new Date("2026-11-12T00:00:00Z"),
    });

    const regularCritIssueId = randomUUID();
    const regularHighIssueId = randomUUID();
    const regularMedIssueId = randomUUID();
    const regularLowIssueId = randomUUID();
    await db.insert(issues).values([
      { id: regularCritIssueId, companyId, projectId, identifier: "AP-510", title: "Critical outage", priority: "critical", status: "in_review" },
      { id: regularHighIssueId, companyId, projectId, identifier: "AP-511", title: "High bug", priority: "high", status: "in_review" },
      { id: regularMedIssueId, companyId, projectId, identifier: "AP-512", title: "Medium task", priority: "medium", status: "in_review" },
      { id: regularLowIssueId, companyId, projectId, identifier: "AP-513", title: "Low cleanup", priority: "low", status: "in_review" },
    ]);

    const regUnlinkedId = randomUUID();
    const regMedId = randomUUID();
    const regHighMultiId = randomUUID();
    const regCritId = randomUUID();
    const resolvedCritId = randomUUID();
    const resolvedLowNewerId = randomUUID();

    await db.insert(approvals).values([
      {
        id: regUnlinkedId,
        companyId,
        type: "hire_agent",
        status: "pending",
        payload: { name: "Old Unlinked Hire" },
        createdAt: new Date("2026-10-15T00:00:00Z"),
        updatedAt: new Date("2026-10-15T00:00:00Z"),
      },
      {
        id: regMedId,
        companyId,
        type: "approve_ceo_strategy",
        status: "pending",
        payload: { title: "Old Medium Regular Approval" },
        createdAt: new Date("2026-10-20T00:00:00Z"),
        updatedAt: new Date("2026-10-20T00:00:00Z"),
      },
      {
        // Linked to both a low and a high issue: highest linked severity ("high") must win.
        id: regHighMultiId,
        companyId,
        type: "approve_ceo_strategy",
        status: "pending",
        payload: { title: "Older High Multi-Issue Approval" },
        createdAt: new Date("2026-11-05T00:00:00Z"),
        updatedAt: new Date("2026-11-05T00:00:00Z"),
      },
      {
        id: regCritId,
        companyId,
        type: "approve_ceo_strategy",
        status: "pending",
        payload: { title: "Older Critical Regular Approval" },
        createdAt: new Date("2026-11-09T00:00:00Z"),
        updatedAt: new Date("2026-11-09T00:00:00Z"),
      },
      {
        id: resolvedCritId,
        companyId,
        type: "approve_ceo_strategy",
        status: "approved",
        payload: { title: "Resolved Critical Older" },
        createdAt: new Date("2026-11-01T00:00:00Z"),
        updatedAt: new Date("2026-11-02T00:00:00Z"),
      },
      {
        id: resolvedLowNewerId,
        companyId,
        type: "approve_ceo_strategy",
        status: "approved",
        payload: { title: "Resolved Low Newer" },
        createdAt: new Date("2026-11-14T00:00:00Z"),
        updatedAt: new Date("2026-11-15T00:00:00Z"),
      },
    ]);

    await db.insert(issueApprovals).values([
      { companyId, issueId: regularMedIssueId, approvalId: regMedId },
      { companyId, issueId: regularLowIssueId, approvalId: regHighMultiId },
      { companyId, issueId: regularHighIssueId, approvalId: regHighMultiId },
      { companyId, issueId: regularCritIssueId, approvalId: regCritId },
      { companyId, issueId: regularCritIssueId, approvalId: resolvedCritId },
      { companyId, issueId: regularLowIssueId, approvalId: resolvedLowNewerId },
    ]);

    try {
      const pendingRes = await request(app).get(`/api/companies/${companyId}/approvals?status=pending`);
      expect(pendingRes.status).toBe(200);
      const pendingItems = pendingRes.body as Array<{ id: string; linkedIssuePriority?: string | null }>;
      expect(pendingItems.map((entry) => entry.id)).toEqual([
        regCritId,
        stageCritNew.approvalId,
        regHighMultiId,
        stageHighNew.approvalId,
        regMedId,
        stageLowOld.approvalId,
        regUnlinkedId,
      ]);
      expect(pendingItems.map((entry) => entry.linkedIssuePriority)).toEqual([
        "critical",
        "critical",
        "high",
        "high",
        "medium",
        "low",
        null,
      ]);

      // Full list (no status filter): pending items severity-first, followed by resolved history newest-first.
      const allRes = await request(app).get(`/api/companies/${companyId}/approvals`);
      expect(allRes.status).toBe(200);
      const allItems = allRes.body as Array<{ id: string }>;
      expect(allItems.map((entry) => entry.id)).toEqual([
        regCritId,
        stageCritNew.approvalId,
        regHighMultiId,
        stageHighNew.approvalId,
        regMedId,
        stageLowOld.approvalId,
        regUnlinkedId,
        resolvedLowNewerId,
        resolvedCritId,
      ]);

      // Resolved-only filter keeps history newest-first.
      const approvedRes = await request(app).get(`/api/companies/${companyId}/approvals?status=approved`);
      expect(approvedRes.status).toBe(200);
      expect((approvedRes.body as Array<{ id: string }>).map((entry) => entry.id)).toEqual([
        resolvedLowNewerId,
        resolvedCritId,
      ]);
    } finally {
      for (const id of [regUnlinkedId, regMedId, regHighMultiId, regCritId, resolvedCritId, resolvedLowNewerId]) {
        await db.delete(approvals).where(eq(approvals.id, id));
      }
      for (const id of [
        stageLowOld.issueId,
        stageHighNew.issueId,
        stageCritNew.issueId,
        regularCritIssueId,
        regularHighIssueId,
        regularMedIssueId,
        regularLowIssueId,
      ]) {
        await db.delete(issues).where(eq(issues.id, id));
      }
    }
  });

  it("never projects a review loop blocked on a human as an approval card", async () => {
    const reviewStageId = randomUUID();
    const policy: IssueExecutionPolicy = {
      mode: "normal",
      commentRequired: true,
      stages: [
        {
          id: reviewStageId,
          type: "review",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: reviewerId, userId: null }],
        },
      ],
    };
    // What an exhausted agent review loop with no agent manager leaves behind.
    const blockedState: IssueExecutionState = {
      status: "changes_requested",
      currentStageId: reviewStageId,
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: reviewerId, userId: null },
      returnAssignee: { type: "agent", agentId: engineerId, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: "changes_requested",
      changesRequestedCount: 0,
    };
    const badgesBefore = await sidebarBadgeService(db).get(companyId);
    const blockedId = randomUUID();
    await db.insert(issues).values({
      id: blockedId,
      companyId,
      projectId,
      identifier: "AP-122",
      title: "AP-122",
      priority: "high",
      status: "blocked",
      assigneeUserId: "board-user-1",
      assigneeAgentId: null,
      createdByAgentId: engineerId,
      unblockDescriptor: { owner: { userId: "board-user-1" }, action: "Re-scope, reassign or cancel" },
      blockedTransitionAt: new Date(),
      executionPolicy: policy as unknown as Record<string, unknown>,
      executionState: blockedState as unknown as Record<string, unknown>,
    });

    try {
      const approvalId = formatIssueExecutionStageApprovalId(blockedId, reviewStageId);
      const listRes = await request(app).get(`/api/companies/${companyId}/approvals?status=pending`);
      expect(listRes.status).toBe(200);
      expect((listRes.body as Array<{ id: string }>).map((item) => item.id)).not.toContain(approvalId);

      const badges = await sidebarBadgeService(db).get(companyId);
      expect(badges.approvals).toBe(badgesBefore.approvals);

      const detailRes = await request(app).get(`/api/approvals/${approvalId}`);
      expect(detailRes.status).toBe(404);
    } finally {
      await db.delete(issues).where(eq(issues.id, blockedId));
    }
  });
});
