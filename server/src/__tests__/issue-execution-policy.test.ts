import { describe, expect, it } from "vitest";
import {
  applyIssueExecutionPolicyTransition,
  assertExpectedExecutionStageMatch,
  REVIEW_LOOP_UNBLOCK_ACTION,
  evaluateExecutionPolicyStageSatisfaction,
  findUnreachableExecutionStageForIssue,
  hasRemovedRequiredExecutionStages,
  hydrateLegacyCycleDecisionIds,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
  stripMonitorFromExecutionPolicy,
  withRecordedExecutionDecision,
} from "../services/issue-execution-policy.ts";
import type { IssueExecutionPolicy, IssueExecutionState } from "@paperclipai/shared";
import { buildExecutionPolicy } from "../../../ui/src/lib/issue-execution-policy.ts";

const coderAgentId = "11111111-1111-4111-8111-111111111111";
const qaAgentId = "22222222-2222-4222-8222-222222222222";
const ctoAgentId = "33333333-3333-4333-8333-333333333333";
const ctoUserId = "cto-user";
const boardUserId = "board-user";

describe("stripMonitorFromExecutionPolicy", () => {
  it.each([
    { stages: [] },
    { stages: [{ type: "review", participants: [{ type: "user", userId: boardUserId }] }] },
  ])("retains review limits and protected authorization after monitor cleanup with $stages.length stages", ({ stages }) => {
    const policy = normalizeIssueExecutionPolicy({
      maxReviewRounds: 4,
      authorizationPolicy: { protectedAgent: { blockAssignment: true, blockReason: "Protected executor" } },
      stages,
      monitor: { nextCheckAt: "2099-01-01T00:00:00.000Z" },
    })!;
    const { monitor: _monitor, ...retainedPolicy } = policy;
    expect(stripMonitorFromExecutionPolicy(policy)).toEqual(retainedPolicy);
  });

  it("removes an otherwise empty monitor-only policy", () => {
    const policy = normalizeIssueExecutionPolicy({ monitor: { nextCheckAt: "2099-01-01T00:00:00.000Z" } });
    expect(stripMonitorFromExecutionPolicy(policy)).toBeNull();
    expect(stripMonitorFromExecutionPolicy(null)).toBeNull();
  });
});

function makePolicy(
  stages: Array<{ type: "review" | "approval"; participants: Array<{ type: "agent" | "user"; agentId?: string; userId?: string }> }>,
) {
  return normalizeIssueExecutionPolicy({ stages })!;
}

