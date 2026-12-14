// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Approval } from "@paperclipai/shared";
import { MemoryRouter } from "@/lib/router";
import { ApiError } from "../api/client";
import { queryKeys } from "../lib/queryKeys";
import { ExecutionStageApprovalCard } from "./ExecutionStageApprovalCard";

const mocks = vi.hoisted(() => ({
  approve: vi.fn(),
  reject: vi.fn(),
  requestRevision: vi.fn(),
  pushToast: vi.fn(),
}));

vi.mock("../api/approvals", () => ({
  approvalsApi: { approve: mocks.approve, reject: mocks.reject, requestRevision: mocks.requestRevision },
}));
vi.mock("../context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: mocks.pushToast }),
}));
vi.mock("../context/ThemeContext", () => ({
  useTheme: () => ({ theme: "light", setTheme: vi.fn(), toggleTheme: vi.fn() }),
}));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", setSelectedCompanyId: vi.fn() }),
  useOptionalCompany: () => ({ selectedCompanyId: "company-1", companies: [] }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const issueUuid = "11111111-1111-4111-8111-111111111111";
const stageUuid = "22222222-2222-4222-8222-222222222222";
const attemptUuid = "33333333-3333-4333-8333-333333333333";

function stageApproval(): Approval {
  return {
    id: `issue-stage:${issueUuid}:${stageUuid}`,
    companyId: "company-1",
    type: "issue_execution_stage",
    requestedByAgentId: "agent-eng",
    requestedByUserId: null,
    status: "pending",
    payload: {
      issueId: issueUuid,
      identifier: "APP-42",
      title: "Deploy unified approvals",
      description: "Unifies board approvals into the queue.",
      priority: "high",
      issueStatus: "in_review",
      projectId: "proj-1",
      projectName: "Platform",
      stageId: stageUuid,
      stageAttemptId: attemptUuid,
      stageType: "approval",
      stageIndex: 1,
      totalStages: 2,
      participantUserId: "local-board",
      canRequestChanges: true,
      returnAssignee: { type: "agent", id: "agent-eng", name: "Backend Engineer" },
      requestedBy: { type: "agent", id: "agent-eng", name: "Backend Engineer" },
      latestReview: {
        decisionId: "dec-42",
        stageType: "review",
        outcome: "approved",
        actorAgentId: "agent-rev",
        actorAgentName: "Code Reviewer",
        actorUserId: null,
        body: "### Board Approval Brief\nSafe rollout with instant rollback.",
        reviewedSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
        createdAt: "2026-03-11T00:00:00.000Z",
      },
      pullRequests: [],
      nextStepSummary: "Completes Board approval and hands off to Release Manager to merge & roll out.",
    },
    decisionNote: null,
    decidedByUserId: null,
    decidedAt: null,
    createdAt: new Date("2026-03-11T00:00:00.000Z"),
    updatedAt: new Date("2026-03-11T00:00:00.000Z"),
  } as unknown as Approval;
}

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;

beforeEach(() => {
  mocks.approve.mockReset().mockResolvedValue({ status: "approved" });
  mocks.reject.mockReset().mockResolvedValue({ status: "rejected" });
  mocks.requestRevision.mockReset().mockResolvedValue({ status: "revision_requested" });
  mocks.pushToast.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  container.remove();
});

async function renderCard(props: Partial<Parameters<typeof ExecutionStageApprovalCard>[0]> = {}) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ExecutionStageApprovalCard approval={stageApproval()} {...props} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
}

describe("ExecutionStageApprovalCard", () => {
  it("shows the review brief and links to the issue", async () => {
    await renderCard();
    expect(container.querySelector('[data-testid="execution-stage-approval-card"]')).not.toBeNull();
    expect(container.textContent).toContain("Safe rollout with instant rollback.");
    expect(container.querySelector('a[href="/issues/APP-42"]')).not.toBeNull();
  });

  it("requires a note to request changes and records it as a revision request, never a reject", async () => {
    const onResolved = vi.fn();
    await renderCard({ onResolved });
    const noteEl = container.querySelector('[data-testid="execution-stage-approval-note"]') as HTMLTextAreaElement;
    const requestChanges = container.querySelector(
      '[data-testid="execution-stage-approval-request-changes"]',
    ) as HTMLButtonElement;
    expect(requestChanges.disabled).toBe(true);

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(noteEl, "Please confirm canary metrics.");
      noteEl.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(requestChanges.disabled).toBe(false);

    await act(async () => requestChanges.click());
    await vi.waitFor(() => {
      expect(mocks.requestRevision).toHaveBeenCalledWith(
        stageApproval().id,
        "Please confirm canary metrics.",
        { expectedExecutionStageId: stageUuid, expectedExecutionStageAttemptId: attemptUuid },
      );
    });
    expect(mocks.reject).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onResolved).toHaveBeenCalledWith("request_changes", expect.anything()));
  });

  it("approves without a note and sends the stage fence", async () => {
    await renderCard();
    const approve = container.querySelector('[data-testid="execution-stage-approval-approve"]') as HTMLButtonElement;
    expect(approve.disabled).toBe(false);
    await act(async () => approve.click());
    await vi.waitFor(() =>
      expect(mocks.approve).toHaveBeenCalledWith(stageApproval().id, undefined, {
        expectedExecutionStageId: stageUuid,
        expectedExecutionStageAttemptId: attemptUuid,
      }),
    );
  });

  it("refreshes approval queries when the server rejects a stale stage fence with 409", async () => {
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    mocks.approve.mockRejectedValueOnce(
      new ApiError("This review or approval stage has changed. Refresh the task to see its current state.", 409, {
        code: "execution_stage_changed",
      }),
    );
    await renderCard();
    const approve = container.querySelector('[data-testid="execution-stage-approval-approve"]') as HTMLButtonElement;
    await act(async () => approve.click());
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("stage has changed");
    });
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: queryKeys.approvals.list("company-1") }),
    );
  });

  it("renders the footer slot when embedded in an inbox row", async () => {
    await renderCard({ embedded: true, footerSlot: <span data-testid="row-toggle">toggle</span> });
    expect(container.querySelector('[data-testid="row-toggle"]')).not.toBeNull();
  });
});
