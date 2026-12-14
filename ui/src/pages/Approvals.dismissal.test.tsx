// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "@/lib/router";
import type { Approval } from "@paperclipai/shared";
import { Approvals } from "./Approvals";

const mockListApprovals = vi.fn();
const mockGetApproval = vi.fn();
const mockListApprovalComments = vi.fn();
const mockListApprovalIssues = vi.fn();
const mockApprove = vi.fn();
const mockReject = vi.fn();
const mockRequestRevision = vi.fn();
const mockListAgents = vi.fn();
const mockPushToast = vi.fn();
const mockSetBreadcrumbs = vi.fn();

vi.mock("../api/approvals", () => ({
  approvalsApi: {
    list: (...args: unknown[]) => mockListApprovals(...args),
    get: (...args: unknown[]) => mockGetApproval(...args),
    listComments: (...args: unknown[]) => mockListApprovalComments(...args),
    listIssues: (...args: unknown[]) => mockListApprovalIssues(...args),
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
  useCompany: () => ({ selectedCompanyId: "company-1", setSelectedCompanyId: vi.fn() }),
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

const GREEN_LIVE = {
  state: "open",
  mergeable: true,
  mergeableState: "clean",
  additions: 120,
  deletions: 30,
  changedFiles: 6,
  lastResolvedAt: "2026-11-30T04:00:00.000Z",
};

/** Current-head CI under a gated ruleset: test-affected + fork-guard green, approval gate outstanding. */
const GATED_CHECKS = {
  headSha: "abc",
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
          live: GREEN_LIVE,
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

// Fork-owned tests for the optimistic dismissal on /approvals/pending
// (`DismissibleApprovalRow`); upstream's Approvals.test.tsx stays unchanged.

async function renderWithClient() {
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
  await settle();
  return { container, root, queryClient };
}

async function settle(ms = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function rowFor(container: HTMLElement, approvalId: string) {
  const card = container.querySelector(`[data-approval-id="${approvalId}"]`);
  return (card?.closest('[data-testid="dismissible-approval-row"]') ?? null) as HTMLElement | null;
}

function rowIds(container: HTMLElement) {
  return [...container.querySelectorAll('[data-testid="dismissible-approval-row"] [data-approval-id]')]
    .map((el) => el.getAttribute("data-approval-id"));
}

function approveButtonFor(container: HTMLElement, approvalId: string) {
  return rowFor(container, approvalId)
    ?.querySelector('[data-testid="execution-stage-approval-approve"]') as HTMLButtonElement | null;
}

const AFTER_COLLAPSE_MS = 300;

describe("Approvals page optimistic dismissal", () => {
  let mounted: { container: HTMLDivElement; root: ReturnType<typeof createRoot> } | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    mockListAgents.mockResolvedValue([
      { id: "agent-eng", name: "Backend Engineer" },
      { id: "agent-rev", name: "Code Reviewer" },
    ]);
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

  it("collapses an approved card at once, keeps the next card actionable, and keeps decided cards out of stale refetches", async () => {
    const first = makeStageApproval();
    const second = makeStageApproval({ id: "issue-stage:issue-2:stage-board" });
    // Every refetch still reports both cards pending (it started before the commit).
    mockListApprovals.mockResolvedValue([first, second]);
    let resolveFirst!: (value: Approval) => void;
    mockApprove.mockImplementationOnce(
      () => new Promise<Approval>((resolve) => { resolveFirst = resolve; }),
    );
    mockApprove.mockImplementationOnce(() => new Promise<Approval>(() => {}));

    mounted = await renderWithClient();
    const { container } = mounted;
    expect(rowFor(container, first.id)?.dataset.collapsed).toBe("false");

    await act(async () => {
      approveButtonFor(container, first.id)!.click();
    });

    // Collapses before the server answers; the next card stays usable.
    expect(rowFor(container, first.id)?.dataset.collapsed).toBe("true");
    expect(rowFor(container, first.id)?.getAttribute("aria-hidden")).toBe("true");
    expect(rowFor(container, second.id)?.dataset.collapsed).toBe("false");
    const secondApprove = approveButtonFor(container, second.id)!;
    expect(secondApprove.disabled).toBe(false);

    await act(async () => {
      secondApprove.click();
    });
    expect(mockApprove).toHaveBeenCalledTimes(2);
    expect(rowFor(container, second.id)?.dataset.collapsed).toBe("true");

    await act(async () => {
      resolveFirst({ ...first, status: "approved" });
    });
    await settle(AFTER_COLLAPSE_MS);

    expect(mockListApprovals.mock.calls.length).toBeGreaterThan(1);
    expect(rowFor(container, first.id)).toBeNull();
    expect(rowFor(container, second.id)?.dataset.collapsed).toBe("true");
  });

  it("keeps decided cards in place through the collapse when a fast refetch already omits them, including concurrent decisions", async () => {
    const first = makeStageApproval({ id: "issue-stage:issue-1:stage-board" });
    const second = makeStageApproval({ id: "issue-stage:issue-2:stage-board" });
    const third = makeStageApproval({ id: "issue-stage:issue-3:stage-board" });
    const decidedAt = new Date("2026-11-30T05:00:00.000Z");
    mockListApprovals.mockResolvedValueOnce([first, second, third]);
    // The fresh list after each decision no longer contains the decided cards.
    mockListApprovals.mockResolvedValue([third]);
    mockApprove.mockImplementation(async (id: string) => ({
      ...makeStageApproval({ id }),
      status: "approved",
      updatedAt: decidedAt,
    }));

    mounted = await renderWithClient();
    const { container } = mounted;
    expect(rowIds(container)).toEqual([first.id, second.id, third.id]);

    await act(async () => {
      approveButtonFor(container, second.id)!.click();
      approveButtonFor(container, first.id)!.click();
    });
    await settle();

    // Both decisions succeeded and the fresh list omits both cards, but both
    // rows are still rendered in their old places, collapsing.
    expect(mockApprove).toHaveBeenCalledTimes(2);
    expect(mockListApprovals.mock.calls.length).toBeGreaterThan(1);
    expect(rowIds(container)).toEqual([first.id, second.id, third.id]);
    expect(rowFor(container, first.id)?.dataset.collapsed).toBe("true");
    expect(rowFor(container, second.id)?.dataset.collapsed).toBe("true");
    expect(rowFor(container, third.id)?.dataset.collapsed).toBe("false");

    await settle(AFTER_COLLAPSE_MS);

    expect(rowIds(container)).toEqual([third.id]);
  });

  it("shows a resubmitted stage with the same id after Request changes, and it can be decided again", async () => {
    const t0 = new Date("2026-11-30T04:00:00.000Z");
    const t1 = new Date("2026-11-30T05:00:00.000Z");
    const t2 = new Date("2026-11-30T06:00:00.000Z");
    const stage = makeStageApproval({ updatedAt: t0 });
    mockListApprovals.mockResolvedValue([stage]);
    mockRequestRevision.mockResolvedValue({ ...stage, status: "revision_requested", updatedAt: t1 });

    mounted = await renderWithClient();
    const { container, queryClient } = mounted as typeof mounted & { queryClient: QueryClient };

    const note = container.querySelector('[data-testid="execution-stage-approval-note"]') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(note, "Add a rollback note.");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      (container.querySelector('[data-testid="execution-stage-approval-request-changes"]') as HTMLButtonElement).click();
    });
    await settle(AFTER_COLLAPSE_MS);

    // A refetch that started before the commit still lists the old cycle: hidden.
    expect(rowFor(container, stage.id)).toBeNull();

    // The engineer resubmits: the same stage id is pending again, in a newer cycle.
    mockListApprovals.mockResolvedValue([{ ...stage, updatedAt: t2 }]);
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await settle();

    expect(rowFor(container, stage.id)?.dataset.collapsed).toBe("false");
    const approve = approveButtonFor(container, stage.id)!;
    expect(approve.disabled).toBe(false);

    mockApprove.mockImplementationOnce(() => new Promise<Approval>(() => {}));
    await act(async () => {
      approve.click();
    });
    expect(mockApprove).toHaveBeenCalledWith(stage.id, undefined, {
      expectedExecutionStageId: "stage-board",
    });
    expect(rowFor(container, stage.id)?.dataset.collapsed).toBe("true");
  });

  it("restores the card in place and shows an error toast when the decision fails", async () => {
    const stageApproval = makeStageApproval();
    mockListApprovals.mockResolvedValue([stageApproval]);
    mockApprove.mockRejectedValueOnce(new Error("Server exploded"));

    mounted = await renderWithClient();
    const { container } = mounted;

    await act(async () => {
      approveButtonFor(container, stageApproval.id)!.click();
    });
    await settle();

    expect(rowFor(container, stageApproval.id)?.dataset.collapsed).toBe("false");
    expect(mockPushToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Could not approve", tone: "error" }),
    );
  });
});