function twoStagePolicy() {
  return makePolicy([
    { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
    { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
  ]);
}

function reviewOnlyPolicy() {
  return makePolicy([
    { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
  ]);
}

function approvalOnlyPolicy() {
  return makePolicy([
    { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
  ]);
}

describe("normalizeIssueExecutionPolicy", () => {
  it("returns null for null/undefined input", () => {
    expect(normalizeIssueExecutionPolicy(null)).toBeNull();
    expect(normalizeIssueExecutionPolicy(undefined)).toBeNull();
  });

  it("returns null when stages are empty", () => {
    expect(normalizeIssueExecutionPolicy({ stages: [] })).toBeNull();
  });

  it("retains an independent review limit through removing and restoring the last reviewer", () => {
    const original = normalizeIssueExecutionPolicy({
      maxReviewRounds: 4,
      stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
    });
    const edited = buildExecutionPolicy({ existingPolicy: original, reviewerValues: [], approverValues: [] });
    const saved = normalizeIssueExecutionPolicy(edited);
    expect(saved).toEqual({ mode: "normal", commentRequired: true, stages: [], maxReviewRounds: 4 });
    expect(applyIssueExecutionPolicyTransition({
      issue: { status: "in_progress", assigneeAgentId: coderAgentId },
      policy: saved, requestedStatus: "done", requestedAssigneePatch: {}, actor: { agentId: coderAgentId },
    })).toEqual({ patch: {} });
    expect(normalizeIssueExecutionPolicy(buildExecutionPolicy({
      existingPolicy: saved, reviewerValues: [`agent:${qaAgentId}`], approverValues: [],
    }))).toMatchObject({ maxReviewRounds: 4, stages: [{ type: "review" }] });
  });

  it("throws when all participants are invalid (missing agentId)", () => {
    expect(() =>
      normalizeIssueExecutionPolicy({
        stages: [{ type: "review", participants: [{ type: "agent" }] }],
      }),
    ).toThrow("Invalid execution policy");
  });

  it("deduplicates participants within a stage", () => {
    const result = normalizeIssueExecutionPolicy({
      stages: [
        {
          type: "review",
          participants: [
            { type: "agent", agentId: qaAgentId },
            { type: "agent", agentId: qaAgentId },
          ],
        },
      ],
    });
    expect(result!.stages[0].participants).toHaveLength(1);
  });

  it("assigns UUIDs to stages and participants", () => {
    const result = normalizeIssueExecutionPolicy({
      stages: [
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      ],
    });
    expect(result!.stages[0].id).toBeDefined();
    expect(result!.stages[0].participants[0].id).toBeDefined();
  });

  it("always sets commentRequired to true", () => {
    const result = normalizeIssueExecutionPolicy({
      commentRequired: false,
      stages: [
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      ],
    });
    expect(result!.commentRequired).toBe(true);
  });

  it("defaults mode to normal", () => {
    const result = normalizeIssueExecutionPolicy({
      stages: [
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      ],
    });
    expect(result!.mode).toBe("normal");
  });

  it("rejects approvalsNeeded values above 1", () => {
    expect(() =>
      normalizeIssueExecutionPolicy({
        stages: [
          {
            type: "review",
            approvalsNeeded: 2,
            participants: [{ type: "agent", agentId: qaAgentId }],
          },
        ],
      }),
    ).toThrow("Invalid execution policy");
  });

  it("throws for invalid input", () => {
    expect(() => normalizeIssueExecutionPolicy({ stages: [{ type: "invalid_type" }] })).toThrow();
  });

  it("keeps monitor-only policies", () => {
    const result = normalizeIssueExecutionPolicy({
      monitor: {
        nextCheckAt: "2026-04-11T12:30:00.000Z",
        notes: "Check deployment",
        externalRef: "https://example.test/deploy?token=secret",
      },
      stages: [],
    });
    expect(result).toMatchObject({
      stages: [],
      monitor: {
        nextCheckAt: "2026-04-11T12:30:00.000Z",
        notes: "Check deployment",
        scheduledBy: "assignee",
        externalRef: "[redacted]",
      },
    });
  });
});

describe("parseIssueExecutionState", () => {
  it("returns null for null/undefined", () => {
    expect(parseIssueExecutionState(null)).toBeNull();
    expect(parseIssueExecutionState(undefined)).toBeNull();
  });

  it("returns null for invalid shape", () => {
    expect(parseIssueExecutionState({ status: "bogus" })).toBeNull();
  });

  it("parses a valid state", () => {
    const state = parseIssueExecutionState({
      status: "pending",
      currentStageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: qaAgentId },
      returnAssignee: { type: "agent", agentId: coderAgentId },
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });
    expect(state).not.toBeNull();
    expect(state!.status).toBe("pending");
  });
});

describe("issue execution policy transitions", () => {
  describe("happy path: executor → review → approval → done", () => {
    const policy = twoStagePolicy();

    it("routes executor completion into review", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Implemented the feature",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "review",
        returnAssignee: { type: "agent", agentId: coderAgentId },
      });
      expect(result.decision).toBeUndefined();
    });

    it("carries loose review instructions on the pending handoff", () => {
      const reviewInstructions = [
        "Please focus on whether the migration path is reversible.",
        "",
        "- Check failure handling",
        "- Call out any unclear operator instructions",
      ].join("\n");

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Implemented the migration",
        reviewRequest: { instructions: reviewInstructions },
      });

      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        reviewRequest: { instructions: reviewInstructions },
      });
    });

    it("clears loose review instructions with explicit null during a stage transition", () => {
      const reviewStageId = policy.stages[0].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            reviewRequest: { instructions: "Old review request" },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Ready for review",
        reviewRequest: null,
      });

      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        reviewRequest: null,
      });
    });

    it("reviewer approves → advances to approval stage", () => {
      const reviewStageId = policy.stages[0].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "QA signoff complete",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBeNull();
      expect(result.patch.assigneeUserId).toBe(ctoUserId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "approval",
        completedStageIds: [reviewStageId],
        currentParticipant: { type: "user", userId: ctoUserId },
      });
      expect(result.decision).toMatchObject({
        stageId: reviewStageId,
        stageType: "review",
        outcome: "approved",
      });
    });

    it("lets a reviewer provide loose instructions for the next approval stage", () => {
      const reviewStageId = policy.stages[0].id;
      const approvalInstructions = "Please decide whether this is ready to ship, with any launch caveats.";
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            reviewRequest: { instructions: "Review the implementation details." },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "QA signoff complete",
        reviewRequest: { instructions: approvalInstructions },
      });

      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "approval",
        currentParticipant: { type: "user", userId: ctoUserId },
        reviewRequest: { instructions: approvalInstructions },
      });
    });

    it("approver approves → marks completed (allows done)", () => {
      const reviewStageId = policy.stages[0].id;
      const approvalStageId = policy.stages[1].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: approvalStageId,
            currentStageIndex: 1,
            currentStageType: "approval",
            currentParticipant: { type: "user", userId: ctoUserId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [reviewStageId],
            lastDecisionId: null,
            lastDecisionOutcome: null,
            completionRequested: true,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Approved, ship it",
      });

      expect(result.patch.executionState).toMatchObject({
        status: "completed",
        completedStageIds: expect.arrayContaining([reviewStageId, approvalStageId]),
        lastDecisionOutcome: "approved",
      });
      expect(result.decision).toMatchObject({
        stageId: approvalStageId,
        stageType: "approval",
        outcome: "approved",
      });
      // status should NOT be overridden — caller can set done
      expect(result.patch.status).toBeUndefined();
    });
  });

  describe("changes requested flow", () => {
    const policy = twoStagePolicy();
    const reviewStageId = policy.stages[0].id;

    it("reviewer requests changes → returns to executor", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Needs another pass on edge cases",
      });

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        currentStageType: "review",
        returnAssignee: { type: "agent", agentId: coderAgentId },
        lastDecisionOutcome: "changes_requested",
      });
      expect(result.decision).toMatchObject({
        stageId: reviewStageId,
        stageType: "review",
        outcome: "changes_requested",
      });
    });

    it("executor re-submits after changes → returns to same review stage", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "changes_requested",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: "changes_requested",
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Fixed edge cases",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: reviewStageId,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
      });
    });
  });

  describe("review-only policy (no approval stage)", () => {
    const policy = reviewOnlyPolicy();
    const reviewStageId = policy.stages[0].id;

    it("reviewer approval completes the policy", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "LGTM",
      });

      expect(result.patch.executionState).toMatchObject({
        status: "completed",
        completedStageIds: [reviewStageId],
        lastDecisionOutcome: "approved",
      });
      expect(result.decision).toMatchObject({
        stageType: "review",
        outcome: "approved",
      });
    });
  });

  describe("review stage with requireReviewedSha", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    function flaggedPolicy(requireReviewedSha: boolean | undefined) {
      return normalizeIssueExecutionPolicy({
        stages: [
          {
            type: "review",
            ...(requireReviewedSha === undefined ? {} : { requireReviewedSha }),
            participants: [{ type: "agent", agentId: qaAgentId }],
          },
        ],
      })!;
    }
    function approve(input: {
      policy: IssueExecutionPolicy;
      commentBody?: string;
      decision?: "approve" | "request_changes";
      requestedStatus?: string;
    }) {
      const stageId = input.policy.stages[0]!.id;
      return applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: input.policy,
          executionState: {
            status: "pending",
            currentStageId: stageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: input.policy,
        requestedStatus: input.requestedStatus,
        decision: input.decision,
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: input.commentBody,
      });
    }

    it.each([
      { name: "approve, flagged, no line", flag: true, decision: "approve" as const, body: "LGTM", recorded: false },
      { name: "status done, flagged, no line", flag: true, status: "done", body: "LGTM", recorded: false },
      { name: "approve, flagged, comment omitted", flag: true, decision: "approve" as const, body: undefined, recorded: false },
      { name: "status done, flagged, comment omitted", flag: true, status: "done", body: undefined, recorded: false },
      { name: "approve, flagged, whitespace comment", flag: true, decision: "approve" as const, body: "  \n ", recorded: false },
      { name: "approve, flagged, short sha", flag: true, decision: "approve" as const, body: "LGTM\nReviewed-SHA: 0123456", recorded: false },
      { name: "approve, flagged, uppercase sha", flag: true, decision: "approve" as const, body: `LGTM\nReviewed-SHA: ${sha.toUpperCase()}`, recorded: false },
      { name: "approve, flagged, last line invalid", flag: true, decision: "approve" as const, body: `Reviewed-SHA: ${sha}\nReviewed-SHA: nope`, recorded: false },
      { name: "approve, flagged, valid line", flag: true, decision: "approve" as const, body: `LGTM\n\nReviewed-SHA: ${sha}`, recorded: true },
      { name: "status done, flagged, valid line", flag: true, status: "done", body: `reviewed-sha:  ${sha}  `, recorded: true },
      { name: "approve, unflagged, no line", flag: undefined, decision: "approve" as const, body: "LGTM", recorded: true },
      { name: "approve, flag false, no line", flag: false, decision: "approve" as const, body: "LGTM", recorded: true },
    ])("$name → recorded: $recorded", ({ flag, decision, status, body, recorded }) => {
      const policy = flaggedPolicy(flag);
      const run = () => approve({ policy, commentBody: body, decision, requestedStatus: status });
      if (recorded) {
        const result = run();
        expect(result.decision).toMatchObject({ stageType: "review", outcome: "approved" });
        expect(result.patch.executionState).toMatchObject({ status: "completed" });
        return;
      }
      let error: any;
      try {
        run();
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeDefined();
      expect(error.status).toBe(422);
      expect(error.details).toMatchObject({
        code: "reviewed_sha_required",
        stageId: policy.stages[0]!.id,
        stageType: "review",
      });
      expect(error.message).toContain("Reviewed-SHA: <sha>");
      expect(error.message).toContain("40-character lowercase hexadecimal");
    });

    it("keeps the generic missing-comment error on unflagged stages", () => {
      expect(() => approve({ policy: flaggedPolicy(undefined), decision: "approve" })).toThrow(
        expect.objectContaining({
          status: 422,
          details: expect.objectContaining({ code: "structured_review_decision_required" }),
        }),
      );
    });

    it("does not require the line to request changes", () => {
      const result = approve({
        policy: flaggedPolicy(true),
        commentBody: "Please add tests.",
        decision: "request_changes",
      });
      expect(result.decision).toMatchObject({ outcome: "changes_requested" });
    });

    it("keeps the flag through normalization and the board UI policy editor", () => {
      const policy = flaggedPolicy(true);
      expect(policy.stages[0]).toMatchObject({ type: "review", requireReviewedSha: true });
      expect(flaggedPolicy(false).stages[0]).not.toHaveProperty("requireReviewedSha");
      const edited = buildExecutionPolicy({
        existingPolicy: policy,
        reviewerValues: [`agent:${qaAgentId}`, `agent:${ctoAgentId}`],
        approverValues: [],
      });
      expect(edited?.stages[0]).toMatchObject({ type: "review", requireReviewedSha: true });
    });

    it("rejects the flag on approval stages", () => {
      expect(() =>
        normalizeIssueExecutionPolicy({
          stages: [
            { type: "approval", requireReviewedSha: true, participants: [{ type: "user", userId: ctoUserId }] },
          ],
        }),
      ).toThrow("Invalid execution policy");
    });

    it("treats dropping the flag as removing the stage", () => {
      const previous = flaggedPolicy(true);
      const { requireReviewedSha: _dropped, ...weakened } = previous.stages[0]!;
      expect(
        hasRemovedRequiredExecutionStages(previous, { ...previous, stages: [weakened] }).map((stage) => stage.id),
      ).toEqual([previous.stages[0]!.id]);
      expect(hasRemovedRequiredExecutionStages(previous, previous)).toEqual([]);
    });
  });

  describe("approval-only policy (no review stage)", () => {
    const policy = approvalOnlyPolicy();

    it("executor completion routes directly to approval", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeUserId).toBe(ctoUserId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "approval",
      });
    });
  });

  describe("access control", () => {
    const policy = twoStagePolicy();
    const reviewStageId = policy.stages[0].id;

    it("non-participant cannot advance the active stage", () => {
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: { assigneeUserId: boardUserId },
          actor: { agentId: coderAgentId },
          commentBody: "Trying to bypass review",
        }),
      ).toThrow("Only the active reviewer or approver can advance");
    });

    it("board override can cancel an active review without recording an approval decision", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "cancelled",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Cancelling this task",
      });

      expect(result.patch).toEqual({ executionState: null });
      expect(result.decision).toBeUndefined();
      expect(result.workflowControlledAssignment).toBeUndefined();
    });

    it("board override can cancel a drifted pending review without rebuilding the pending stage", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "blocked",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "cancelled",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Cancelling this drifted task",
      });

      expect(result.patch).toEqual({ executionState: null });
      expect(result.decision).toBeUndefined();
      expect(result.workflowControlledAssignment).toBeUndefined();
    });

    it("board override reassignment to an eligible participant re-pends the stage", () => {
      const multiReviewerPolicy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: qaAgentId },
            { type: "agent", agentId: ctoAgentId },
          ],
        },
      ]);
      const multiReviewerStageId = multiReviewerPolicy.stages[0].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: multiReviewerPolicy,
          executionState: {
            status: "pending",
            currentStageId: multiReviewerStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: multiReviewerPolicy,
        requestedAssigneePatch: { assigneeAgentId: ctoAgentId },
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Swapping the reviewer",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(ctoAgentId);
      expect(result.patch.assigneeUserId).toBeNull();
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: multiReviewerStageId,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: ctoAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
      });
      expect(result.decision).toBeUndefined();
    });

    it("board override reassignment to a non-participant dissolves the review", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedAssigneePatch: { assigneeAgentId: coderAgentId },
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Handing the task back",
      });

      expect(result.patch).toEqual({ executionState: null, status: "in_progress" });
      expect(result.decision).toBeUndefined();
      expect(result.workflowControlledAssignment).toBeUndefined();
    });

    it("board override unassignment dissolves the review instead of stranding in_review", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedAssigneePatch: { assigneeAgentId: null, assigneeUserId: null },
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Unassigning the reviewer",
      });

      expect(result.patch).toEqual({ executionState: null, status: "in_progress" });
      expect(result.decision).toBeUndefined();
      expect(result.workflowControlledAssignment).toBeUndefined();
    });

    it("non-participant can still post non-advancing updates", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Just a note",
      });

      // No error — just no patch modifications
      expect(result.patch).toEqual({});
    });
  });

  describe("comment requirements", () => {
    const policy = twoStagePolicy();
    const reviewStageId = policy.stages[0].id;

    it("approval without comment throws", () => {
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "",
        }),
      ).toThrow(/Approving a review or approval stage requires a comment.*same PATCH request.*prior comments are not considered/);
    });

    it("changes requested without comment throws", () => {
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "in_progress",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: null,
        }),
      ).toThrow(/Requesting changes requires a comment.*same PATCH request.*prior comments are not considered/);
    });

    it("whitespace-only comment is treated as empty", () => {
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "   ",
        }),
      ).toThrow("requires a comment");
    });
  });

  describe("policy removal mid-flow", () => {
    it("clears execution state when policy removed and returns to executor", () => {
      // Use a real UUID for currentStageId so parseIssueExecutionState succeeds
      const stageId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: null,
          executionState: {
            status: "pending",
            currentStageId: stageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: null,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      });

      expect(result.patch.executionState).toBeNull();
      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    });

    it("clears execution state without assignee change when not in_review", () => {
      const stageId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: null,
          executionState: {
            status: "changes_requested",
            currentStageId: stageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: "changes_requested",
          },
        },
        policy: null,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch.executionState).toBeNull();
      // Not in_review, so no status/assignee change
      expect(result.patch.status).toBeUndefined();
    });
  });

  describe("reopening from done/cancelled clears state", () => {
    it("reopening a done issue clears execution state", () => {
      const policy = twoStagePolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "done",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "completed",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [policy.stages[0].id, policy.stages[1].id],
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
          },
        },
        policy,
        requestedStatus: "todo",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
      });

      expect(result.patch.executionState).toBeNull();
    });
  });

  describe("no-op transitions", () => {
    const policy = twoStagePolicy();
    const reviewStageId = policy.stages[0].id;

    it("non-done status change without review context is a no-op", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "blocked",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toEqual({});
    });

    it("coerces a malformed executor in_review patch into the first policy stage", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: { assigneeUserId: boardUserId },
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionState: {
          status: "pending",
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
        },
      });
    });

    it("reasserts the active stage when issue status drifted out of in_review", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: { assigneeAgentId: coderAgentId },
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionState: {
          status: "pending",
          currentStageId: reviewStageId,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
        },
      });
    });

    it("no policy and no state is a no-op", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: null,
          executionState: null,
        },
        policy: null,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toEqual({});
    });

    it("does not auto-start workflow when policy is added to an already in_review issue", () => {
      const reviewOnly = reviewOnlyPolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: boardUserId,
          executionPolicy: null,
          executionState: null,
        },
        policy: reviewOnly,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
      });

      expect(result.patch).toEqual({});
    });
  });

  describe("multi-participant stages", () => {
    it("selects the preferred participant when explicitly requested", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: qaAgentId },
            { type: "agent", agentId: ctoAgentId },
          ],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: { assigneeAgentId: ctoAgentId },
        actor: { agentId: coderAgentId },
        commentBody: "Ready for review",
      });

      expect(result.patch.assigneeAgentId).toBe(ctoAgentId);
    });

    it("falls back to first participant when no preference given", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: qaAgentId },
            { type: "agent", agentId: ctoAgentId },
          ],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Ready for review",
      });

      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
    });

    it("excludes the return assignee from participant selection", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: coderAgentId },
            { type: "agent", agentId: qaAgentId },
          ],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      // coderAgentId is the returnAssignee, so QA should be selected
      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
    });

    it("skips a self-review-only stage and completes the workflow", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [{ type: "agent", agentId: coderAgentId }],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      expect(result.patch).toMatchObject({
        executionState: {
          status: "completed",
          currentStageType: null,
          currentParticipant: null,
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [policy.stages[0].id],
        },
      });
      expect(result.patch.status).toBeUndefined();
      expect(result.patch.assigneeAgentId).toBeUndefined();
    });

    it("skips a self-review-only review stage and advances to approval", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [{ type: "agent", agentId: coderAgentId }],
        },
        {
          type: "approval",
          participants: [{ type: "user", userId: ctoUserId }],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: ctoUserId,
        executionState: {
          status: "pending",
          currentStageType: "approval",
          currentParticipant: { type: "user", userId: ctoUserId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [policy.stages[0].id],
        },
      });
    });
  });

  describe("review approval does not close unfinished delivery (APP-306)", () => {
    function pendingReviewIssue(
      policy: IssueExecutionPolicy,
      stateOverrides: Partial<IssueExecutionState> = {},
    ) {
      return {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: {
          status: "pending",
          currentStageId: policy.stages[0].id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          reviewRequest: null,
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          ...stateOverrides,
        } as IssueExecutionState,
      };
    }

    function executorHandoff(policy: IssueExecutionPolicy, requestedStatus: "in_review" | "done") {
      return applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus,
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "PR is up; merge, rollout and verification still to do",
      });
    }

    function approve(issue: ReturnType<typeof pendingReviewIssue>, policy: IssueExecutionPolicy) {
      return applyIssueExecutionPolicyTransition({
        issue,
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Approved",
      });
    }

    it("records whether the executor handed off for review or marked the work complete", () => {
      const policy = reviewOnlyPolicy();
      expect(executorHandoff(policy, "in_review").patch.executionState).toMatchObject({
        status: "pending",
        completionRequested: false,
      });
      expect(executorHandoff(policy, "done").patch.executionState).toMatchObject({
        status: "pending",
        completionRequested: true,
      });
    });

    it("an approved review stage returns the issue to its executor and keeps it open", () => {
      const policy = reviewOnlyPolicy();
      const handoff = executorHandoff(policy, "in_review");
      const issue = {
        ...pendingReviewIssue(policy),
        executionState: handoff.patch.executionState as IssueExecutionState,
      };

      const result = approve(issue, policy);

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
      expect(result.patch.assigneeUserId).toBeNull();
      expect(result.workflowControlledAssignment).toBe(true);
      expect(result.patch.executionState).toMatchObject({
        status: "completed",
        completedStageIds: [policy.stages[0].id],
        lastDecisionOutcome: "approved",
        returnAssignee: { type: "agent", agentId: coderAgentId },
      });
      expect(result.decision).toMatchObject({ stageType: "review", outcome: "approved", body: "Approved" });
    });

    it("hands back when the stored state predates the completion flag", () => {
      const policy = reviewOnlyPolicy();
      const result = approve(pendingReviewIssue(policy), policy);

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    });

    it("restores a user executor", () => {
      const policy = reviewOnlyPolicy();
      const result = approve(
        pendingReviewIssue(policy, { returnAssignee: { type: "user", userId: boardUserId } }),
        policy,
      );

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBeNull();
      expect(result.patch.assigneeUserId).toBe(boardUserId);
    });

    it("after the hand-back, the executor can close the issue without restarting review", () => {
      const policy = reviewOnlyPolicy();
      const approved = approve(pendingReviewIssue(policy, { completionRequested: false }), policy);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: approved.patch.executionState as IssueExecutionState,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Merged, rolled out and verified in production",
      });

      expect(result.patch).toEqual({});
      expect(result.decision).toBeUndefined();
    });

    it("final stage after an explicit executor completion still closes the issue", () => {
      const policy = reviewOnlyPolicy();
      const handoff = executorHandoff(policy, "done");
      const issue = {
        ...pendingReviewIssue(policy),
        executionState: handoff.patch.executionState as IssueExecutionState,
      };

      const result = approve(issue, policy);

      expect(result.patch.status).toBeUndefined();
      expect(result.patch.assigneeAgentId).toBeUndefined();
      expect(result.patch.executionState).toMatchObject({ status: "completed", completionRequested: true });
      expect(result.decision).toMatchObject({ outcome: "approved" });
    });

    it("a remaining approval stage still gates the issue, and its approval hands back", () => {
      const policy = twoStagePolicy();
      const reviewApproved = approve(pendingReviewIssue(policy, { completionRequested: false }), policy);

      expect(reviewApproved.patch.status).toBe("in_review");
      expect(reviewApproved.patch.assigneeUserId).toBe(ctoUserId);
      expect(reviewApproved.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "approval",
        completionRequested: false,
      });

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: reviewApproved.patch.executionState as IssueExecutionState,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Approved",
      });

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
      expect(result.patch.executionState).toMatchObject({ status: "completed" });
    });

    it("changes requested still returns to the executor, and the resubmission decides completion", () => {
      const policy = reviewOnlyPolicy();
      const changes = applyIssueExecutionPolicyTransition({
        issue: pendingReviewIssue(policy, { completionRequested: false }),
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Fix the edge case",
      });
      expect(changes.patch.status).toBe("in_progress");
      expect(changes.patch.assigneeAgentId).toBe(coderAgentId);
      expect(changes.patch.executionState).toMatchObject({ status: "changes_requested" });

      const resubmitted = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: changes.patch.executionState as IssueExecutionState,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Fixed; delivery complete",
      });
      expect(resubmitted.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "review",
        completionRequested: true,
      });
    });
  });

  describe("final stage completion terminates the policy (#7893)", () => {
    function threeStagePolicy() {
      return makePolicy([
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        { type: "review", participants: [{ type: "agent", agentId: ctoAgentId }] },
        { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      ]);
    }

    it("final-stage approval completes even when earlier completedStageIds are stale", () => {
      const policy = threeStagePolicy();
      const approvalStageId = policy.stages[2].id;
      // completedStageIds reference stage ids from a previous version of the
      // embedded policy (stage ids regenerate when the policy is re-sent or
      // edited mid-flow); only the active final stage id still matches.
      const staleStageIds = [
        "99999999-9999-4999-8999-999999999991",
        "99999999-9999-4999-8999-999999999992",
      ];
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: approvalStageId,
            currentStageIndex: 2,
            currentStageType: "approval",
            currentParticipant: { type: "user", userId: ctoUserId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: staleStageIds,
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
            completionRequested: true,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Approved, ship it",
      });

      // Must terminate the policy, not wrap around to the first stage.
      expect(result.patch.executionState).toMatchObject({
        status: "completed",
        completedStageIds: expect.arrayContaining([...staleStageIds, approvalStageId]),
        lastDecisionOutcome: "approved",
      });
      expect(result.patch.status).toBeUndefined();
      expect(result.patch.assigneeAgentId).toBeUndefined();
      expect(result.decision).toMatchObject({
        stageId: approvalStageId,
        stageType: "approval",
        outcome: "approved",
      });
    });

    it("non-final stage approval still advances forward to the next stage", () => {
      const policy = threeStagePolicy();
      const firstStageId = policy.stages[0].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: firstStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "QA pass",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(ctoAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: policy.stages[1].id,
        currentStageIndex: 1,
        completedStageIds: [firstStageId],
      });
    });

    it("final-stage changes requested still returns to the executor", () => {
      const policy = threeStagePolicy();
      const approvalStageId = policy.stages[2].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: approvalStageId,
            currentStageIndex: 2,
            currentStageType: "approval",
            currentParticipant: { type: "user", userId: ctoUserId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [policy.stages[0].id, policy.stages[1].id],
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Needs rework before release",
      });

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        currentStageId: approvalStageId,
        lastDecisionOutcome: "changes_requested",
      });
    });

    it("a completed execution state does not restart the workflow on done", () => {
      const policy = threeStagePolicy();
      // Completed state whose stage ids no longer match the current policy
      // (e.g. policy re-sent with regenerated ids after the chain finished).
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: {
            status: "completed",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [
              "99999999-9999-4999-8999-999999999991",
              "99999999-9999-4999-8999-999999999992",
              "99999999-9999-4999-8999-999999999993",
            ],
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Closing out",
      });

      // No rewind to the first stage — the caller's done is allowed through.
      expect(result.patch).toEqual({});
    });

    it("reopening a done issue straight into review starts a fresh review cycle (APP-1401)", () => {
      const policy = reviewOnlyPolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "done",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "completed",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [policy.stages[0].id],
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
          },
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "New PR head after the merge-blocking fix; needs a fresh exact-SHA review",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: policy.stages[0].id,
        completedStageIds: [],
        returnAssignee: { type: "agent", agentId: coderAgentId },
      });
    });

    it("reopening a done issue with no stored state into review still starts the review (APP-1401)", () => {
      const policy = reviewOnlyPolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "done",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Reopened for review",
      });

      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        returnAssignee: { type: "agent", agentId: coderAgentId },
      });
    });

    it("in_review after a completed review starts a fresh review cycle for the new head (APP-1401)", () => {
      const policy = reviewOnlyPolicy();
      const reviewStageId = policy.stages[0].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "completed",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: { type: "agent", agentId: coderAgentId },
            reviewRequest: null,
            completedStageIds: [reviewStageId],
            lastDecisionId: "44444444-4444-4444-8444-444444444444",
            lastDecisionOutcome: "approved",
            cycleDecisionIds: ["44444444-4444-4444-8444-444444444444"],
            changesRequestedCount: 1,
            completionRequested: true,
          },
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Submitting for the fresh exact-SHA review at 71e4653f",
      });

      expect(result.workflowControlledAssignment).toBe(true);
      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
      });
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: reviewStageId,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
        completedStageIds: [],
        cycleDecisionIds: [],
        changesRequestedCount: 0,
        completionRequested: false,
      });
    });

    it("in_review after a completed multi-stage chain restarts from the first stage", () => {
      const policy = twoStagePolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "completed",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [policy.stages[0].id, policy.stages[1].id],
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
          },
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "New head pushed",
      });

      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: policy.stages[0].id,
        currentParticipant: { type: "agent", agentId: qaAgentId },
        completedStageIds: [],
      });
    });

    it("in_review after a completed workflow resets all stages and preserves reviewRequest even when a stage was added after completion (APP-4270)", () => {
      const policy = twoStagePolicy();
      const reviewStageId = policy.stages[0].id;
      const priorDecisionId = "55555555-5555-4555-8555-555555555555";
      const reviewRequest = { instructions: "Head moved to d93d6f1 and touched sensitive paths; please re-review." };
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "completed",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
            reviewRequest: null,
            completedStageIds: [reviewStageId],
            lastDecisionId: priorDecisionId,
            lastDecisionOutcome: "approved",
            cycleDecisionIds: [priorDecisionId],
            completionRequested: false,
          },
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        reviewRequest,
      });

      expect(result.workflowControlledAssignment).toBe(true);
      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
      });
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: reviewStageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId, userId: null },
        returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
        reviewRequest,
        completedStageIds: [],
        cycleDecisionIds: [],
        changesRequestedCount: 0,
        completionRequested: false,
      });
    });

    it("in_review after a completed workflow uses the reassigned executor as returnAssignee (APP-4270)", () => {
      const policy = twoStagePolicy();
      const reviewStageId = policy.stages[0].id;
      const approvalStageId = policy.stages[1].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "completed",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            // Previously executed by the sole approver; reassigned to coderAgentId before restarting review.
            returnAssignee: { type: "user", agentId: null, userId: ctoUserId },
            reviewRequest: null,
            completedStageIds: [reviewStageId, approvalStageId],
            lastDecisionId: "66666666-6666-4666-8666-666666666666",
            lastDecisionOutcome: "approved",
            cycleDecisionIds: ["66666666-6666-4666-8666-666666666666"],
          },
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
      });
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: reviewStageId,
        returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
        completedStageIds: [],
        cycleDecisionIds: [],
      });
    });
  });

  describe("changes requested with no return assignee", () => {
    // Integrations (e.g. the GitHub plugin's unlinked-PR review issues) can
    // create an issue directly in review with no executor to bounce back to.
    function directReviewIssue(stateOverrides: Partial<IssueExecutionState> = {}, issueOverrides: Record<string, unknown> = {}) {
      const policy = reviewOnlyPolicy();
      const reviewStageId = policy.stages[0].id;
      return {
        policy,
        reviewStageId,
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: null,
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
            ...stateOverrides,
          },
          ...issueOverrides,
        },
      };
    }

    it("records the decision and returns the issue to unassigned todo", () => {
      const { policy, reviewStageId, issue } = directReviewIssue();
      const result = applyIssueExecutionPolicyTransition({
        issue,
        policy,
        decision: "request_changes",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Changes needed",
      });

      expect(result.decision).toEqual({
        stageId: reviewStageId,
        stageType: "review",
        outcome: "changes_requested",
        body: "Changes needed",
      });
      expect(result.patch.status).toBe("todo");
      expect(result.patch.assigneeAgentId).toBeNull();
      expect(result.patch.assigneeUserId).toBeNull();
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        currentStageId: reviewStageId,
        currentStageType: "review",
        returnAssignee: null,
        lastDecisionOutcome: "changes_requested",
        changesRequestedCount: 1,
      });
      expect(result.workflowControlledAssignment).toBe(true);
    });

    it("increments an existing round count", () => {
      const { policy, issue } = directReviewIssue({ changesRequestedCount: 1 });
      const result = applyIssueExecutionPolicyTransition({
        issue,
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Still needs work",
      });

      expect(result.patch.status).toBe("todo");
      expect(result.patch.assigneeAgentId).toBeNull();
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        changesRequestedCount: 2,
      });
    });

    it("still requires a comment", () => {
      const { policy, issue } = directReviewIssue();
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue,
          policy,
          decision: "request_changes",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "  ",
        }),
      ).toThrow("Requesting changes requires a comment");
    });

    it("blocks on the responsible human at the round cap without a return assignee", () => {
      const { policy, reviewStageId, issue } = directReviewIssue(
        { changesRequestedCount: 2 },
        { responsibleUserId: boardUserId },
      );
      const result = applyIssueExecutionPolicyTransition({
        issue,
        policy,
        decision: "request_changes",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Round three — not converging",
      });

      expect(result.decision).toMatchObject({ outcome: "changes_requested" });
      expect(result.workflowBlocked).toBe(true);
      expect(result.patch.status).toBe("blocked");
      expect(result.patch.assigneeAgentId).toBeNull();
      expect(result.patch.assigneeUserId).toBe(boardUserId);
      expect(result.patch.unblockDescriptor).toEqual({
        owner: { userId: boardUserId },
        action: REVIEW_LOOP_UNBLOCK_ACTION,
      });
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        currentStageId: reviewStageId,
        returnAssignee: null,
        changesRequestedCount: 0,
      });
    });

    it("falls back to unassigned todo at the round cap when no human can take the hold", () => {
      const { policy, issue } = directReviewIssue({ changesRequestedCount: 2 });
      const result = applyIssueExecutionPolicyTransition({
        issue,
        policy,
        decision: "request_changes",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Round three",
      });

      expect(result.patch.status).toBe("todo");
      expect(result.patch.assigneeAgentId).toBeNull();
      expect(result.patch.assigneeUserId).toBeNull();
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        changesRequestedCount: 3,
      });
    });
  });

  describe("multi-stage review with no return assignee", () => {
    // A two-stage review created directly in review (no executor). The stage
    // participants must never be recorded as the return assignee.
    function directTwoStageIssue(stateOverrides: Partial<IssueExecutionState> = {}, issueOverrides: Record<string, unknown> = {}) {
      const policy = twoStagePolicy();
      const [reviewStage, approvalStage] = policy.stages;
      return {
        policy,
        reviewStageId: reviewStage.id,
        approvalStageId: approvalStage.id,
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStage.id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: null,
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
            ...stateOverrides,
          },
          ...issueOverrides,
        },
      };
    }

    function approveBothStages(stateOverrides: Partial<IssueExecutionState> = {}) {
      const { policy, reviewStageId, approvalStageId, issue } = directTwoStageIssue(stateOverrides);
      const stage1 = applyIssueExecutionPolicyTransition({
        issue,
        policy,
        decision: "approve",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Review looks good",
      });
      const afterStage1 = { ...issue, ...stage1.patch } as typeof issue;
      const stage2 = applyIssueExecutionPolicyTransition({
        issue: afterStage1,
        policy,
        decision: "approve",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Approved",
      });
      return { reviewStageId, approvalStageId, stage1, stage2 };
    }

    it("keeps returnAssignee null when Stage 1 approval advances to Stage 2", () => {
      const { reviewStageId, approvalStageId, stage1 } = approveBothStages();

      expect(stage1.patch).toMatchObject({ status: "in_review", assigneeAgentId: null, assigneeUserId: ctoUserId });
      expect(stage1.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: approvalStageId,
        currentParticipant: { type: "user", userId: ctoUserId },
        returnAssignee: null,
        completedStageIds: [reviewStageId],
      });
    });

    it("hands the issue to unassigned todo on final approval instead of the Stage 1 reviewer", () => {
      const { reviewStageId, approvalStageId, stage2 } = approveBothStages();

      expect(stage2.decision).toMatchObject({ stageId: approvalStageId, outcome: "approved" });
      expect(stage2.patch).toMatchObject({ status: "todo", assigneeAgentId: null, assigneeUserId: null });
      expect(stage2.patch.executionState).toMatchObject({
        status: "completed",
        returnAssignee: null,
        completedStageIds: [reviewStageId, approvalStageId],
      });
    });

    it("closes the issue unassigned on final approval when completion was requested", () => {
      const { stage2 } = approveBothStages({ completionRequested: true });

      expect(stage2.patch).toMatchObject({ status: "done", assigneeAgentId: null, assigneeUserId: null });
      expect(stage2.patch.executionState).toMatchObject({ status: "completed", returnAssignee: null });
      expect(stage2.workflowControlledAssignment).toBe(true);
    });

    it("keeps returnAssignee null when a drifted assignee is re-pended onto the stage", () => {
      const { policy, issue } = directTwoStageIssue({}, { assigneeAgentId: coderAgentId });
      const result = applyIssueExecutionPolicyTransition({
        issue,
        policy,
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toMatchObject({ status: "in_review", assigneeAgentId: qaAgentId });
      expect(result.patch.executionState).toMatchObject({ status: "pending", returnAssignee: null });
    });

    it("keeps returnAssignee null when a stored non-participant is replaced", () => {
      const { policy, issue } = directTwoStageIssue({ currentParticipant: { type: "agent", agentId: ctoAgentId } });
      const result = applyIssueExecutionPolicyTransition({
        issue,
        policy,
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      });

      expect(result.patch).toMatchObject({ status: "in_review", assigneeAgentId: qaAgentId });
      expect(result.patch.executionState).toMatchObject({
        currentParticipant: { type: "agent", agentId: qaAgentId },
        returnAssignee: null,
      });
    });

    it("keeps returnAssignee null on a board reassignment to a stage participant", () => {
      const policy = makePolicy([
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }, { type: "agent", agentId: ctoAgentId }] },
      ]);
      const { issue } = directTwoStageIssue({ currentStageId: policy.stages[0].id }, { executionPolicy: policy });
      const result = applyIssueExecutionPolicyTransition({
        issue,
        policy,
        requestedAssigneePatch: { assigneeAgentId: ctoAgentId, assigneeUserId: null },
        actor: { userId: boardUserId },
        allowBoardOverride: true,
      });

      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentParticipant: { type: "agent", agentId: ctoAgentId },
        returnAssignee: null,
      });
    });

    it("still preserves a real return assignee through a stage advance", () => {
      const { stage1, stage2 } = approveBothStages({ returnAssignee: { type: "agent", agentId: coderAgentId } });

      expect(stage1.patch.executionState).toMatchObject({ returnAssignee: { type: "agent", agentId: coderAgentId } });
      expect(stage2.patch).toMatchObject({ status: "in_progress", assigneeAgentId: coderAgentId });
    });
  });

  describe("approval stage changes requested → bounces back to executor", () => {
    it("approver requests changes during approval stage", () => {
      const policy = twoStagePolicy();
      const reviewStageId = policy.stages[0].id;
      const approvalStageId = policy.stages[1].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: approvalStageId,
            currentStageIndex: 1,
            currentStageType: "approval",
            currentParticipant: { type: "user", userId: ctoUserId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [reviewStageId],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Not happy with the approach, needs rework",
      });

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        currentStageType: "approval",
        lastDecisionOutcome: "changes_requested",
      });
      expect(result.decision).toMatchObject({
        stageId: approvalStageId,
        stageType: "approval",
        outcome: "changes_requested",
      });
    });
  });

  describe("user participants", () => {
    it("handles user-type reviewer participant correctly", () => {
      const policy = makePolicy([
        { type: "review", participants: [{ type: "user", userId: boardUserId }] },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBeNull();
      expect(result.patch.assigneeUserId).toBe(boardUserId);
    });
  });

  describe("policy edits while a stage is active", () => {
    it("clears the active execution state when its stage is removed from the policy", () => {
      const reviewAndApproval = twoStagePolicy();
      const approvalOnly = approvalOnlyPolicy();

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: reviewAndApproval,
          executionState: {
            status: "pending",
            currentStageId: reviewAndApproval.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: approvalOnly,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
      });

      expect(result.patch).toMatchObject({
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionState: null,
      });
    });

    it("reassigns the active stage when the current participant is removed", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: qaAgentId },
            { type: "agent", agentId: ctoAgentId },
          ],
        },
      ]);
      const updatedPolicy = makePolicy([
        {
          type: "review",
          participants: [{ type: "agent", agentId: ctoAgentId }],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: policy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: {
          ...updatedPolicy,
          stages: [{ ...updatedPolicy.stages[0], id: policy.stages[0].id }],
        },
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: ctoAgentId,
        assigneeUserId: null,
        executionState: {
          status: "pending",
          currentStageId: policy.stages[0].id,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: ctoAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
        },
      });
    });
  });

  describe("replacing executionPolicy mid-cycle must not let done skip a live review", () => {
    it("rejects done when a new executionPolicy regenerates the stage id during changes_requested", () => {
      const originalPolicy = twoStagePolicy();
      const replacementPolicy = twoStagePolicy();

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_progress",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: originalPolicy,
            executionState: {
              status: "changes_requested",
              currentStageId: originalPolicy.stages[0].id,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: "changes_requested",
            },
          },
          // A brand-new policy object has freshly generated stage ids, so the
          // stored currentStageId from the live review no longer resolves.
          policy: replacementPolicy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: coderAgentId },
        }),
      ).toThrow(expect.objectContaining({ status: 422, details: { code: "unexecuted_review_stage" } }));
    });

    it("rejects done when a new executionPolicy regenerates the stage id during a pending review", () => {
      const originalPolicy = twoStagePolicy();
      const replacementPolicy = twoStagePolicy();

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: originalPolicy,
            executionState: {
              status: "pending",
              currentStageId: originalPolicy.stages[0].id,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy: replacementPolicy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
        }),
      ).toThrow(expect.objectContaining({ status: 422, details: { code: "unexecuted_review_stage" } }));
    });

    it("lets a board cancellation through: the live cycle is abandoned, not claimed complete", () => {
      const originalPolicy = twoStagePolicy();
      const replacementPolicy = twoStagePolicy();

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: originalPolicy,
          executionState: {
            status: "pending",
            currentStageId: originalPolicy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: replacementPolicy,
        requestedStatus: "cancelled",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      });

      // The orphaned cycle is cleared; the requested `cancelled` itself is
      // applied by the caller, so the transition emits no status override.
      expect(result.patch).toEqual({ executionState: null });
    });

    it("lets a routine non-done status change through on the same abandon-and-clear path", () => {
      const originalPolicy = twoStagePolicy();
      const replacementPolicy = twoStagePolicy();

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: originalPolicy,
          executionState: {
            status: "pending",
            currentStageId: originalPolicy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: replacementPolicy,
        requestedStatus: "blocked",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      });

      expect(result.patch).toEqual({ executionState: null });
    });

    it("still allows a bare status: done to route to the stored reviewer when the policy is unchanged", () => {
      const policy = twoStagePolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "changes_requested",
            currentStageId: policy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: "changes_requested",
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: qaAgentId,
      });
    });

    it("still allows a policy edit with no requested status to clear the orphaned stage and return to the executor", () => {
      const originalPolicy = twoStagePolicy();
      const replacementPolicy = twoStagePolicy();

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: originalPolicy,
          executionState: {
            status: "pending",
            currentStageId: originalPolicy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: replacementPolicy,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      });

      expect(result.patch).toMatchObject({
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        executionState: null,
      });
    });
  });

  describe("monitor policy", () => {
    it("schedules a one-shot monitor on an active agent-owned issue", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "board",
        },
      })!;

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: null,
          executionState: null,
          monitorAttemptCount: 0,
          monitorNextCheckAt: null,
          monitorLastTriggeredAt: null,
          monitorNotes: null,
          monitorScheduledBy: null,
        },
        policy,
        previousPolicy: null,
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        monitorExplicitlyUpdated: true,
      });

      expect(result.patch.monitorNextCheckAt).toEqual(new Date("2026-04-11T12:30:00.000Z"));
      expect(result.patch.monitorScheduledBy).toBe("board");
      expect(result.patch.executionState).toMatchObject({
        status: "idle",
        monitor: {
          status: "scheduled",
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "board",
        },
      });
    });

    it("auto-clears a scheduled monitor when the issue moves to done", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "assignee",
        },
      })!;

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "idle",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: null,
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
            monitor: {
              status: "scheduled",
              nextCheckAt: "2026-04-11T12:30:00.000Z",
              lastTriggeredAt: null,
              attemptCount: 0,
              notes: "Check deployment",
              scheduledBy: "assignee",
              clearedAt: null,
              clearReason: null,
            },
          },
          monitorAttemptCount: 0,
          monitorNextCheckAt: new Date("2026-04-11T12:30:00.000Z"),
          monitorLastTriggeredAt: null,
          monitorNotes: "Check deployment",
          monitorScheduledBy: "assignee",
        },
        policy,
        previousPolicy: policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch.executionPolicy).toBeNull();
      expect(result.patch.monitorNextCheckAt).toBeNull();
      expect(result.patch.executionState).toMatchObject({
        monitor: {
          status: "cleared",
          clearReason: "done",
        },
      });
    });

    it("rejects explicitly scheduling a monitor on an invalid issue state", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
        },
      })!;

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "blocked",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: null,
            executionState: null,
          },
          policy,
          previousPolicy: null,
          requestedAssigneePatch: {},
          actor: { agentId: coderAgentId },
          monitorExplicitlyUpdated: true,
        }),
      ).toThrow("Monitor can only be scheduled");
    });

    it("rejects explicitly re-arming a monitor after max attempts are exhausted", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2099-04-11T12:30:00.000Z",
          maxAttempts: 1,
          scheduledBy: "assignee",
        },
      })!;

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: null,
            executionState: null,
            monitorAttemptCount: 1,
            monitorNextCheckAt: null,
            monitorLastTriggeredAt: null,
            monitorNotes: null,
            monitorScheduledBy: "assignee",
          },
          policy,
          previousPolicy: null,
          requestedAssigneePatch: {},
          actor: { agentId: coderAgentId },
          monitorExplicitlyUpdated: true,
        }),
      ).toThrow("Monitor bounds are already exhausted");
    });
  });
});

