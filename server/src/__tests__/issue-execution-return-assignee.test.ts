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
  withChangesReturnAssignee,
} from "../services/issue-execution-return-assignee.ts";

const coderAgentId = "11111111-1111-4111-8111-111111111111";
const qaAgentId = "22222222-2222-4222-8222-222222222222";
const boardUserId = "board-user";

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

  it("still rejects when the issue has no creator", () => {
    const policy = reviewOnlyPolicy();
    expect(() => requestChanges(policy, stuckState(policy))).toThrow(
      "This execution stage has no return assignee",
    );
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
