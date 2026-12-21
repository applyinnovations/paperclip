// Fork-owned tests for APP-3503 (review start on an unassigned issue).
// Kept out of upstream's issue-execution-policy.test.ts so that file stays
// conflict-free on upstream checkpoints.
import { describe, expect, it } from "vitest";
import type { IssueExecutionPolicy, IssueExecutionState } from "@paperclipai/shared";
import {
  applyIssueExecutionPolicyTransition,
  normalizeIssueExecutionPolicy,
} from "../services/issue-execution-policy.ts";
import {
  issueCreatorPrincipal,
  restoreAgentReturnAssigneePatch,
  withChangesReturnAssignee,
} from "../services/issue-execution-return-assignee.ts";

const coderAgentId = "11111111-1111-4111-8111-111111111111";
const qaAgentId = "22222222-2222-4222-8222-222222222222";
const otherAgentId = "33333333-3333-4333-8333-333333333333";
const boardUserId = "board-user";
const otherBoardUserId = "board-delegate";

function reviewOnlyPolicy() {
  return normalizeIssueExecutionPolicy({
    stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
  })!;
}

function submitUnassigned(actor: { agentId?: string; userId?: string }) {
  const policy = reviewOnlyPolicy();
  const started = applyIssueExecutionPolicyTransition({
    issue: {
      status: "todo",
      assigneeAgentId: null,
      assigneeUserId: null,
      executionPolicy: policy,
      executionState: null,
    },
    policy,
    requestedStatus: "in_review",
    requestedAssigneePatch: {},
    actor,
    commentBody: "Ready for review",
  });
  return { policy, started };
}

function requestChanges(policy: IssueExecutionPolicy, executionState: unknown) {
  return applyIssueExecutionPolicyTransition({
    issue: {
      status: "in_review",
      assigneeAgentId: qaAgentId,
      assigneeUserId: null,
      executionPolicy: policy,
      executionState: executionState as IssueExecutionState,
    },
    policy,
    requestedStatus: "in_progress",
    requestedAssigneePatch: {},
    actor: { agentId: qaAgentId },
    commentBody: "Please fix the edge case",
  });
}

function stuckState(policy: IssueExecutionPolicy): IssueExecutionState {
  return {
    status: "pending",
    currentStageId: policy.stages[0].id,
    currentStageIndex: 0,
    currentStageType: "review",
    currentParticipant: { type: "agent", agentId: qaAgentId, userId: null },
    returnAssignee: null,
    reviewRequest: null,
    completedStageIds: [],
    lastDecisionId: null,
    lastDecisionOutcome: null,
  };
}

describe("review started on an unassigned issue (APP-3503)", () => {
  it("returns changes to the submitting user", () => {
    const { policy, started } = submitUnassigned({ userId: boardUserId });
    expect(started.patch.status).toBe("in_review");
    expect(started.patch.assigneeAgentId).toBe(qaAgentId);
    expect(started.patch.executionState).toMatchObject({
      status: "pending",
      returnAssignee: { type: "user", userId: boardUserId },
    });

    const result = requestChanges(policy, started.patch.executionState);
    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeUserId).toBe(boardUserId);
    expect(result.patch.assigneeAgentId).toBeNull();
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      returnAssignee: { type: "user", userId: boardUserId },
    });
  });

  it("returns changes to the submitting agent", () => {
    const { policy, started } = submitUnassigned({ agentId: coderAgentId });
    expect(started.patch.executionState).toMatchObject({
      status: "pending",
      returnAssignee: { type: "agent", agentId: coderAgentId },
    });

    const result = requestChanges(policy, started.patch.executionState);
    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.assigneeUserId).toBeNull();
  });

  it("excludes the submitting agent from reviewing its own work", () => {
    expect(() => submitUnassigned({ agentId: qaAgentId })).toThrow();
  });
});