describe("review round circuit breaker", () => {
  const policy = reviewOnlyPolicy();
  const reviewStageId = policy.stages[0].id;

  function reviewPendingIssue(overrides: Record<string, unknown> = {}, stateOverrides: Record<string, unknown> = {}) {
    return {
      status: "in_review",
      assigneeAgentId: qaAgentId,
      assigneeUserId: null,
      responsibleUserId: boardUserId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: reviewStageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        ...stateOverrides,
      },
      ...overrides,
    };
  }

  it("counts agent-initiated changes-requested rounds on the hand-back", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue(),
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Round one feedback",
    });

    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      changesRequestedCount: 1,
    });
  });

  it("carries the round count through the executor's resubmission", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        responsibleUserId: boardUserId,
        executionPolicy: policy,
        executionState: {
          status: "changes_requested",
          currentStageId: reviewStageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: "changes_requested",
          changesRequestedCount: 2,
        },
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      commentBody: "Addressed round two",
    });

    expect(result.patch.status).toBe("in_review");
    expect(result.patch.executionState).toMatchObject({
      status: "pending",
      changesRequestedCount: 2,
    });
  });

  it("blocks the issue on the responsible human at the round cap", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue({}, { changesRequestedCount: 2 }),
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Round three feedback — still not converging",
    });

    // The decision is still recorded; the issue blocks on the responsible
    // human with no pending stage (so nothing can offer an approve action)
    // instead of bouncing to the executor.
    expect(result.decision).toMatchObject({ outcome: "changes_requested" });
    expect(result.workflowBlocked).toBe(true);
    expect(result.patch.status).toBe("blocked");
    expect(result.patch.assigneeAgentId).toBeNull();
    expect(result.patch.assigneeUserId).toBe(boardUserId);
    expect(result.patch.unblockDescriptor).toEqual({
      owner: { userId: boardUserId },
      action: REVIEW_LOOP_UNBLOCK_ACTION,
    });
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      currentStageId: reviewStageId,
      returnAssignee: { type: "agent", agentId: coderAgentId },
      lastDecisionOutcome: "changes_requested",
      changesRequestedCount: 0,
    });
  });

  it("keeps the escalated hold sticky across unrelated transitions", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue(
        { assigneeAgentId: null, assigneeUserId: boardUserId },
        {
          currentParticipant: { type: "user", userId: boardUserId },
          changesRequestedCount: 3,
        },
      ),
      policy,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });

    expect(result.patch.executionState).toBeUndefined();
    expect(result.patch.assigneeAgentId).toBeUndefined();
  });

  it("rejects a non-escalated actor advancing the stage during the hold", () => {
    expect(() =>
      applyIssueExecutionPolicyTransition({
        issue: reviewPendingIssue(
          { assigneeAgentId: null, assigneeUserId: boardUserId },
          {
            currentParticipant: { type: "user", userId: boardUserId },
            changesRequestedCount: 3,
          },
        ),
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Agent trying to close it anyway",
      }),
    ).toThrow("Only the escalated reviewer can advance the current execution stage");
  });

  it("rejects a non-escalated actor reassigning the issue during the hold", () => {
    expect(() =>
      applyIssueExecutionPolicyTransition({
        issue: reviewPendingIssue(
          { assigneeAgentId: null, assigneeUserId: boardUserId },
          {
            currentParticipant: { type: "user", userId: boardUserId },
            changesRequestedCount: 3,
          },
        ),
        policy,
        requestedAssigneePatch: { assigneeAgentId: coderAgentId },
        actor: { agentId: coderAgentId },
      }),
    ).toThrow("Only the escalated reviewer can advance the current execution stage");
  });

  it("re-asserts the hold when the assignee has drifted away from the escalated human", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue(
        // Assignee drifted back to the agent reviewer while the state still
        // records the escalated human as participant.
        { assigneeAgentId: qaAgentId, assigneeUserId: null },
        {
          currentParticipant: { type: "user", userId: boardUserId },
          changesRequestedCount: 3,
        },
      ),
      policy,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });

    expect(result.patch.status).toBe("in_review");
    expect(result.patch.assigneeAgentId).toBeNull();
    expect(result.patch.assigneeUserId).toBe(boardUserId);
    expect(result.patch.executionState).toMatchObject({
      status: "pending",
      currentParticipant: { type: "user", userId: boardUserId },
      changesRequestedCount: 3,
    });
  });

  it("resets the counter when the escalated human requests changes", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue(
        { assigneeAgentId: null, assigneeUserId: boardUserId },
        {
          currentParticipant: { type: "user", userId: boardUserId },
          changesRequestedCount: 3,
        },
      ),
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
      commentBody: "Human direction: do X instead",
    });

    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      changesRequestedCount: 0,
    });
  });

  it("lets the escalated human approve the stage", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue(
        { assigneeAgentId: null, assigneeUserId: boardUserId },
        {
          currentParticipant: { type: "user", userId: boardUserId },
          changesRequestedCount: 3,
        },
      ),
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
      commentBody: "Good enough — shipping",
    });

    expect(result.decision).toMatchObject({ outcome: "approved" });
    expect(result.patch.executionState).toMatchObject({
      status: "completed",
      changesRequestedCount: 0,
    });
  });

  it("keeps handing back to the executor when no responsible human exists", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue({ responsibleUserId: null }, { changesRequestedCount: 9 }),
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Round ten feedback",
    });

    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      changesRequestedCount: 10,
    });
  });

  it("honors a policy maxReviewRounds override", () => {
    const strictPolicy = normalizeIssueExecutionPolicy({
      stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
      maxReviewRounds: 1,
    })!;
    const stageId = strictPolicy.stages[0].id;

    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        responsibleUserId: boardUserId,
        executionPolicy: strictPolicy,
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      },
      policy: strictPolicy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "First and only agent round",
    });

    expect(result.patch.status).toBe("blocked");
    expect(result.patch.assigneeUserId).toBe(boardUserId);
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      changesRequestedCount: 0,
      lastDecisionOutcome: "changes_requested",
    });
  });
});

