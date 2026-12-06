// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "@/lib/router";
import type { Issue } from "@paperclipai/shared";
import {
  ExecutionStageApprovalBanner,
  getPendingExecutionStageApprovalId,
} from "./ExecutionStageApprovalBanner";

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "company-1", setSelectedCompanyId: vi.fn() }),
  useOptionalCompany: () => ({ selectedCompanyId: "company-1", companies: [] }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function makeIssue(state: Record<string, unknown> | null): Pick<Issue, "id" | "executionState"> {
  return {
    id: "issue-1",
    executionState: state
      ? ({
          status: "pending",
          currentStageId: "stage-1",
          currentStageIndex: 0,
          currentStageType: "approval",
          currentParticipant: { type: "user", userId: "board-user" },
          ...state,
        } as unknown as Issue["executionState"])
      : null,
  };
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

function render(ui: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<MemoryRouter>{ui}</MemoryRouter>);
  });
  cleanup = () => {
    act(() => root.unmount());
    container.remove();
  };
  return container;
}

describe("ExecutionStageApprovalBanner", () => {
  it("links straight to the approval card instead of rendering decision controls", () => {
    const container = render(
      <ExecutionStageApprovalBanner issue={makeIssue({})} currentUserId="board-user" />,
    );
    const link = container.querySelector('[data-testid="execution-stage-approval-banner-link"]') as HTMLAnchorElement;
    expect(container.textContent).toContain("Board approval required");
    expect(link.getAttribute("href")).toBe("/approvals/issue-stage:issue-1:stage-1");
    expect(link.textContent).toContain("Review & decide in Approvals");
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.querySelector("button")).toBeNull();
  });

  it("uses neutral copy for viewers who are not the stage participant", () => {
    const container = render(
      <ExecutionStageApprovalBanner issue={makeIssue({ currentStageType: "review" })} currentUserId="someone-else" />,
    );
    expect(container.textContent).toContain("Board review required");
    expect(container.textContent).toContain("View in Approvals");
  });

  it("renders nothing when no human stage is pending", () => {
    expect(getPendingExecutionStageApprovalId(makeIssue(null))).toBeNull();
    expect(getPendingExecutionStageApprovalId(makeIssue({ status: "completed" }))).toBeNull();
    expect(
      getPendingExecutionStageApprovalId(makeIssue({ currentParticipant: { type: "agent", agentId: "a1" } })),
    ).toBeNull();
    const container = render(<ExecutionStageApprovalBanner issue={makeIssue(null)} currentUserId="board-user" />);
    expect(container.innerHTML).toBe("");
  });

  it("renders nothing for a review handed to a human after agent rounds ran out", () => {
    const exhausted = { currentStageType: "review", lastDecisionOutcome: "changes_requested", changesRequestedCount: 3 };
    expect(getPendingExecutionStageApprovalId(makeIssue(exhausted))).toBeNull();
    // A human's own changes request resets the counter: their re-review still links.
    expect(getPendingExecutionStageApprovalId(makeIssue({ ...exhausted, changesRequestedCount: 0 }))).toBe(
      "issue-stage:issue-1:stage-1",
    );
  });
});