describe("request changes on a stage stuck with a null return assignee (APP-3503)", () => {
  it("returns to the issue creator and records it as the return assignee", () => {
    const policy = reviewOnlyPolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        createdByUserId: boardUserId,
        executionPolicy: policy,
        executionState: stuckState(policy),
      },
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Changes needed",
    });
    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeUserId).toBe(boardUserId);
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      returnAssignee: { type: "user", userId: boardUserId },
    });
  });

  it("returns a creatorless review to unassigned work instead of stranding it", () => {
    const policy = reviewOnlyPolicy();
    const result = requestChanges(policy, stuckState(policy));
    expect(result.decision?.outcome).toBe("changes_requested");
    expect(result.patch).toMatchObject({
      status: "todo", assigneeAgentId: null, assigneeUserId: null,
      executionState: { status: "changes_requested", returnAssignee: null },
    });
  });
});

describe("issueCreatorPrincipal / withChangesReturnAssignee", () => {
  it("prefers the creating user, then the creating agent", () => {
    expect(issueCreatorPrincipal({ createdByUserId: boardUserId, createdByAgentId: coderAgentId })).toEqual({
      type: "user",
      agentId: null,
      userId: boardUserId,
    });
    expect(issueCreatorPrincipal({ createdByUserId: " ", createdByAgentId: coderAgentId })).toEqual({
      type: "agent",
      agentId: coderAgentId,
      userId: null,
    });
    expect(issueCreatorPrincipal({})).toBeNull();
  });

  it("keeps an existing return assignee and handles a missing state", () => {
    const policy = reviewOnlyPolicy();
    const recorded = { type: "agent" as const, agentId: coderAgentId, userId: null };
    const state = { ...stuckState(policy), returnAssignee: recorded };
    expect(withChangesReturnAssignee(state, { createdByUserId: boardUserId })?.returnAssignee).toEqual(recorded);
    expect(withChangesReturnAssignee(null, { createdByUserId: boardUserId })).toBeNull();
  });
});