describe("review loop escalation to the return assignee's manager", () => {
  const policy = reviewOnlyPolicy();
  const reviewStageId = policy.stages[0].id;
  const manager = { type: "agent" as const, agentId: ctoAgentId, userId: null };

  function exhaustedRoundIssue(stateOverrides: Record<string, unknown> = {}) {
    return {
      status: "in_review",
      assigneeAgentId: qaAgentId,
      assigneeUserId: null,
      responsibleUserId: boardUserId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: reviewStageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: "changes_requested",
        changesRequestedCount: 2,
        ...stateOverrides,
      },
    };
  }

  function requestChangesAtCap(reviewEscalationManager: typeof manager | null | undefined) {
    return applyIssueExecutionPolicyTransition({
      issue: exhaustedRoundIssue(),
      policy,
      decision: "request_changes",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "P1: migration still lacks a downgrade guard",
      reviewEscalationManager,
    });
  }

  it("hands the issue to the manager with the decision recorded and the counter reset", () => {
    const result = requestChangesAtCap(manager);

    expect(result.decision).toEqual({
      stageId: reviewStageId,
      stageType: "review",
      outcome: "changes_requested",
      body: "P1: migration still lacks a downgrade guard",
    });
    expect(result.workflowControlledAssignment).toBe(true);
    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(ctoAgentId);
    expect(result.patch.assigneeUserId).toBeNull();
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      currentStageId: reviewStageId,
      returnAssignee: { type: "agent", agentId: coderAgentId },
      lastDecisionOutcome: "changes_requested",
      changesRequestedCount: 0,
    });
  });

  it("does not put the manager escalation under the human escalated hold", () => {
    const escalated = requestChangesAtCap(manager);
    // The manager hands the issue back to the implementer: no stage is
    // active, so nothing re-asserts a hold or re-pends the review.
    const handBack = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: ctoAgentId,
        assigneeUserId: null,
        responsibleUserId: boardUserId,
        executionPolicy: policy,
        executionState: escalated.patch.executionState as Record<string, unknown>,
      },
      policy,
      requestedAssigneePatch: { assigneeAgentId: coderAgentId },
      actor: { agentId: ctoAgentId },
    });
    expect(handBack.patch).toEqual({});
  });

  it("gives a handed-back loop its full rounds again", () => {
    const escalated = requestChangesAtCap(manager);
    const resubmitted = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        responsibleUserId: boardUserId,
        executionPolicy: policy,
        executionState: escalated.patch.executionState as Record<string, unknown>,
      },
      policy,
      requestedStatus: "in_review",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });
    expect(resubmitted.patch.status).toBe("in_review");
    expect(resubmitted.patch.assigneeAgentId).toBe(qaAgentId);
    expect(resubmitted.patch.executionState).toMatchObject({ status: "pending", changesRequestedCount: 0 });

    const nextRound = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        responsibleUserId: boardUserId,
        executionPolicy: policy,
        executionState: resubmitted.patch.executionState as Record<string, unknown>,
      },
      policy,
      decision: "request_changes",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "One more fix",
      reviewEscalationManager: manager,
    });
    expect(nextRound.patch.assigneeAgentId).toBe(coderAgentId);
    expect(nextRound.patch.executionState).toMatchObject({ status: "changes_requested", changesRequestedCount: 1 });
  });

  it.each([
    ["no manager was resolved (missing, paused or terminated)", null],
    ["the caller did not resolve a manager", undefined],
    ["the manager is the reviewer", { type: "agent" as const, agentId: qaAgentId, userId: null }],
    ["the manager is the return assignee", { type: "agent" as const, agentId: coderAgentId, userId: null }],
  ])("blocks on the responsible human when %s", (_label, reviewEscalationManager) => {
    const result = requestChangesAtCap(reviewEscalationManager as typeof manager | null | undefined);

    expect(result.decision).toMatchObject({ outcome: "changes_requested" });
    expect(result.workflowControlledAssignment).toBe(true);
    expect(result.workflowBlocked).toBe(true);
    expect(result.patch.status).toBe("blocked");
    expect(result.patch.assigneeAgentId).toBeNull();
    expect(result.patch.assigneeUserId).toBe(boardUserId);
    expect(result.patch.unblockDescriptor).toEqual({
      owner: { userId: boardUserId },
      action: REVIEW_LOOP_UNBLOCK_ACTION,
    });
    // Not pending: no human review stage exists to approve.
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      currentStageId: reviewStageId,
      returnAssignee: { type: "agent", agentId: coderAgentId },
      changesRequestedCount: 0,
    });
  });

  it("does not block when the manager escalation applies", () => {
    const result = requestChangesAtCap(manager);
    expect(result.workflowBlocked).toBeUndefined();
    expect(result.patch.unblockDescriptor).toBeUndefined();
  });

  it("lets the blocking human hand the loop back with full rounds", () => {
    const blocked = requestChangesAtCap(null);
    const blockedIssue = {
      status: "blocked",
      assigneeAgentId: null,
      assigneeUserId: boardUserId,
      responsibleUserId: boardUserId,
      executionPolicy: policy,
      executionState: blocked.patch.executionState as Record<string, unknown>,
    };
    // Reassigning to the implementer: no stage is active, so nothing
    // re-pends or re-asserts a hold.
    const handBack = applyIssueExecutionPolicyTransition({
      issue: blockedIssue,
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: { assigneeAgentId: coderAgentId, assigneeUserId: null },
      actor: { userId: boardUserId },
    });
    expect(handBack.patch).toEqual({});

    const resubmitted = applyIssueExecutionPolicyTransition({
      issue: { ...blockedIssue, status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null },
      policy,
      requestedStatus: "in_review",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });
    expect(resubmitted.patch.status).toBe("in_review");
    expect(resubmitted.patch.assigneeAgentId).toBe(qaAgentId);
    expect(resubmitted.patch.executionState).toMatchObject({
      status: "pending",
      currentParticipant: { type: "agent", agentId: qaAgentId },
      changesRequestedCount: 0,
    });
  });

  it("leaves rounds below the cap with the implementer", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: exhaustedRoundIssue({ changesRequestedCount: 0 }),
      policy,
      decision: "request_changes",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Round one",
      reviewEscalationManager: manager,
    });
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.executionState).toMatchObject({ status: "changes_requested", changesRequestedCount: 1 });
  });

  it("still resets the counter on a human decision", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        ...exhaustedRoundIssue({
          currentParticipant: { type: "user", userId: boardUserId },
          changesRequestedCount: 3,
        }),
        assigneeAgentId: null,
        assigneeUserId: boardUserId,
      },
      policy,
      decision: "request_changes",
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
      commentBody: "Human direction: split the migration",
      reviewEscalationManager: manager,
    });
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.executionState).toMatchObject({ status: "changes_requested", changesRequestedCount: 0 });
  });
});

