import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  approvals,
  companies,
  createDb,
  getEmbeddedPostgresTestSupport,
  issueExecutionDecisions,
  issues,
  startEmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import {
  formatIssueExecutionStageApprovalId,
  type IssueExecutionPolicy,
  type IssueExecutionState,
} from "@paperclipai/shared";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { approvalService } from "../services/approvals.js";
import { canActorReadApproval } from "../services/authorization.js";
import { getPendingExecutionStageApproval } from "../services/execution-stage-approvals.js";

const externalUrl = process.env.PAPERCLIP_TEST_DATABASE_URL;
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping approval non-UUID ID Postgres tests: ${support.reason}`);
}

const BOARD_USER_ID = "board-user-1";

function boardActor(companyId: string) {
  return {
    type: "board" as const,
    userId: BOARD_USER_ID,
    companyIds: [companyId],
    source: "session" as const,
    isInstanceAdmin: true,
  };
}

describePostgres("approval routes with IDs that are not UUIDs", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let companyId: string;
  let engineerId: string;
  let reviewerId: string;
  let app: express.Express;

  beforeAll(async () => {
    if (!externalUrl) {
      database = await startEmbeddedPostgresTestDatabase("approval-non-uuid-ids-");
    }
    db = createDb(externalUrl ?? database!.connectionString, { maxConnections: 2 });
    companyId = randomUUID();
    engineerId = randomUUID();
    reviewerId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Approval ID Org",
      issuePrefix: `AI${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values([
      { id: engineerId, companyId, name: "Engineer", role: "engineer" },
      { id: reviewerId, companyId, name: "Reviewer", role: "qa" },
    ]);
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = boardActor(companyId);
      next();
    });
    app.use("/api", approvalRoutes(db));
    app.use(errorHandler);
  }, 90_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 }).catch(() => {});
    await database?.cleanup().catch(() => {});
  });

  async function seedPendingBoardStage() {
    const issueId = randomUUID();
    const reviewStageId = randomUUID();
    const boardStageId = randomUUID();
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
          participants: [{ id: randomUUID(), type: "user", agentId: null, userId: BOARD_USER_ID }],
        },
      ],
    };
    const state: IssueExecutionState = {
      status: "pending",
      currentStageId: boardStageId,
      currentStageIndex: 1,
      currentStageType: "approval",
      currentParticipant: { type: "user", agentId: null, userId: BOARD_USER_ID },
      returnAssignee: { type: "agent", agentId: engineerId, userId: null },
      reviewRequest: null,
      completedStageIds: [reviewStageId],
      lastDecisionId: null,
      lastDecisionOutcome: "approved",
      completionRequested: true,
    };
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Pending board stage",
      priority: "high",
      status: "in_review",
      assigneeUserId: BOARD_USER_ID,
      createdByAgentId: engineerId,
      executionPolicy: policy as unknown as Record<string, unknown>,
      executionState: state as unknown as Record<string, unknown>,
    });
    return { issueId, approvalId: formatIssueExecutionStageApprovalId(issueId, boardStageId) };
  }

  it.each([
    "/api/approvals/pending",
    "/api/approvals/not-a-uuid",
    "/api/approvals/not-a-uuid/comments",
    "/api/approvals/not-a-uuid/issues",
    `/api/approvals/${encodeURIComponent("issue-stage:not-a-uuid:stage-1")}`,
  ])("GET %s returns 404 Approval not found", async (path) => {
    const res = await request(app).get(path);
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body).toEqual({ error: "Approval not found" });
  });

  it("returns 404 for decisions on a malformed issue-stage ID", async () => {
    const res = await request(app)
      .post(`/api/approvals/${encodeURIComponent("issue-stage:not-a-uuid:stage-1")}/approve`)
      .send({ decisionNote: "nope" });
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body).toEqual({ error: "Approval not found" });
  });

  it("returns null or false from the service guards instead of querying with a bad ID", async () => {
    expect(await approvalService(db).getById("pending")).toBeNull();
    expect(await getPendingExecutionStageApproval(db, "not-a-uuid", "stage-1")).toBeNull();
    expect(await canActorReadApproval(db, boardActor(companyId), "pending")).toBe(false);
  });

  it("still reads stored approvals by UUID and execution-stage approvals by issue-stage ID", async () => {
    const seeded = await seedPendingBoardStage();
    const storedId = randomUUID();
    await db.insert(approvals).values({
      id: storedId,
      companyId,
      type: "hire_agent",
      status: "pending",
      payload: { name: "UUID read" },
    });
    try {
      const stored = await request(app).get(`/api/approvals/${storedId}`);
      expect(stored.status, JSON.stringify(stored.body)).toBe(200);
      expect(stored.body.id).toBe(storedId);
      expect(await canActorReadApproval(db, boardActor(companyId), storedId)).toBe(true);

      const projected = await request(app).get(`/api/approvals/${encodeURIComponent(seeded.approvalId)}`);
      expect(projected.status, JSON.stringify(projected.body)).toBe(200);
      expect(projected.body.id).toBe(seeded.approvalId);
      expect(projected.body.status).toBe("pending");
    } finally {
      await db.delete(approvals).where(eq(approvals.id, storedId));
      await db.delete(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, seeded.issueId));
      await db.delete(issues).where(eq(issues.id, seeded.issueId));
    }
  });
});
