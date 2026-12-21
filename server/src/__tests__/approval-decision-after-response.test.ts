import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hoistModuleGraph } from "./helpers/hoist-module-graph.js";

const APPROVAL_ID = "00000000-0000-4000-8000-0000000000aa";

const mockApprovalService = vi.hoisted(() => ({
  list: vi.fn(),
  getById: vi.fn(),
  create: vi.fn(),
  approve: vi.fn(),
  reject: vi.fn(),
  requestRevision: vi.fn(),
  resubmit: vi.fn(),
  listComments: vi.fn(),
  addComment: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(),
}));

const mockIssueApprovalService = vi.hoisted(() => ({
  listIssuesForApproval: vi.fn(),
  linkManyForApproval: vi.fn(),
}));

const mockSecretService = vi.hoisted(() => ({
  normalizeHireApprovalPayloadForPersistence: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());
const mockAccessService = vi.hoisted(() => ({
  decide: vi.fn(),
}));

function registerModuleMocks() {
  vi.doMock("../services/authorization.js", async (importActual) => ({
    ...await importActual<typeof import("../services/authorization.js")>(),
    canActorReadApproval: async () => true,
  }));
  vi.doMock("../services/index.js", () => ({
    accessService: () => mockAccessService,
    approvalService: () => mockApprovalService,
    heartbeatService: () => mockHeartbeatService,
    issueApprovalService: () => mockIssueApprovalService,
    logActivity: mockLogActivity,
    secretService: () => mockSecretService,
  }));
}

const routeModules = hoistModuleGraph(registerModuleMocks, async () => {
  const { errorHandler } = await import("../middleware/index.js");
  const { approvalRoutes } = await import("../routes/approvals.js");
  return { errorHandler, approvalRoutes };
});

async function createApp(actorOverrides: Record<string, unknown> = {}) {
  const { errorHandler, approvalRoutes } = routeModules.value;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "user-1",
      companyIds: ["company-1"],
      source: "session",
      isInstanceAdmin: false,
      ...actorOverrides,
    };
    next();
  });
  app.use("/api", approvalRoutes(createRouteDb()));
  app.use(errorHandler);
  return app;
}

function createRouteDb(contextSnapshot: Record<string, unknown> = {}, runId = "run-1", agentId = "agent-1") {
  const runRows = [{
    id: runId,
    companyId: "company-1",
    agentId,
    contextSnapshot,
  }];
  return {
    select: vi.fn((selection: Record<string, unknown> = {}) => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          then: async (resolve: (rows: unknown[]) => unknown) => resolve(
            Object.keys(selection).includes("contextSnapshot") ? runRows : [],
          ),
        })),
      })),
    })),
  } as any;
}

// Fork-owned: approval decisions answer once the decision and its audit row
// are committed; agent wakeups run after the response.
describe("approval decisions respond before their wakeups", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      action: "company_scope:read",
      reason: "allow_test",
      explanation: "Allowed by test mock.",
    });
    mockIssueApprovalService.listIssuesForApproval.mockResolvedValue([{ id: "issue-1" }]);
    mockLogActivity.mockResolvedValue(undefined);
  });

  const approval = {
    id: APPROVAL_ID,
    companyId: "company-1",
    type: "hire_agent",
    payload: {},
    requestedByAgentId: "agent-1",
  };

  it("responds to approve without waiting on the requester wakeup", async () => {
    mockApprovalService.getById.mockResolvedValue({ ...approval, status: "pending" });
    mockApprovalService.approve.mockResolvedValue({ approval: { ...approval, status: "approved" }, applied: true });
    // A wakeup that never settles stands in for a slow heartbeat dispatch.
    mockHeartbeatService.wakeup.mockReturnValue(new Promise(() => {}));

    const res = await request(await createApp())
      .post(`/api/approvals/${APPROVAL_ID}/approve`)
      .send({})
      .timeout(2_000);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("approved");
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "approval.approved", entityId: APPROVAL_ID }),
    );
    await vi.waitFor(() => {
      expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
        "agent-1",
        expect.objectContaining({ reason: "approval_approved" }),
      );
    });
    expect(mockLogActivity).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "approval.requester_wakeup_queued" }),
    );
  });

  it("responds to reject without waiting on the review-path wakeups", async () => {
    mockApprovalService.getById.mockResolvedValue({ ...approval, status: "pending" });
    mockApprovalService.reject.mockResolvedValue({ approval: { ...approval, status: "rejected" }, applied: true });
    // The linked-issue lookup that feeds the review-path wakeups never settles.
    mockIssueApprovalService.listIssuesForApproval.mockReturnValue(new Promise(() => {}));

    const res = await request(await createApp())
      .post(`/api/approvals/${APPROVAL_ID}/reject`)
      .send({})
      .timeout(2_000);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("rejected");
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: "approval.rejected", entityId: APPROVAL_ID }),
    );
    await vi.waitFor(() => {
      expect(mockIssueApprovalService.listIssuesForApproval).toHaveBeenCalledWith(APPROVAL_ID);
    });
  });
});