describe("mandatory structured review decisions", () => {
  const policy = reviewOnlyPolicy();
  const stageId = policy.stages[0].id;

  function pendingReviewIssue(stateOverrides: Partial<IssueExecutionState> = {}) {
    return {
      status: "in_review",
      assigneeAgentId: qaAgentId,
      assigneeUserId: null,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: stageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        ...stateOverrides,
      } as IssueExecutionState,
    };
  }

  it("supports explicit decision: approve without requiring a status field", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: pendingReviewIssue({ completionRequested: true }),
      policy,
      decision: "approve",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Approved.\n\nReviewed-SHA: 0123456789abcdef0123456789abcdef01234567",
    });

    expect(result.patch.status).toBe("done");
    expect(result.patch.executionState).toMatchObject({
      status: "completed",
      completedStageIds: [stageId],
      lastDecisionOutcome: "approved",
    });
    expect(result.decision).toMatchObject({
      stageId,
      stageType: "review",
      outcome: "approved",
    });
  });

  it("supports explicit decision: request_changes without requiring a status field", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: pendingReviewIssue({ completionRequested: false }),
      policy,
      decision: "request_changes",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Please add unit tests for the boundary case.",
    });

    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      currentStageId: stageId,
      lastDecisionOutcome: "changes_requested",
    });
    expect(result.decision).toMatchObject({
      stageId,
      stageType: "review",
      outcome: "changes_requested",
    });
  });

  it("rejects an agent reviewer patching status to todo, blocked, or cancelled out of a pending stage without a structured decision", () => {
    for (const status of ["todo", "blocked", "cancelled"] as const) {
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: pendingReviewIssue(),
          policy,
          requestedStatus: status,
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "Trying to move status directly",
        }),
      ).toThrow(expect.objectContaining({
        status: 422,
        details: expect.objectContaining({ code: "structured_review_decision_required" }),
      }));
    }
  });

  it("rejects conflicting decision and status combinations", () => {
    expect(() =>
      applyIssueExecutionPolicyTransition({
        issue: pendingReviewIssue(),
        policy,
        decision: "approve",
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Conflicting",
      }),
    ).toThrow(expect.objectContaining({ status: 422 }));

    expect(() =>
      applyIssueExecutionPolicyTransition({
        issue: pendingReviewIssue(),
        policy,
        decision: "request_changes",
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Conflicting",
      }),
    ).toThrow(expect.objectContaining({ status: 422 }));
  });

  it("never auto-skips a review stage after a prior changes_requested outcome", () => {
    const selfReviewPolicy = makePolicy([
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
    ]);
    const selfStageId = selfReviewPolicy.stages[0].id;
    expect(() =>
      applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: selfReviewPolicy,
          executionState: {
            status: "changes_requested",
            currentStageId: selfStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: qaAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: "changes_requested",
          },
        },
        policy: selfReviewPolicy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      }),
    ).toThrow("No eligible review participant");
  });

  it("evaluates stage satisfaction across changes_requested -> approved review cycles", () => {
    const t1 = new Date("2026-11-26T01:00:00.000Z");
    const t2 = new Date("2026-11-26T02:00:00.000Z");
    const t3 = new Date("2026-11-26T03:00:00.000Z");

    expect(
      evaluateExecutionPolicyStageSatisfaction({ policy, decisions: [] }),
    ).toMatchObject({
      satisfied: false,
      unsatisfiedStages: [{ stageId, approvalsNeeded: 1, approvalsRecorded: 0, lastOutcome: null }],
    });

    // An earlier approval followed by changes_requested is NOT satisfied.
    expect(
      evaluateExecutionPolicyStageSatisfaction({
        policy,
        decisions: [
          { id: "d1", stageId, outcome: "approved", createdAt: t1 },
          { id: "d2", stageId, outcome: "changes_requested", createdAt: t2 },
        ],
      }),
    ).toMatchObject({
      satisfied: false,
      unsatisfiedStages: [{ stageId, approvalsRecorded: 0, lastOutcome: "changes_requested" }],
    });

    // A fresh approval after changes_requested satisfies the stage.
    expect(
      evaluateExecutionPolicyStageSatisfaction({
        policy,
        decisions: [
          { id: "d2", stageId, outcome: "changes_requested", createdAt: t2 },
          { id: "d1", stageId, outcome: "approved", createdAt: t1 },
          { id: "d3", stageId, outcome: "approved", createdAt: t3 },
        ],
      }),
    ).toEqual({ satisfied: true, unsatisfiedStages: [] });

    // An in-flight pending approval decision after a persisted changes_requested satisfies the stage.
    expect(
      evaluateExecutionPolicyStageSatisfaction({
        policy,
        decisions: [{ id: "d2", stageId, outcome: "changes_requested", createdAt: t2 }],
        pendingDecision: { stageId, outcome: "approved" },
      }),
    ).toEqual({ satisfied: true, unsatisfiedStages: [] });
  });

  it("detects removed or weakened required stages while allowing monitor-only updates", () => {
    const withMonitor = normalizeIssueExecutionPolicy({
      ...policy,
      monitor: { nextCheckAt: "2099-01-01T00:00:00.000Z", notes: "Wait for CI" },
    })!;
    expect(hasRemovedRequiredExecutionStages(policy, withMonitor)).toEqual([]);
    expect(hasRemovedRequiredExecutionStages(policy, null)).toHaveLength(1);
    expect(hasRemovedRequiredExecutionStages(policy, reviewOnlyPolicy())).toHaveLength(1);
  });

  it("binds stage satisfaction strictly to the current review cycle and ignores previous-cycle approvals", () => {
    const cycle1DecisionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const cycle1SecondDecisionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
    const cycle2DecisionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
    const cycle2SecondDecisionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
    const t1 = new Date("2026-11-26T01:00:00.000Z");
    const t2 = new Date("2026-11-26T02:00:00.000Z");
    const t3 = new Date("2026-11-26T03:00:00.000Z");
    const t4 = new Date("2026-11-26T04:00:00.000Z");

    // Reopened issue (executionState === null) must reject historical approvals from Cycle 1.
    expect(
      evaluateExecutionPolicyStageSatisfaction({
        policy,
        decisions: [{ id: cycle1DecisionId, stageId, outcome: "approved", createdAt: t1 }],
        executionState: null,
      }),
    ).toMatchObject({
      satisfied: false,
      unsatisfiedStages: [{ stageId, approvalsNeeded: 1, approvalsRecorded: 0, lastOutcome: null }],
    });

    // Idle state (e.g., reopened issue with retained cleared monitor state) also rejects historical approvals.
    expect(
      evaluateExecutionPolicyStageSatisfaction({
        policy,
        decisions: [{ id: cycle1DecisionId, stageId, outcome: "approved", createdAt: t1 }],
        executionState: {
          status: "idle",
          currentStageId: null,
          currentStageIndex: null,
          currentStageType: null,
          currentParticipant: null,
          returnAssignee: null,
          reviewRequest: null,
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
          cycleDecisionIds: [],
        },
      }),
    ).toMatchObject({
      satisfied: false,
      unsatisfiedStages: [{ stageId, approvalsNeeded: 1, approvalsRecorded: 0, lastOutcome: null }],
    });

    // Starting a new review cycle initializes cycleDecisionIds: [] and rejects Cycle 1 approvals.
    const started = applyIssueExecutionPolicyTransition({
      issue: {
        status: "todo",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: null,
      },
      policy,
      requestedStatus: "in_review",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });
    const pendingState = started.patch.executionState as IssueExecutionState;
    expect(pendingState.cycleDecisionIds).toEqual([]);
    expect(
      evaluateExecutionPolicyStageSatisfaction({
        policy,
        decisions: [{ id: cycle1DecisionId, stageId, outcome: "approved", createdAt: t1 }],
        executionState: pendingState,
      }),
    ).toMatchObject({
      satisfied: false,
      unsatisfiedStages: [{ stageId, approvalsRecorded: 0, lastOutcome: null }],
    });

    // Recording a new approval in Cycle 2 attaches its ID to cycleDecisionIds and satisfies the stage.
    const approved = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: pendingState,
      },
      policy,
      decision: "approve",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Approved in cycle 2.\n\nReviewed-SHA: 0123456789abcdef0123456789abcdef01234567",
    });
    const completedState = withRecordedExecutionDecision(
      approved.patch.executionState as IssueExecutionState,
      cycle2DecisionId,
    );
    expect(completedState.cycleDecisionIds).toEqual([cycle2DecisionId]);
    expect(
      evaluateExecutionPolicyStageSatisfaction({
        policy,
        decisions: [
          { id: cycle1DecisionId, stageId, outcome: "approved", createdAt: t1 },
          { id: cycle2DecisionId, stageId, outcome: "approved", createdAt: t3 },
        ],
        executionState: completedState,
      }),
    ).toEqual({ satisfied: true, unsatisfiedStages: [] });

    // Multi-approval (approvalsNeeded: 2) after reopen requires 2 fresh approvals in Cycle 2
    // and never mixes Cycle 1 approvals with Cycle 2 approvals.
    const twoApprovalPolicy = {
      ...policy,
      stages: [{ ...policy.stages[0], approvalsNeeded: 2 as unknown as 1 }],
    };
    const historicalTwo = [
      { id: cycle1DecisionId, stageId, outcome: "approved", createdAt: t1 },
      { id: cycle1SecondDecisionId, stageId, outcome: "approved", createdAt: t2 },
    ];

    // 2 old + 1 new pending = 1 < 2 -> unsatisfied.
    expect(
      evaluateExecutionPolicyStageSatisfaction({
        policy: twoApprovalPolicy,
        decisions: historicalTwo,
        executionState: pendingState,
        pendingDecision: { stageId, outcome: "approved" },
      }),
    ).toMatchObject({
      satisfied: false,
      unsatisfiedStages: [{ stageId, approvalsNeeded: 2, approvalsRecorded: 1, lastOutcome: "approved" }],
    });

    // 2 old + 1 persisted in Cycle 2 = 1 < 2 -> unsatisfied.
    const oneCycle2State: IssueExecutionState = {
      ...pendingState,
      cycleDecisionIds: [cycle2DecisionId],
    };
    expect(
      evaluateExecutionPolicyStageSatisfaction({
        policy: twoApprovalPolicy,
        decisions: [
          ...historicalTwo,
          { id: cycle2DecisionId, stageId, outcome: "approved", createdAt: t3 },
        ],
        executionState: oneCycle2State,
      }),
    ).toMatchObject({
      satisfied: false,
      unsatisfiedStages: [{ stageId, approvalsNeeded: 2, approvalsRecorded: 1, lastOutcome: "approved" }],
    });

    // 1 persisted in Cycle 2 + 1 pending in Cycle 2 = 2 -> satisfied.
    expect(
      evaluateExecutionPolicyStageSatisfaction({
        policy: twoApprovalPolicy,
        decisions: [
          ...historicalTwo,
          { id: cycle2DecisionId, stageId, outcome: "approved", createdAt: t3 },
        ],
        executionState: oneCycle2State,
        pendingDecision: { stageId, outcome: "approved" },
      }),
    ).toEqual({ satisfied: true, unsatisfiedStages: [] });

    // 2 persisted in Cycle 2 = 2 -> satisfied.
    expect(
      evaluateExecutionPolicyStageSatisfaction({
        policy: twoApprovalPolicy,
        decisions: [
          ...historicalTwo,
          { id: cycle2DecisionId, stageId, outcome: "approved", createdAt: t3 },
          { id: cycle2SecondDecisionId, stageId, outcome: "approved", createdAt: t4 },
        ],
        executionState: {
          ...completedState,
          cycleDecisionIds: [cycle2DecisionId, cycle2SecondDecisionId],
        },
      }),
    ).toEqual({ satisfied: true, unsatisfiedStages: [] });
  });

  describe("resubmission after a completed SHA review", () => {
    const qa = { type: "agent", agentId: qaAgentId };
    const cto = { type: "agent", agentId: ctoAgentId };
    const review = { type: "review", requireReviewedSha: true, participants: [qa] };
    const board = { type: "approval", participants: [{ type: "user", userId: boardUserId }] };

    function workflow(stages: unknown[]) {
      const policy = normalizeIssueExecutionPolicy({ stages, maxReviewRounds: 2 })!;
      const decisions: Array<{ id: string; stageId: string; outcome: string }> = [];
      let state: IssueExecutionState | null = null;

      function submit(requestedStatus: "in_review" | "done", agentId = coderAgentId, participantLoads?: Map<string, number>) {
        const { patch } = applyIssueExecutionPolicyTransition({
          issue: { status: "in_progress", assigneeAgentId: agentId, executionPolicy: policy, executionState: state },
          policy, requestedStatus, requestedAssigneePatch: {}, actor: { agentId }, participantLoads,
        });
        state = patch.executionState as IssueExecutionState;
        return state;
      }

      function decide(decision: "approve" | "request_changes", sha = "a") {
        const { agentId, userId } = state!.currentParticipant!;
        const result = applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review", assigneeAgentId: agentId, assigneeUserId: userId,
            responsibleUserId: boardUserId, executionPolicy: policy, executionState: state,
          },
          policy, decision, requestedAssigneePatch: {}, actor: { agentId, userId },
          commentBody: decision === "approve" ? `Reviewed-SHA: ${sha.repeat(40)}` : "Please revise.",
        });
        const id = crypto.randomUUID();
        const next = result.patch.executionState as IssueExecutionState;
        const hydrated = next.cycleDecisionIds === undefined
          ? hydrateLegacyCycleDecisionIds({ policy, executionState: state, decisions })
          : undefined;
        state = withRecordedExecutionDecision(next, id, hydrated);
        decisions.push({ id, stageId: result.decision!.stageId, outcome: result.decision!.outcome });
        const { status, assigneeAgentId, assigneeUserId } = result.patch;
        return { status, assigneeAgentId, assigneeUserId, executionState: state };
      }

      submit("done");
      return { policy, decisions, submit, decide };
    }

    it.each(["in_review", "done"] as const)("requires a new SHA before returning to the Board on %s", (status) => {
      const { policy, decisions, submit, decide } = workflow([review, board]);
      const [first, last] = policy.stages;
      expect(decide("approve").assigneeUserId).toBe(boardUserId);
      decide("request_changes");
      const retry = submit(status, ctoAgentId);
      expect(retry).toMatchObject({
        currentStageId: first.id, currentParticipant: qa, returnAssignee: cto,
        completedStageIds: [], cycleDecisionIds: [], changesRequestedCount: 0,
      });
      expect(evaluateExecutionPolicyStageSatisfaction({
        policy, decisions, executionState: retry, pendingDecision: { stageId: last.id, outcome: "approved" },
      })).toMatchObject({ satisfied: false, unsatisfiedStages: [{ stageId: first.id, approvalsRecorded: 0 }] });
      expect(decide("approve", "b")).toMatchObject({
        assigneeUserId: boardUserId, executionState: { currentStageId: last.id, completedStageIds: [first.id] },
      });
      const final = decide("approve");
      expect(final.status).toBe(status === "done" ? "done" : "in_progress");
      expect(final.executionState.status).toBe("completed");
      expect(evaluateExecutionPolicyStageSatisfaction({
        policy, decisions, executionState: final.executionState,
      }).satisfied).toBe(true);
    });

    it("resumes a first-stage retry with the same reviewer and its own round count", () => {
      const { submit, decide } = workflow([{ ...review, participants: [qa, cto] }, board]);
      decide("request_changes");
      expect(submit("in_review", coderAgentId, new Map([[`agent:${qaAgentId}`, 5]]))).toMatchObject({
        currentStageIndex: 0, currentParticipant: qa, changesRequestedCount: 1,
      });
      expect(decide("approve", "b").executionState).toMatchObject({ currentStageIndex: 1, changesRequestedCount: 0 });
    });

    it("keeps the agent round limit across re-review without preferring the later reviewer", () => {
      const { submit, decide } = workflow([
        { ...review, participants: [qa, cto] }, { ...review, participants: [cto] }, board,
      ]);
      decide("approve");
      decide("request_changes");
      expect(submit("done")).toMatchObject({
        currentStageIndex: 0, currentParticipant: qa, completedStageIds: [], changesRequestedCount: 1,
      });
      expect(decide("approve", "b").executionState).toMatchObject({ currentStageIndex: 1, changesRequestedCount: 1 });
      expect(decide("request_changes")).toMatchObject({ status: "blocked", assigneeUserId: boardUserId });
    });

    it("checks the invalidated later stages against the reassigned executor", () => {
      const { submit, decide } = workflow([review, { ...review, participants: [cto] }, board]);
      decide("approve");
      decide("approve");
      decide("request_changes");
      expect(() => submit("done", ctoAgentId)).toThrow("Cannot start this review");
    });

    it("invalidates both completed SHA reviews after Board feedback", () => {
      const { submit, decide } = workflow([review, { ...review, participants: [cto] }, board]);
      decide("approve");
      decide("approve");
      decide("request_changes");
      expect(submit("done")).toMatchObject({ currentStageIndex: 0, completedStageIds: [], cycleDecisionIds: [] });
      expect(decide("approve", "b").assigneeAgentId).toBe(ctoAgentId);
    });

    it("retains decisions only for the completed prefix before the first SHA review", () => {
      const { policy, decisions, submit, decide } = workflow([
        { type: "review", participants: [cto] }, review, board,
      ]);
      decide("approve");
      decide("approve");
      decide("request_changes");
      const retry = submit("done");
      expect(retry).toMatchObject({ currentStageIndex: 1, completedStageIds: [policy.stages[0].id] });
      expect(evaluateExecutionPolicyStageSatisfaction({ policy, decisions, executionState: retry }).unsatisfiedStages
        .map((stage) => stage.stageId)).toEqual(policy.stages.slice(1).map((stage) => stage.id));
      decide("approve", "b");
      const { executionState } = decide("approve");
      expect(evaluateExecutionPolicyStageSatisfaction({ policy, decisions, executionState }).satisfied).toBe(true);
    });
  });

  it("preserves completed earlier stage approvals when a legacy two-stage workflow requests changes at stage 2 and later approves", () => {
    const twoStage = makePolicy([
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      { type: "approval", participants: [{ type: "agent", agentId: ctoAgentId }] },
    ]);
    const reviewStageId = twoStage.stages[0].id;
    const approvalStageId = twoStage.stages[1].id;
    const priorCycleApprovalId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01";
    const reviewApprovedId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01";
    const approvalChangesId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02";
    const approvalApprovedId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb03";
    const t0 = new Date("2026-11-25T01:00:00.000Z");
    const t1 = new Date("2026-11-26T01:00:00.000Z");
    const t2 = new Date("2026-11-26T02:00:00.000Z");
    const t3 = new Date("2026-11-26T03:00:00.000Z");

    const legacyPendingApprovalState: IssueExecutionState = {
      status: "pending",
      currentStageId: approvalStageId,
      currentStageIndex: 1,
      currentStageType: "approval",
      currentParticipant: { type: "agent", agentId: ctoAgentId, userId: null },
      returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
      reviewRequest: null,
      completedStageIds: [reviewStageId],
      lastDecisionId: reviewApprovedId,
      lastDecisionOutcome: "approved",
      completionRequested: true,
    };

    const recordedBeforeChanges = [
      { id: priorCycleApprovalId, stageId: approvalStageId, outcome: "approved", createdAt: t0 },
      { id: reviewApprovedId, stageId: reviewStageId, outcome: "approved", createdAt: t1 },
    ];

    // 1. Direct approval from legacy state satisfies both stages without replaying review.
    expect(
      evaluateExecutionPolicyStageSatisfaction({
        policy: twoStage,
        decisions: recordedBeforeChanges,
        executionState: legacyPendingApprovalState,
        pendingDecision: { stageId: approvalStageId, outcome: "approved" },
      }),
    ).toEqual({ satisfied: true, unsatisfiedStages: [] });

    // 2. Stage 2 requests changes.
    const changesTransition = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: ctoAgentId,
        assigneeUserId: null,
        executionPolicy: twoStage,
        executionState: legacyPendingApprovalState,
      },
      policy: twoStage,
      decision: "request_changes",
      requestedAssigneePatch: {},
      actor: { agentId: ctoAgentId },
      commentBody: "Please fix issue before final approval.",
    });

    // 2a. Pure-helper path (without DB hydration) must NOT initialize cycleDecisionIds to only [approvalChangesId].
    const afterChangesPure = withRecordedExecutionDecision(
      changesTransition.patch.executionState as IssueExecutionState,
      approvalChangesId,
    );
    expect(afterChangesPure.completedStageIds).toEqual([reviewStageId]);
    expect(afterChangesPure.cycleDecisionIds).toBeUndefined();

    const resubmittedPure = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: twoStage,
        executionState: afterChangesPure,
      },
      policy: twoStage,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });
    const pendingRetryPure = resubmittedPure.patch.executionState as IssueExecutionState;
    expect(pendingRetryPure.currentStageId).toBe(approvalStageId);
    expect(
      evaluateExecutionPolicyStageSatisfaction({
        policy: twoStage,
        decisions: [
          ...recordedBeforeChanges,
          { id: approvalChangesId, stageId: approvalStageId, outcome: "changes_requested", createdAt: t2 },
        ],
        executionState: pendingRetryPure,
        pendingDecision: { stageId: approvalStageId, outcome: "approved" },
      }),
    ).toEqual({ satisfied: true, unsatisfiedStages: [] });

    // 2b. Hydrated upgrade path preserves reviewApprovedId and excludes prior-cycle approvalStageId history.
    const hydratedIds = hydrateLegacyCycleDecisionIds({
      executionState: legacyPendingApprovalState,
      decisions: recordedBeforeChanges,
      policy: twoStage,
    });
    expect(hydratedIds).toEqual([reviewApprovedId]);

    const afterChangesHydrated = withRecordedExecutionDecision(
      changesTransition.patch.executionState as IssueExecutionState,
      approvalChangesId,
      hydratedIds,
    );
    expect(afterChangesHydrated.cycleDecisionIds).toEqual([reviewApprovedId, approvalChangesId]);

    const resubmittedHydrated = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: twoStage,
        executionState: afterChangesHydrated,
      },
      policy: twoStage,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });
    const pendingRetryHydrated = resubmittedHydrated.patch.executionState as IssueExecutionState;
    expect(pendingRetryHydrated.currentStageId).toBe(approvalStageId);
    expect(pendingRetryHydrated.cycleDecisionIds).toEqual([reviewApprovedId, approvalChangesId]);

    // Retrying stage-2 approval satisfies both stages without replaying review.
    expect(
      evaluateExecutionPolicyStageSatisfaction({
        policy: twoStage,
        decisions: [
          ...recordedBeforeChanges,
          { id: approvalChangesId, stageId: approvalStageId, outcome: "changes_requested", createdAt: t2 },
        ],
        executionState: pendingRetryHydrated,
        pendingDecision: { stageId: approvalStageId, outcome: "approved" },
      }),
    ).toEqual({ satisfied: true, unsatisfiedStages: [] });

    // And for approvalsNeeded: 2 on stage 2, priorCycleApprovalId from before reopen is NOT mixed in.
    const twoApprovalFinalStagePolicy: IssueExecutionPolicy = {
      ...twoStage,
      stages: [
        twoStage.stages[0],
        { ...twoStage.stages[1], approvalsNeeded: 2 as unknown as 1 },
      ],
    };
    expect(
      evaluateExecutionPolicyStageSatisfaction({
        policy: twoApprovalFinalStagePolicy,
        decisions: [
          ...recordedBeforeChanges,
          { id: approvalChangesId, stageId: approvalStageId, outcome: "changes_requested", createdAt: t2 },
          { id: approvalApprovedId, stageId: approvalStageId, outcome: "approved", createdAt: t3 },
        ],
        executionState: {
          ...pendingRetryHydrated,
          cycleDecisionIds: [reviewApprovedId, approvalChangesId, approvalApprovedId],
        },
      }),
    ).toMatchObject({
      satisfied: false,
      unsatisfiedStages: [
        expect.objectContaining({
          stageId: approvalStageId,
          approvalsNeeded: 2,
          approvalsRecorded: 1,
        }),
      ],
    });
  });
});