describe("atomic assignee restoration when leaving a human approval stage back to in_progress / todo", () => {
  function approvalPolicy() {
    return normalizeIssueExecutionPolicy({
      stages: [
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        { type: "approval", participants: [{ type: "user", userId: boardUserId }] },
      ],
    })!;
  }

  function pendingApprovalState(policy: IssueExecutionPolicy): IssueExecutionState {
    return {
      status: "pending",
      currentStageId: policy.stages[1].id,
      currentStageIndex: 1,
      currentStageType: "approval",
      currentParticipant: { type: "user", agentId: null, userId: boardUserId },
      returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
      reviewRequest: null,
      completedStageIds: [policy.stages[0].id],
      lastDecisionId: null,
      lastDecisionOutcome: "approved",
    };
  }

  it.each(["in_progress", "todo"] as const)(
    "restores assigneeAgentId and clears assigneeUserId when a board delegate moves from approval stage to %s",
    (requestedStatus) => {
      const policy = approvalPolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: boardUserId,
          executionPolicy: policy,
          executionState: pendingApprovalState(policy),
        },
        policy,
        requestedStatus,
        requestedAssigneePatch: {},
        actor: { userId: otherBoardUserId },
        allowBoardOverride: true,
      });

      expect(result.patch).toMatchObject({
        executionState: null,
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
      });
      expect(result.workflowControlledAssignment).toBe(true);
    },
  );

  it("restores assigneeAgentId when the active board approver moves from approval stage to todo", () => {
    const policy = approvalPolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: boardUserId,
        executionPolicy: policy,
        executionState: pendingApprovalState(policy),
      },
      policy,
      requestedStatus: "todo",
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
      allowBoardOverride: true,
    });

    expect(result.patch).toMatchObject({
      executionState: null,
      assigneeAgentId: coderAgentId,
      assigneeUserId: null,
    });
    expect(result.workflowControlledAssignment).toBe(true);
  });

  it("restores assigneeAgentId when the caller echoes the existing board assigneeUserId unchanged", () => {
    const policy = approvalPolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: boardUserId,
        executionPolicy: policy,
        executionState: pendingApprovalState(policy),
      },
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: { assigneeAgentId: null, assigneeUserId: boardUserId },
      actor: { userId: otherBoardUserId },
      allowBoardOverride: true,
    });

    expect(result.patch).toMatchObject({
      executionState: null,
      assigneeAgentId: coderAgentId,
      assigneeUserId: null,
    });
    expect(result.workflowControlledAssignment).toBe(true);
  });

  it("preserves an explicit caller assigneeAgentId override", () => {
    const policy = approvalPolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: boardUserId,
        executionPolicy: policy,
        executionState: pendingApprovalState(policy),
      },
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: { assigneeAgentId: otherAgentId, assigneeUserId: null },
      actor: { userId: otherBoardUserId },
      allowBoardOverride: true,
    });

    expect(result.patch).toEqual({ executionState: null });
    expect(result.workflowControlledAssignment).toBeUndefined();
  });

  it("preserves an explicit caller reassignment to a different user", () => {
    const policy = approvalPolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: boardUserId,
        executionPolicy: policy,
        executionState: pendingApprovalState(policy),
      },
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: { assigneeAgentId: null, assigneeUserId: otherBoardUserId },
      actor: { userId: otherBoardUserId },
      allowBoardOverride: true,
    });

    expect(result.patch).toEqual({ executionState: null });
    expect(result.workflowControlledAssignment).toBeUndefined();
  });

  it("preserves an explicit caller unassignment", () => {
    const policy = approvalPolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: boardUserId,
        executionPolicy: policy,
        executionState: pendingApprovalState(policy),
      },
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: { assigneeAgentId: null, assigneeUserId: null },
      actor: { userId: otherBoardUserId },
      allowBoardOverride: true,
    });

    expect(result.patch).toEqual({ executionState: null });
    expect(result.workflowControlledAssignment).toBeUndefined();
  });

  it("does not change assignee when cancelling from an approval stage", () => {
    const policy = approvalPolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: boardUserId,
        executionPolicy: policy,
        executionState: pendingApprovalState(policy),
      },
      policy,
      requestedStatus: "cancelled",
      requestedAssigneePatch: {},
      actor: { userId: otherBoardUserId },
      allowBoardOverride: true,
    });

    expect(result.patch).toEqual({ executionState: null });
    expect(result.workflowControlledAssignment).toBeUndefined();
  });

  it("restores the agent returnAssignee when reopening a completed approval stage back to in_progress", () => {
    const policy = approvalPolicy();
    const completedState: IssueExecutionState = {
      ...pendingApprovalState(policy),
      status: "completed",
      currentStageId: null,
      currentStageIndex: null,
      currentStageType: null,
      currentParticipant: null,
      completedStageIds: [policy.stages[0].id, policy.stages[1].id],
    };
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "done",
        assigneeAgentId: null,
        assigneeUserId: boardUserId,
        executionPolicy: policy,
        executionState: completedState,
      },
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
      allowBoardOverride: true,
    });

    expect(result.patch).toMatchObject({
      executionState: null,
      assigneeAgentId: coderAgentId,
      assigneeUserId: null,
    });
    expect(result.workflowControlledAssignment).toBe(true);
  });

  it("does not steal an issue already in in_progress assigned to a human user", () => {
    const policy = approvalPolicy();
    const patch = restoreAgentReturnAssigneePatch({
      requestedStatus: "in_progress",
      currentStatus: "in_progress",
      currentAssignee: { type: "user", agentId: null, userId: boardUserId },
      requestedAssigneePatch: {},
      existingState: {
        ...pendingApprovalState(policy),
        status: "changes_requested",
      },
      issue: {},
      leavingStage: false,
    });
    expect(patch).toBeNull();
  });
});
