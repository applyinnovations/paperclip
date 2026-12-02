// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "@/lib/router";
import type { Approval } from "@paperclipai/shared";
import { Approvals } from "./Approvals";
import { ApprovalDetail } from "./ApprovalDetail";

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
    localStorage.clear();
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

  function rowFor(container: HTMLElement, approvalId: string) {
    const card = container.querySelector(`[data-approval-id="${approvalId}"]`);
    return (card?.closest('[data-testid="dismissible-approval-row"]') ?? null) as HTMLElement | null;
  }

  function approveButtonFor(container: HTMLElement, approvalId: string) {
    const row = rowFor(container, approvalId);
    return row?.querySelector('[data-testid="execution-stage-approval-approve"]') as HTMLButtonElement | null;
  }

  it("collapses an approved card at once, keeps the next card actionable, and keeps decided cards out of stale refetches", async () => {
    const first = makeStageApproval();
    const second = makeStageApproval({ id: "issue-stage:issue-2:stage-board" });
    // A background refetch that still reports both cards pending.
    mockListApprovals.mockResolvedValue([first, second]);
    let resolveFirst!: (value: Approval) => void;
    mockApprove.mockImplementationOnce(
      () => new Promise<Approval>((resolve) => { resolveFirst = resolve; }),
    );
    mockApprove.mockImplementationOnce(() => new Promise<Approval>(() => {}));

    mounted = await renderApprovals();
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
      await new Promise((resolve) => setTimeout(resolve, 300));
    });

    // The refetch still lists the first card as pending, but it stays gone.
    expect(mockListApprovals.mock.calls.length).toBeGreaterThan(1);
    expect(rowFor(container, first.id)).toBeNull();
    expect(rowFor(container, second.id)?.dataset.collapsed).toBe("true");
  });

  it("restores the card in place and shows an error toast when the decision fails", async () => {
    const stageApproval = makeStageApproval();
    mockListApprovals.mockResolvedValue([stageApproval]);
    mockApprove.mockRejectedValueOnce(new Error("Server exploded"));

    mounted = await renderApprovals();
    const { container } = mounted;

    await act(async () => {
      approveButtonFor(container, stageApproval.id)!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(rowFor(container, stageApproval.id)?.dataset.collapsed).toBe("false");
    expect(mockPushToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Could not approve", tone: "error" }),
    );
  });

  it("ApprovalDetail renders ExecutionStageApprovalCard for virtual stage IDs without calling UUID comment/issue endpoints and returns to the pending queue when resolved", async () => {
    const issueUuid = "11111111-1111-4111-8111-111111111111";
    const stageUuid = "22222222-2222-4222-8222-222222222222";
    const virtualId = `issue-stage:${issueUuid}:${stageUuid}`;
    const baseStageApproval = makeStageApproval();
    const stageApproval = makeStageApproval({
      id: virtualId,
      payload: {
        ...baseStageApproval.payload,
        issueId: issueUuid,
        stageId: stageUuid,
      },
    });
    mockGetApproval.mockResolvedValue(stageApproval);
    mockApprove.mockResolvedValue({ ...stageApproval, status: "approved" });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    mounted = { container, root };

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[`/approvals/${virtualId}`]}>
            <Routes>
              <Route path="/approvals/pending" element={<div data-testid="pending-queue-target">Pending</div>} />
              <Route path="/approvals/:approvalId" element={<ApprovalDetail />} />
              <Route path="/issues/:issueId" element={<div data-testid="issue-detail-target">Issue Page</div>} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="execution-stage-approval-card"]')).not.toBeNull();
    });
    expect(mockListApprovalComments).not.toHaveBeenCalled();
    expect(mockListApprovalIssues).not.toHaveBeenCalled();

    const approveBtn = container.querySelector(
      '[data-testid="execution-stage-approval-approve"]',
    ) as HTMLButtonElement;
    await act(async () => {
      approveBtn.click();
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="pending-queue-target"]')).not.toBeNull();
    });
  });

  it("ApprovalDetail redirects a resolved/missing virtual stage URL to the issue instead of showing Approval not found", async () => {
    const issueUuid = "33333333-3333-4333-8333-333333333333";
    const stageUuid = "44444444-4444-4444-8444-444444444444";
    mockGetApproval.mockResolvedValue(null);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    mounted = { container, root };

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[`/approvals/issue-stage:${issueUuid}:${stageUuid}?resolved=approved`]}>
            <Routes>
              <Route path="/approvals/:approvalId" element={<ApprovalDetail />} />
              <Route path="/issues/:issueId" element={<div data-testid="redirected-issue">Redirected to issue</div>} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="redirected-issue"]')).not.toBeNull();
    });
    expect(container.textContent).not.toContain("Approval not found");
    expect(mockListApprovalComments).not.toHaveBeenCalled();
    expect(mockListApprovalIssues).not.toHaveBeenCalled();
  });
  it("hides the technical audit trail behind a collapsed toggle", async () => {
    mockListApprovals.mockResolvedValue([
      makeStageApproval({
        payload: {
          ...makeStageApproval().payload,
          latestReview: {
            ...(makeStageApproval().payload.latestReview as Record<string, unknown>),
            body: [
              "## Board Approval Brief",
              "- **What this changes:** Concise summary for the Board.",
              "",
              "---",
              "Reviewed-SHA: a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
              "Test harness: vitest 412 passed. Cross-ref APP-1100.",
            ].join("\n"),
          },
        },
      }),
    ]);
    mounted = await renderApprovals();
    const brief = mounted.container.querySelector('[data-testid="approval-review-brief"]')!;
    expect(brief.textContent).toContain("Concise summary for the Board.");
    expect(brief.textContent).not.toContain("Test harness");
    expect(mounted.container.querySelector('[data-testid="approval-audit"]')).toBeNull();

    const toggle = mounted.container.querySelector('[data-testid="approval-audit-toggle"]') as HTMLButtonElement;
    expect(toggle.textContent).toContain("Technical audit & checks");
    await act(async () => {
      toggle.click();
    });
    expect(mounted.container.querySelector('[data-testid="approval-audit"]')?.textContent).toContain(
      "Test harness: vitest 412 passed.",
    );
  });

  it("shows the PR title as headline for review wrappers and a leftover footer when the PR is merged", async () => {
    mockListApprovals.mockResolvedValue([
      makeStageApproval({
        payload: {
          ...makeStageApproval().payload,
          title: "Review acme/platform#160 @ a1b2c3d (fresh review for APP-984)",
          pullRequests: [
            {
              title: "Unified approvals inbox",
              url: "https://github.com/acme/platform/pull/160",
              repository: "acme/platform",
              number: 160,
              status: "merged",
              reviewState: "approved",
            },
            {
              title: "acme/platform#150",
              url: "https://github.com/acme/platform/pull/150",
              repository: "acme/platform",
              number: 150,
              status: null,
              reviewState: null,
            },
          ],
        },
      }),
    ]);
    mounted = await renderApprovals();
    // Merged PR → Blocked / Stale, not the default Ready view.
    expect(mounted.container.querySelector('[data-testid="execution-stage-approval-card"]')).toBeNull();
    const blockedTab = mounted.container.querySelector('[data-testid="approvals-readiness-blocked"]') as HTMLButtonElement;
    await act(async () => {
      blockedTab.click();
    });
    const card = mounted.container.querySelector('[data-testid="execution-stage-approval-card"]')!;
    expect(card.querySelector('[data-testid="approval-headline"]')?.textContent).toBe("Unified approvals inbox");
    expect(card.querySelector('[data-testid="approval-target-pr"]')?.textContent).toContain("acme/platform#160");
    expect(card.querySelector('[data-testid="approval-target-pr-status"]')?.textContent).toBe("Merged");
    expect(card.querySelector('[data-testid="approval-related-prs"]')?.textContent).toContain("acme/platform#150");
    const footer = card.querySelector('[data-testid="approval-next-step"]')?.textContent ?? "";
    expect(footer).toContain("Closes leftover approval stage (PR already merged/closed)");
    expect(footer).not.toContain("Release Manager");
  });

  it("sorts by priority by default and persists the chosen sort in localStorage", async () => {
    const base = makeStageApproval().payload;
    const low = makeStageApproval({
      id: "issue-stage:issue-low:stage",
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
      payload: { ...base, issueId: "issue-low", identifier: "APP-1", title: "Low item", priority: "low" },
    });
    const critical = makeStageApproval({
      id: "issue-stage:issue-crit:stage",
      createdAt: new Date("2026-11-29T00:00:00.000Z"),
      payload: { ...base, issueId: "issue-crit", identifier: "APP-2", title: "Critical item", priority: "critical" },
    });
    mockListApprovals.mockResolvedValue([low, critical]);
    mounted = await renderApprovals();
    const order = () =>
      [...mounted!.container.querySelectorAll('[data-testid="execution-stage-approval-card"]')].map((el) =>
        el.getAttribute("data-issue-id"),
      );
    expect(order()).toEqual(["issue-crit", "issue-low"]);

    const sortSelect = mounted.container.querySelector('select[aria-label="Sort approvals"]') as HTMLSelectElement;
    await act(async () => {
      sortSelect.value = "waiting";
      sortSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(order()).toEqual(["issue-low", "issue-crit"]);
    expect(JSON.parse(localStorage.getItem("paperclip:approvals:list-preferences")!).sort).toBe("waiting");

    await act(async () => {
      mounted!.root.unmount();
    });
    mounted.container.remove();
    mounted = await renderApprovals();
    expect(order()).toEqual(["issue-low", "issue-crit"]);
  });

  it("filters by quick search, priority and approval type", async () => {
    const base = makeStageApproval().payload;
    const stage = makeStageApproval({
      payload: { ...base, priority: "critical" },
    });
    const governance: Approval = {
      ...makeStageApproval(),
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      type: "hire_agent",
      payload: { name: "Data Analyst", role: "analyst" },
    };
    mockListApprovals.mockResolvedValue([stage, governance]);
    mounted = await renderApprovals();
    const stageCards = () => mounted!.container.querySelectorAll('[data-testid="execution-stage-approval-card"]').length;
    expect(stageCards()).toBe(1);
    expect(mounted.container.textContent).toContain("Data Analyst");

    const typeSelect = mounted.container.querySelector('select[aria-label="Filter by approval type"]') as HTMLSelectElement;
    await act(async () => {
      typeSelect.value = "governance";
      typeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(stageCards()).toBe(0);
    expect(mounted.container.textContent).toContain("Data Analyst");

    await act(async () => {
      typeSelect.value = "all";
      typeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const prioritySelect = mounted.container.querySelector('select[aria-label="Filter by priority"]') as HTMLSelectElement;
    await act(async () => {
      prioritySelect.value = "critical";
      prioritySelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(stageCards()).toBe(1);
    expect(mounted.container.textContent).not.toContain("Data Analyst");

    await act(async () => {
      prioritySelect.value = "all";
      prioritySelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const search = mounted.container.querySelector('input[aria-label="Search approvals"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(search, "#160");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(stageCards()).toBe(1);
    expect(mounted.container.textContent).not.toContain("Data Analyst");
  });

  it("ApprovalDetail resolves a human-readable /approvals/APP-984 link to the active stage card", async () => {
    mockListApprovals.mockResolvedValue([makeStageApproval()]);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mounted = { container, root };
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/approvals/APP-984"]}>
            <Routes>
              <Route path="/approvals/:approvalId" element={<ApprovalDetail />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(
        container.querySelector('[data-testid="execution-stage-approval-card"]')?.getAttribute("data-approval-id"),
      ).toBe("issue-stage:issue-1:stage-board");
    });
    expect(mockGetApproval).not.toHaveBeenCalled();
  });
  it("lists only green, non-conflicted PRs under Ready and moves failing, pending, missing CI and conflicts to Blocked / Stale", async () => {
    const base = makeStageApproval().payload as Record<string, unknown>;
    const basePr = (base.pullRequests as Array<Record<string, unknown>>)[0]!;
    const variant = (key: string, live: Record<string, unknown> | null) =>
      makeStageApproval({
        id: `issue-stage:issue-${key}:stage`,
        payload: {
          ...base,
          issueId: `issue-${key}`,
          identifier: `APP-${key}`,
          title: `CI ${key}`,
          pullRequests: [{ ...basePr, live }],
        },
      });
    const gatedBlocked = { ...GREEN_LIVE, mergeable: true, mergeableState: "blocked" };
    mockListApprovals.mockResolvedValue([
      variant("green", GREEN_LIVE),
      // Green CI + mergeable, aggregate `blocked` solely by the outstanding approval gate.
      variant("gated", { ...gatedBlocked, checks: GATED_CHECKS }),
      // Same aggregate `blocked`, but a genuine required check failed.
      variant("gated-failing", {
        ...gatedBlocked,
        checks: { ...GATED_CHECKS, state: "failing", passed: 1, failed: 1, failedNames: ["ci / test"] },
      }),
      variant("failing", { ...GREEN_LIVE, mergeableState: "unstable" }),
      variant("pending", {
        ...gatedBlocked,
        checks: { ...GATED_CHECKS, state: "pending", passed: 1, pending: 1, pendingNames: ["ci / lint"] },
      }),
      variant("unknown", { ...GREEN_LIVE, mergeable: null, mergeableState: "unknown" }),
      variant("missing", null),
      variant("conflict", { ...GREEN_LIVE, mergeable: false, mergeableState: "dirty" }),
      // Head A was green + gated; a push moved the head to B before B's checks were captured.
      variant("pushed", { ...gatedBlocked, checks: GATED_CHECKS, headSha: "def", headChecksStale: true }),
    ]);
    mounted = await renderApprovals();
    const cards = () =>
      [...mounted!.container.querySelectorAll('[data-testid="execution-stage-approval-card"]')].map((el) =>
        el.getAttribute("data-issue-id"),
      );
    expect(new Set(cards())).toEqual(new Set(["issue-green", "issue-gated"]));
    const greenCard = mounted.container.querySelector('[data-issue-id="issue-green"]')!;
    const gatedCard = mounted.container.querySelector('[data-issue-id="issue-gated"]')!;
    expect(gatedCard.querySelector('[data-testid="approval-target-pr-ci"]')?.textContent).toBe("CI green");
    expect(gatedCard.querySelector('[data-testid="approval-blocked-reason"]')).toBeNull();
    expect(greenCard.querySelector('[data-testid="approval-target-pr-ci"]')?.textContent).toBe("CI green");
    expect(greenCard.querySelector('[data-testid="approval-target-pr-diff"]')?.textContent).toContain("+120");
    expect(greenCard.querySelector('[data-testid="approval-blocked-reason"]')).toBeNull();

    const blockedTab = mounted.container.querySelector('[data-testid="approvals-readiness-blocked"]') as HTMLButtonElement;
    await act(async () => {
      blockedTab.click();
    });
    expect(new Set(cards())).toEqual(
      new Set([
        "issue-gated-failing",
        "issue-failing",
        "issue-pending",
        "issue-unknown",
        "issue-missing",
        "issue-conflict",
        "issue-pushed",
      ]),
    );
    const reasonFor = (key: string) =>
      mounted!.container
        .querySelector(`[data-issue-id="issue-${key}"] [data-testid="approval-blocked-reason"]`)
        ?.textContent;
    expect(reasonFor("gated-failing")).toBe("PR checks failing: ci / test");
    const ciPill = (key: string) =>
      mounted!.container.querySelector(`[data-issue-id="issue-${key}"] [data-testid="approval-target-pr-ci"]`)
        ?.textContent;
    expect(ciPill("gated-failing")).toBe("CI failing");
    // Legacy snapshot without current-head checks: unstable is not proof of red CI.
    expect(reasonFor("failing")).toBe("PR CI / mergeability not reported yet");
    expect(ciPill("failing")).toBe("CI unknown");
    expect(reasonFor("pending")).toBe("PR checks pending: ci / lint");
    // New head B: head A's green checks no longer count.
    expect(reasonFor("pushed")).toBe("PR has new commits: CI not yet reported for current head");
    expect(ciPill("pushed")).toBe("CI unknown");
    expect(ciPill("pending")).toBe("CI pending");
    expect(reasonFor("unknown")).toBe("PR CI / mergeability not reported yet");
    expect(reasonFor("missing")).toBe("PR CI / mergeability not reported yet");
    expect(reasonFor("conflict")).toBe("PR has merge conflicts");
    expect(
      mounted.container
        .querySelector('[data-issue-id="issue-conflict"] [data-testid="approval-target-pr-ci"]')
        ?.textContent,
    ).toBe("Merge conflicts");
  });

  it("hides legacy trailing test notes and cross-references (no divider, no Reviewed-SHA) until expanded", async () => {
    const base = makeStageApproval().payload as Record<string, unknown>;
    mockListApprovals.mockResolvedValue([
      makeStageApproval({
        payload: {
          ...base,
          latestReview: {
            ...(base.latestReview as Record<string, unknown>),
            reviewedSha: null,
            body: [
              "- **What this changes:** Adds the Approvals nav row.",
              "- **Why it's needed:** Board needs one-click access.",
              "- **Production impact:** UI only; no migrations.",
              "- **Risks & checks:** Low.",
              "Tests: 42 passed.",
              "",
              "Related: APP-123",
            ].join("\n"),
          },
        },
      }),
    ]);
    mounted = await renderApprovals();
    const brief = mounted.container.querySelector('[data-testid="approval-review-brief"]')!;
    expect(brief.textContent).toContain("Board needs one-click access.");
    expect(brief.textContent).toContain("UI only; no migrations.");
    expect(brief.textContent).not.toContain("42 passed");
    expect(brief.textContent).not.toContain("APP-123");
    expect(mounted.container.querySelector('[data-testid="approval-audit"]')).toBeNull();

    const toggle = mounted.container.querySelector('[data-testid="approval-audit-toggle"]') as HTMLButtonElement;
    await act(async () => {
      toggle.click();
    });
    const audit = mounted.container.querySelector('[data-testid="approval-audit"]')?.textContent ?? "";
    expect(audit).toContain("Tests: 42 passed.");
    expect(audit).toContain("APP-123");
  });
});