describe("administrative close (skipExecutionPolicy)", () => {
  it("still routes a default done on a policy issue to review", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: { status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null, executionState: null },
      policy: reviewOnlyPolicy(), requestedStatus: "done", requestedAssigneePatch: {},
      actor: { userId: boardUserId }, allowBoardOverride: true, commentBody: "Shipped already",
    });
    expect(result.patch).toMatchObject({ status: "in_review", assigneeAgentId: qaAgentId });
  });

  it.each(["done", "cancelled"])("closes to %s directly and clears executionState, even mid-review", (status) => {
    const pending = applyIssueExecutionPolicyTransition({
      issue: { status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null, executionState: null },
      policy: twoStagePolicy(), requestedStatus: "in_review", requestedAssigneePatch: {}, actor: { agentId: coderAgentId },
    }).patch;
    const result = applyIssueExecutionPolicyTransition({
      issue: { status: "in_review", assigneeAgentId: qaAgentId, assigneeUserId: null, executionState: pending.executionState as Record<string, unknown> },
      policy: twoStagePolicy(), requestedStatus: status, requestedAssigneePatch: {},
      actor: { userId: boardUserId }, allowBoardOverride: true, commentBody: "Superseded", administrativeClose: true,
    });
    expect(result).toEqual({ patch: { executionState: null } });
  });

  it("rejects a non-terminal status or a review decision", () => {
    const base = {
      issue: { status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null, executionState: null },
      policy: reviewOnlyPolicy(), requestedAssigneePatch: {}, actor: { userId: boardUserId }, administrativeClose: true,
    };
    expect(() => applyIssueExecutionPolicyTransition({ ...base, requestedStatus: "in_review" }))
      .toThrow('skipExecutionPolicy requires status "done" or "cancelled"');
    expect(() => applyIssueExecutionPolicyTransition({ ...base, requestedStatus: "done", decision: "approve" }))
      .toThrow("cannot be combined with a review decision");
  });

  it("lets a board cancel bypass the policy without the flag", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: { status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null, executionState: null },
      policy: reviewOnlyPolicy(), requestedStatus: "cancelled", requestedAssigneePatch: {},
      actor: { userId: boardUserId }, allowBoardOverride: true,
    });
    expect(result.patch.status).toBeUndefined();
    expect(result.patch.assigneeAgentId).toBeUndefined();
  });
});

