import { describe, expect, it, vi } from "vitest";
import { agentCommentWakeHeldByIssueBlock, recoveryActionHoldsCommentWake } from "./issue-comment-wake-hold.js";

const issue = { id: "issue-1", companyId: "company-1", status: "blocked" };
const boardHold = { kind: "workspace_validation", ownerType: "board", ownerUserId: null } as const;

function deps(action: Parameters<typeof recoveryActionHoldsCommentWake>[0], unresolvedBlockerCount = 0) {
  return {
    recoveryActions: { getActiveForIssue: vi.fn(async () => action ?? null) },
    issues: { getDependencyReadiness: vi.fn(async () => ({ unresolvedBlockerCount })) },
  };
}

describe("recoveryActionHoldsCommentWake", () => {
  it("treats board, person and workspace-validation holds as holding the task", () => {
    expect(recoveryActionHoldsCommentWake(boardHold)).toBe(true);
    expect(recoveryActionHoldsCommentWake({ kind: "stranded_assigned_issue", ownerType: "user", ownerUserId: "u" })).toBe(true);
    expect(recoveryActionHoldsCommentWake({ kind: "stranded_assigned_issue", ownerType: "agent", ownerUserId: "u" })).toBe(true);
    expect(recoveryActionHoldsCommentWake({ kind: "workspace_validation", ownerType: "agent", ownerUserId: null })).toBe(true);
  });

  it("leaves agent- and system-owned holds to their owner", () => {
    expect(recoveryActionHoldsCommentWake(null)).toBe(false);
    expect(recoveryActionHoldsCommentWake({ kind: "stranded_assigned_issue", ownerType: "agent", ownerUserId: null })).toBe(false);
    expect(recoveryActionHoldsCommentWake({ kind: "stranded_assigned_issue", ownerType: "system", ownerUserId: null })).toBe(false);
  });
});

describe("agentCommentWakeHeldByIssueBlock", () => {
  const base = { actorType: "agent", resumeRequested: false, issue };

  it("holds an agent's plain comment on a task blocked under a board workspace hold", async () => {
    await expect(agentCommentWakeHeldByIssueBlock({ ...base, ...deps(boardHold) })).resolves.toBe(true);
  });

  it("holds an agent's plain comment on a task with unresolved blockers", async () => {
    await expect(agentCommentWakeHeldByIssueBlock({ ...base, ...deps(null, 2) })).resolves.toBe(true);
  });

  it("keeps the wake when nothing holds the blocked task for someone else", async () => {
    await expect(agentCommentWakeHeldByIssueBlock({ ...base,
      ...deps({ kind: "stranded_assigned_issue", ownerType: "agent", ownerUserId: null }) })).resolves.toBe(false);
  });

  it("never holds people's comments, explicit resumes or unblocked tasks, and reads nothing for them", async () => {
    for (const input of [
      { ...base, actorType: "user" },
      { ...base, actorType: "board" },
      { ...base, resumeRequested: true },
      { ...base, issue: { ...issue, status: "in_progress" } },
      { ...base, issue: { ...issue, status: "todo" } },
    ]) {
      const d = deps(boardHold, 1);
      await expect(agentCommentWakeHeldByIssueBlock({ ...input, ...d })).resolves.toBe(false);
      expect(d.recoveryActions.getActiveForIssue).not.toHaveBeenCalled();
      expect(d.issues.getDependencyReadiness).not.toHaveBeenCalled();
    }
  });

  it("keeps the wake when the block cannot be read", async () => {
    const d = deps(null);
    d.recoveryActions.getActiveForIssue.mockRejectedValueOnce(new Error("db down"));
    await expect(agentCommentWakeHeldByIssueBlock({ ...base, ...d })).resolves.toBe(false);
  });
});
