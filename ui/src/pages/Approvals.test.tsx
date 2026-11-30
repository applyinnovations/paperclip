// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "@/lib/router";
import type { Approval } from "@paperclipai/shared";
import { Approvals } from "./Approvals";

const mockListApprovals = vi.fn();
const mockApprove = vi.fn();
const mockReject = vi.fn();
const mockRequestRevision = vi.fn();
const mockListAgents = vi.fn();
const mockPushToast = vi.fn();
const mockSetBreadcrumbs = vi.fn();

vi.mock("../api/approvals", () => ({
  approvalsApi: {
    list: (...args: unknown[]) => mockListApprovals(...args),
    approve: (...args: unknown[]) => mockApprove(...args),
    reject: (...args: unknown[]) => mockReject(...args),
    requestRevision: (...args: unknown[]) => mockRequestRevision(...args),
  },
}));

vi.mock("../api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => mockListAgents(...args),
  },
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1" }),
  useOptionalCompany: () => ({ selectedCompanyId: "company-1", companies: [] }),
}));

vi.mock("../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: mockSetBreadcrumbs }),
}));

vi.mock("../context/ToastContext", () => ({
  useToastActions: () => ({ pushToast: mockPushToast }),
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({ isMobile: false }),
}));

vi.mock("../context/ThemeContext", () => ({
  useTheme: () => ({ theme: "light", setTheme: vi.fn(), toggleTheme: vi.fn() }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function makeStageApproval(over: Partial<Approval> = {}): Approval {
  return {
    id: "issue-stage:issue-1:stage-board",
    companyId: "company-1",
    type: "issue_execution_stage",
    requestedByAgentId: "agent-eng",
    requestedByUserId: null,
    status: "pending",
    payload: {
      issueId: "issue-1",
      identifier: "APP-984",
      title: "Unify Board approval cards in /approvals/pending",
      description: "Full description",
      priority: "high",
      issueStatus: "in_review",
      projectId: "proj-1",
      projectName: "Core Platform",
      stageId: "stage-board",
      stageType: "approval",
      stageIndex: 1,
      totalStages: 2,
      participantUserId: "user-board",
      canRequestChanges: true,
      returnAssignee: { type: "agent", id: "agent-eng", name: "Backend Engineer" },
      requestedBy: { type: "agent", id: "agent-eng", name: "Backend Engineer" },
      latestReview: {
        decisionId: "dec-1",
        stageType: "review",
        outcome: "approved",
        actorAgentId: "agent-rev",
        actorAgentName: "Code Reviewer",
        actorUserId: null,
        body: [
          "### Board Approval Brief",
          "- **What this changes:** Surfaces pending Board approvals directly in `/approvals/pending`.",
          "- **Why it's needed:** Eliminates multi-click review navigation.",
          "- **Production impact & blast radius:** UI and approvals API only; zero DB migrations.",
          "- **Risks & checks:** All unit and integration tests passing.",
          "",
          "Reviewed-SHA: a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
        ].join("\n"),
        reviewedSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
        createdAt: "2026-11-30T04:00:00.000Z",
      },
      pullRequests: [
        {
          title: "acme/platform#160",
          url: "https://github.com/acme/platform/pull/160",
          repository: "acme/platform",
          number: 160,
          status: "open",
          reviewState: "approved",
        },
      ],
      nextStepSummary:
        "Completes Board approval and hands off to Release Manager to merge & roll out.",
    },
    decisionNote: null,
    decidedByUserId: null,
    decidedAt: null,
    createdAt: new Date("2026-11-30T04:00:00.000Z"),
    updatedAt: new Date("2026-11-30T04:00:00.000Z"),
    ...over,
  };
}

async function renderApprovals() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/approvals/pending"]}>
          <Routes>
            <Route path="/approvals/*" element={<Approvals />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });

  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  return { container, root };
}

describe("Approvals page unified execution-stage cards", () => {
  let mounted: { container: HTMLDivElement; root: ReturnType<typeof createRoot> } | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    mockListAgents.mockResolvedValue([
      { id: "agent-eng", name: "Backend Engineer" },
      { id: "agent-rev", name: "Code Reviewer" },
    ]);
    mockApprove.mockResolvedValue({ ...makeStageApproval(), status: "approved" });
    mockRequestRevision.mockResolvedValue({
      ...makeStageApproval(),
      status: "revision_requested",
    });
  });

  afterEach(async () => {
    if (mounted) {
      await act(async () => {
        mounted!.root.unmount();
      });
      mounted.container.remove();
      mounted = null;
    }
  });

  it("renders self-contained Board Approval card with brief, PR badge, Reviewed-SHA, next step, and 1-click Approve", async () => {
    const stageApproval = makeStageApproval();
    mockListApprovals.mockResolvedValue([stageApproval]);

    mounted = await renderApprovals();
    const text = mounted.container.textContent ?? "";

    expect(text).toContain("APP-984");
    expect(text).toContain("Unify Board approval cards in /approvals/pending");
    expect(text).toContain("Core Platform");
    expect(text).toContain("acme/platform#160");
    expect(text).toContain("Code Reviewer");
    expect(text).toContain("a1b2c3d");
    expect(text).toContain("Board Approval Brief");
    expect(text).toContain("Eliminates multi-click review navigation.");
    expect(text).toContain("hands off to Release Manager");

    const requestChangesBtn = mounted.container.querySelector(
      '[data-testid="execution-stage-approval-request-changes"]',
    ) as HTMLButtonElement;
    expect(requestChangesBtn).not.toBeNull();
    expect(requestChangesBtn.disabled).toBe(true);

    const approveBtn = mounted.container.querySelector(
      '[data-testid="execution-stage-approval-approve"]',
    ) as HTMLButtonElement;
    expect(approveBtn).not.toBeNull();
    expect(approveBtn.disabled).toBe(false);

    await act(async () => {
      approveBtn.click();
    });

    expect(mockApprove).toHaveBeenCalledWith(stageApproval.id, undefined);
  });

  it("enables Request changes once a note is typed and submits via requestRevision", async () => {
    const stageApproval = makeStageApproval();
    mockListApprovals.mockResolvedValue([stageApproval]);

    mounted = await renderApprovals();
    const noteEl = mounted.container.querySelector(
      '[data-testid="execution-stage-approval-note"]',
    ) as HTMLTextAreaElement;
    const requestChangesBtn = mounted.container.querySelector(
      '[data-testid="execution-stage-approval-request-changes"]',
    ) as HTMLButtonElement;

    expect(requestChangesBtn.disabled).toBe(true);

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      setter?.call(noteEl, "Please include rollback validation.");
      noteEl.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(requestChangesBtn.disabled).toBe(false);

    await act(async () => {
      requestChangesBtn.click();
    });

    expect(mockRequestRevision).toHaveBeenCalledWith(
      stageApproval.id,
      "Please include rollback validation.",
    );
  });
});