describe("executor is the only participant of a later stage", () => {
  const boardExecutor = { type: "user" as const, agentId: null, userId: boardUserId };
  const boardApprovalPolicy = () =>
    makePolicy([
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      { type: "approval", participants: [{ type: "user", userId: boardUserId }] },
    ]);

  function pendingReviewState(policy: IssueExecutionPolicy, returnAssignee: IssueExecutionState["returnAssignee"]) {
    return {
      status: "pending",
      currentStageId: policy.stages[0].id,
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: qaAgentId, userId: null },
      returnAssignee,
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    } satisfies IssueExecutionState;
  }

  function captureError(fn: () => unknown) {
    try {
      fn();
    } catch (error) {
      return error as { status?: number; message: string; details?: Record<string, unknown> };
    }
    throw new Error("expected the transition to throw");
  }

  it.each(["in_review", "done"] as const)(
    "rejects a board executor sending to %s up front when the only approver is that board user",
    (requestedStatus) => {
      const policy = boardApprovalPolicy();
      const error = captureError(() =>
        applyIssueExecutionPolicyTransition({
          issue: { status: "in_progress", assigneeAgentId: null, assigneeUserId: boardUserId, executionPolicy: policy, executionState: null },
          policy,
          requestedStatus,
          requestedAssigneePatch: {},
          actor: { userId: boardUserId },
          commentBody: "Ready",
        }),
      );
      expect(error.status).toBe(422);
      expect(error.message).toContain("Cannot start this review");
      expect(error.message).toContain(`executor (user ${boardUserId}) is the only participant of execution stage 2 (approval)`);
      expect(error.details).toMatchObject({
        code: "execution_stage_unreachable",
        stageId: policy.stages[1].id,
        stageIndex: 1,
        stageType: "approval",
        reason: "executor_is_only_participant",
      });
    },
  );

  it("rejects a non-board re-pend of a drifted review whose executor is the only approver", () => {
    const policy = boardApprovalPolicy();
    const error = captureError(() =>
      applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: pendingReviewState(policy, boardExecutor),
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      }),
    );
    expect(error.status).toBe(422);
    expect(error.message).toContain("Cannot re-open this review");
    expect(error.details).toMatchObject({ code: "execution_stage_unreachable", stageType: "approval" });
  });

  it("re-pends a review with no executor when the re-pending actor is the only later approver", () => {
    // Created directly in review (returnAssignee null): nobody is excluded
    // from a later stage, so the actor must not be treated as the executor.
    const policy = boardApprovalPolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: null,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: pendingReviewState(policy, null),
      },
      policy,
      requestedStatus: "in_review",
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
    });
    expect(result.patch).toMatchObject({ status: "in_review", assigneeAgentId: qaAgentId, assigneeUserId: null });
    expect(result.patch.executionState).toMatchObject({ status: "pending", returnAssignee: null });
  });

  it("rejects a board assignee override that would re-pend a review whose executor is the only approver", () => {
    const policy = makePolicy([
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }, { type: "agent", agentId: ctoAgentId }] },
      { type: "approval", participants: [{ type: "user", userId: boardUserId }] },
    ]);
    const error = captureError(() =>
      applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: pendingReviewState(policy, boardExecutor),
        },
        policy,
        requestedAssigneePatch: { assigneeAgentId: ctoAgentId, assigneeUserId: null },
        actor: { userId: boardUserId },
        allowBoardOverride: true,
      }),
    );
    expect(error.status).toBe(422);
    expect(error.message).toContain("Cannot re-open this review");
    expect(error.details).toMatchObject({
      code: "execution_stage_unreachable",
      stageId: policy.stages[1].id,
      stageType: "approval",
      reason: "executor_is_only_participant",
    });
  });

  it("still lets the board dissolve a deadlocked review", () => {
    const policy = boardApprovalPolicy();
    const issue = {
      status: "in_review" as const,
      assigneeAgentId: qaAgentId,
      assigneeUserId: null,
      executionPolicy: policy,
      executionState: pendingReviewState(policy, boardExecutor),
    };
    const statusOverride = applyIssueExecutionPolicyTransition({
      issue,
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
      allowBoardOverride: true,
    });
    expect(statusOverride.patch.executionState).toBeNull();

    const nonParticipantOverride = applyIssueExecutionPolicyTransition({
      issue,
      policy,
      requestedAssigneePatch: { assigneeAgentId: coderAgentId, assigneeUserId: null },
      actor: { userId: boardUserId },
      allowBoardOverride: true,
    });
    expect(nonParticipantOverride.patch).toMatchObject({ executionState: null, status: "in_progress" });
  });

  it("still repairs drift on a request with no status or assignee change", () => {
    const policy = boardApprovalPolicy();
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: pendingReviewState(policy, boardExecutor),
      },
      policy,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });
    expect(result.patch.status).toBe("in_review");
  });

  function changesRequestedState(policy: IssueExecutionPolicy, returnAssignee: IssueExecutionState["returnAssignee"]) {
    return {
      ...pendingReviewState(policy, returnAssignee),
      status: "changes_requested",
      lastDecisionOutcome: "changes_requested",
    } satisfies IssueExecutionState;
  }

  // APP-4214: board submits → changes requested → reassigned to an agent → agent resubmits.
  it("makes the reassigned assignee the executor when resubmitting after changes requested", () => {
    const policy = boardApprovalPolicy();
    const resubmit = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: changesRequestedState(policy, boardExecutor),
      },
      policy,
      requestedStatus: "in_review",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      commentBody: "Addressed the review",
    });
    expect(resubmit.patch).toMatchObject({ status: "in_review", assigneeAgentId: qaAgentId });
    const pending = resubmit.patch.executionState as IssueExecutionState;
    expect(pending).toMatchObject({
      status: "pending",
      currentStageId: policy.stages[0].id,
      returnAssignee: { type: "agent", agentId: coderAgentId },
    });

    const approve = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: pending,
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Looks good",
    });
    expect(approve.patch).toMatchObject({ status: "in_review", assigneeAgentId: null, assigneeUserId: boardUserId });
    expect(approve.patch.executionState).toMatchObject({
      status: "pending",
      currentStageId: policy.stages[1].id,
      currentParticipant: { type: "user", userId: boardUserId },
      returnAssignee: { type: "agent", agentId: coderAgentId },
    });
  });

  it("still rejects the resubmit when the board executor was not reassigned after changes requested", () => {
    const policy = boardApprovalPolicy();
    const error = captureError(() =>
      applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: null,
          assigneeUserId: boardUserId,
          executionPolicy: policy,
          executionState: changesRequestedState(policy, boardExecutor),
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        commentBody: "Addressed the review",
      }),
    );
    expect(error.details).toMatchObject({ code: "execution_stage_unreachable", stageType: "approval" });
  });

  it("names the cause when the reviewer approves an issue already in the deadlock", () => {
    const policy = boardApprovalPolicy();
    const error = captureError(() =>
      applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: pendingReviewState(policy, boardExecutor),
        },
        policy,
        decision: "approve",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Looks good",
      }),
    );
    expect(error.status).toBe(422);
    expect(error.message).toContain("No eligible approval participant is configured for this issue");
    expect(error.message).toContain("is the only participant of execution stage 2 (approval)");
    expect(error.details).toMatchObject({ code: "execution_stage_unreachable", stageIndex: 1 });
  });

  it("detects the deadlock on a stored pending state, and nothing on a healthy one", () => {
    const policy = boardApprovalPolicy();
    expect(
      findUnreachableExecutionStageForIssue({ executionPolicy: policy, executionState: pendingReviewState(policy, boardExecutor) }),
    ).toMatchObject({ stageId: policy.stages[1].id, stageType: "approval", reason: "executor_is_only_participant" });
    expect(
      findUnreachableExecutionStageForIssue({
        executionPolicy: policy,
        executionState: pendingReviewState(policy, { type: "agent", agentId: coderAgentId, userId: null }),
      }),
    ).toBeNull();
  });

  it("keeps agent executors unchanged: review then board approval (APP-325)", () => {
    const policy = boardApprovalPolicy();
    const start = applyIssueExecutionPolicyTransition({
      issue: { status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null, executionPolicy: policy, executionState: null },
      policy,
      requestedStatus: "in_review",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      commentBody: "Ready for review",
    });
    expect(start.patch).toMatchObject({ status: "in_review", assigneeAgentId: qaAgentId });

    const approve = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionPolicy: policy,
        executionState: start.patch.executionState as IssueExecutionState,
      },
      policy,
      decision: "approve",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Approved",
    });
    expect(approve.patch).toMatchObject({ status: "in_review", assigneeUserId: boardUserId });
    expect(approve.patch.executionState).toMatchObject({ status: "pending", currentStageType: "approval" });
  });

  it("allows a board executor when the approval stage has another participant", () => {
    const policy = makePolicy([
      { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      { type: "approval", participants: [{ type: "user", userId: boardUserId }, { type: "user", userId: ctoUserId }] },
    ]);
    const result = applyIssueExecutionPolicyTransition({
      issue: { status: "in_progress", assigneeAgentId: null, assigneeUserId: boardUserId, executionPolicy: policy, executionState: null },
      policy,
      requestedStatus: "in_review",
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
      commentBody: "Ready",
    });
    expect(result.patch).toMatchObject({ status: "in_review", assigneeAgentId: qaAgentId });
  });

  describe("single-stage review", () => {
    it("starts normally for a different executor", () => {
      const policy = reviewOnlyPolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: { status: "in_progress", assigneeAgentId: null, assigneeUserId: boardUserId, executionPolicy: policy, executionState: null },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        commentBody: "Ready",
      });
      expect(result.patch).toMatchObject({ status: "in_review", assigneeAgentId: qaAgentId });
    });

    it("explains why when the executor is the only reviewer", () => {
      const policy = reviewOnlyPolicy();
      const error = captureError(() =>
        applyIssueExecutionPolicyTransition({
          issue: { status: "in_progress", assigneeAgentId: qaAgentId, assigneeUserId: null, executionPolicy: policy, executionState: null },
          policy,
          requestedStatus: "in_review",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "Ready",
        }),
      );
      expect(error.message).toContain("No eligible review participant is configured for this issue");
      expect(error.message).toContain(`executor (agent ${qaAgentId}) is the only participant of execution stage 1 (review)`);
      expect(error.details).toMatchObject({ code: "execution_stage_unreachable", stageIndex: 0 });
    });

    it("still auto-skips a self-review on done", () => {
      const policy = reviewOnlyPolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: { status: "in_progress", assigneeAgentId: qaAgentId, assigneeUserId: null, executionPolicy: policy, executionState: null },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Done",
      });
      expect(result.patch.executionState).toMatchObject({ status: "completed" });
    });
  });

  it("validates expectedExecutionStageId and expectedExecutionStageAttemptId against the pending stage, round, and active participant", () => {
    const stage1Id = "11111111-1111-4111-8111-111111111111";
    const stage2Id = "22222222-2222-4222-8222-222222222222";
    const attempt1Id = "33333333-3333-4333-8333-333333333333";
    const attempt2Id = "44444444-4444-4444-8444-444444444444";
    const pendingState = {
      status: "pending",
      currentStageId: stage1Id,
      currentStageAttemptId: attempt1Id,
      currentStageIndex: 0,
      currentStageType: "approval",
      currentParticipant: { type: "user", agentId: null, userId: boardUserId },
      returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    };

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: pendingState,
        expectedStageId: stage1Id,
        expectedStageAttemptId: attempt1Id,
        actor: { userId: boardUserId },
      }),
    ).not.toThrow();

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: { ...pendingState, currentStageAttemptId: undefined },
        expectedStageId: stage1Id,
        expectedStageAttemptId: null,
        actor: { userId: boardUserId },
      }),
    ).not.toThrow();

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: pendingState,
        expectedStageId: stage1Id,
        expectedStageAttemptId: attempt2Id,
        actor: { userId: boardUserId },
      }),
    ).toThrow(/stage has changed/i);

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: pendingState,
        expectedStageId: stage1Id,
        expectedStageAttemptId: null,
        actor: { userId: boardUserId },
      }),
    ).toThrow(/stage has changed/i);

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: pendingState,
        expectedStageId: stage2Id,
        actor: { userId: boardUserId },
      }),
    ).toThrow(/stage has changed/i);

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: { ...pendingState, status: "completed" },
        expectedStageId: stage1Id,
        actor: { userId: boardUserId },
      }),
    ).toThrow(/stage has changed/i);

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: pendingState,
        expectedStageId: stage1Id,
        actor: { userId: ctoUserId },
      }),
    ).toThrow(/no longer the active reviewer or approver/i);
  });

  it("rotates currentStageAttemptId when a stage is resubmitted after requesting changes", () => {
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "approval",
          participants: [{ type: "user", userId: boardUserId }],
        },
      ],
    })!;

    const round1 = applyIssueExecutionPolicyTransition({
      issue: { status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });
    const round1State = round1.patch.executionState as IssueExecutionState;
    expect(round1State.currentStageAttemptId).toMatch(/^[0-9a-f-]{36}$/i);

    const requestedChanges = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: boardUserId,
        executionState: round1State,
      },
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
      commentBody: "Please update copy.",
    });
    const changesState = requestedChanges.patch.executionState as IssueExecutionState;
    expect(changesState.status).toBe("changes_requested");
    expect(changesState.currentStageAttemptId).toBeNull();

    const round2 = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionState: changesState,
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });
    const round2State = round2.patch.executionState as IssueExecutionState;
    expect(round2State.status).toBe("pending");
    expect(round2State.currentStageId).toBe(round1State.currentStageId);
    expect(round2State.currentStageAttemptId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(round2State.currentStageAttemptId).not.toBe(round1State.currentStageAttemptId);

    // A stale tab holding Round 1's attempt token must be rejected on Round 2.
    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: round2State,
        expectedStageId: round1State.currentStageId!,
        expectedStageAttemptId: round1State.currentStageAttemptId,
        actor: { userId: boardUserId },
      }),
    ).toThrow(/stage has changed/i);

    // Drift repair on the same pending round preserves the active attempt token.
    const driftRepair = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: null,
        assigneeUserId: boardUserId,
        executionState: round2State,
      },
      policy,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });
    expect((driftRepair.patch.executionState as IssueExecutionState).currentStageAttemptId).toBe(
      round2State.currentStageAttemptId,
    );
  });
});
