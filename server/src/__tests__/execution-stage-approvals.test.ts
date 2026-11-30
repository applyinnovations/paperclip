import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  getEmbeddedPostgresTestSupport,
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
import { approvalRoutes } from "../routes/approvals.js";
import { attentionService } from "../services/attention.js";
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
      { id: engineerId, companyId, name: "Backend Engineer", role: "engineer" },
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
    withPrWorkProduct?: boolean;
    stageParticipantType?: "user" | "agent";
    status?: string;
    reviewBrief?: string;
  }) {
    const issueId = randomUUID();
    const reviewStageId = randomUUID();
    const boardStageId = randomUUID();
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
          type: "approval",
          approvalsNeeded: 1,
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
      currentStageIndex: 1,
      currentStageType: "approval",
      currentParticipant:
        participantType === "user"
          ? { type: "user", agentId: null, userId: "board-user-1" }
          : { type: "agent", agentId: reviewerId, userId: null },
      returnAssignee: { type: "agent", agentId: engineerId, userId: null },
      reviewRequest: null,
      completedStageIds: [reviewStageId],
      lastDecisionId: null,
      lastDecisionOutcome: "approved",
      completionRequested: true,
      cycleDecisionIds: [],
    };

    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      identifier: opts.identifier,
      title: opts.title,
      description: `PR link: https://github.com/acme/platform/pull/42`,
      priority: "high",
      status: (opts.status ?? "in_review") as any,
      assigneeUserId: participantType === "user" ? "board-user-1" : null,
      assigneeAgentId: participantType === "agent" ? reviewerId : null,
      createdByAgentId: engineerId,
      executionPolicy: policy as unknown as Record<string, unknown>,
      executionState: state as unknown as Record<string, unknown>,
    });

    const reviewDecisionId = randomUUID();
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

    return { issueId, reviewStageId, boardStageId, approvalId: formatIssueExecutionStageApprovalId(issueId, boardStageId) };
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

  it("requesting changes from /api/approvals/:id/request-revision requires a note and returns the issue to in_progress", async () => {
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

    await db.delete(issues).where(eq(issues.id, seeded.issueId));
  });
});
