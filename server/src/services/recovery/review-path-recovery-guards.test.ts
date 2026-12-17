import { describe, expect, it } from "vitest";
import type { IssueExecutionPolicy, IssueExecutionState } from "@paperclipai/shared";
import {
  buildReviewPathTransientRetryWake,
  isTransientReviewPathRecoveryFailure,
  REVIEW_PATH_TRANSIENT_RETRY_MAX,
} from "./review-path-recovery.js";
import { reconcileReviewPathPullRequests, type LinkedPullRequestProduct } from "./review-path-pr-reconciliation.js";
import { findReviewStageWithoutActiveParticipants } from "../review-stage-participants.js";

const issueId = "11111111-1111-4111-8111-111111111111";
const repairContext = { issueId, wakeReason: "issue_review_path_lost", reviewPathRecoveryAttempt: 1, reviewPathConsumedRef: "card-1" };

describe("review-path transient failure retry", () => {
  it.each([
    ["failed", "adapter_failed", true],
    ["failed", "setup_failed", true],
    ["failed", null, true],
    ["cancelled", "cancelled", true],
    ["timed_out", "timeout", true],
    ["succeeded", null, false],
    ["failed", "operator_interrupted", false],
    ["failed", "configuration_incomplete", false],
  ] as const)("classifies a %s corrective run (%s) as transient=%s", (status, errorCode, transient) => {
    expect(isTransientReviewPathRecoveryFailure({ status, errorCode })).toBe(transient);
  });

  it("queues numbered retries under the review-path idempotency prefix until the cap", () => {
    const first = buildReviewPathTransientRetryWake({
      issueId, run: { id: "run-1", status: "failed", errorCode: "adapter_failed", contextSnapshot: repairContext },
    });
    expect(first).toMatchObject({
      attempt: 1,
      idempotencyKey: expect.stringMatching(new RegExp(`^issue_review_path_lost:${issueId}:[0-9a-f]{24}:transient:1$`)),
      payload: expect.objectContaining({
        reviewPathRecoveryAttempt: 1, reviewPathTransientRetryCount: 1, reviewPathConsumedRef: "card-1", transientFailureRunId: "run-1",
      }),
      contextSnapshot: expect.objectContaining({ wakeReason: "issue_review_path_lost", reviewPathTransientRetryCount: 1 }),
    });
    const last = buildReviewPathTransientRetryWake({
      issueId,
      run: { id: "run-3", status: "cancelled", contextSnapshot: { ...first!.contextSnapshot, reviewPathTransientRetryCount: REVIEW_PATH_TRANSIENT_RETRY_MAX - 1 } },
    });
    // The consumed path is stable across retries, so every attempt shares one fingerprint.
    expect(last?.idempotencyKey.replace(/:transient:\d+$/, "")).toBe(first!.idempotencyKey.replace(/:transient:\d+$/, ""));
    expect(last?.attempt).toBe(REVIEW_PATH_TRANSIENT_RETRY_MAX);
    expect(buildReviewPathTransientRetryWake({
      issueId,
      run: { id: "run-4", status: "failed", contextSnapshot: { ...repairContext, reviewPathTransientRetryCount: REVIEW_PATH_TRANSIENT_RETRY_MAX } },
    })).toBeNull();
    expect(buildReviewPathTransientRetryWake({ issueId, run: { id: "run-5", status: "succeeded", contextSnapshot: repairContext } })).toBeNull();
  });
});

describe("review-path linked pull request reconciliation", () => {
  const stageId = "22222222-2222-4222-8222-222222222222";
  const policy = {
    mode: "normal", commentRequired: true,
    stages: [{ id: stageId, type: "review", approvalsNeeded: 1, participants: [{ id: "p", type: "agent", agentId: "reviewer", userId: null }] }],
  } as IssueExecutionPolicy;
  const approved = {
    status: "completed", currentStageId: null, currentStageIndex: null, currentStageType: null, currentParticipant: null,
    returnAssignee: { type: "agent", agentId: "executor", userId: null }, completedStageIds: [stageId],
    lastDecisionId: null, lastDecisionOutcome: "approved",
  } as IssueExecutionState;
  const pr = (overrides: Partial<LinkedPullRequestProduct>): LinkedPullRequestProduct => ({
    id: "wp-1", status: "active", reviewState: "none", metadata: { state: "open", mergeable: true }, ...overrides,
  });

  it("reports merged when every tracked PR is merged or closed", () => {
    expect(reconcileReviewPathPullRequests({ pullRequests: [pr({ status: "merged" })], policy: null, state: null }))
      .toEqual({ kind: "merged", pullRequestIds: ["wp-1"] });
    expect(reconcileReviewPathPullRequests({
      pullRequests: [pr({ metadata: { state: "merged" } }), pr({ id: "wp-2", status: "closed" }), pr({ id: "wp-3", status: "archived" })],
      policy: null, state: null,
    })).toEqual({ kind: "merged", pullRequestIds: ["wp-1"] });
  });

  it("reports an approved open PR only when the execution policy already approved it", () => {
    expect(reconcileReviewPathPullRequests({ pullRequests: [pr({})], policy, state: approved }))
      .toEqual({ kind: "approved_open", pullRequestIds: ["wp-1"] });
    expect(reconcileReviewPathPullRequests({
      pullRequests: [pr({})], policy, state: { ...approved, status: "pending", completedStageIds: [] },
    }).kind).toBe("unresolved");
    expect(reconcileReviewPathPullRequests({
      pullRequests: [pr({})], policy, state: { ...approved, completedStageIds: [] },
    }).kind).toBe("unresolved");
  });

  it.each([
    ["no PR", []],
    ["a closed unmerged PR", [pr({ status: "closed" })]],
    ["conflicts", [pr({ metadata: { state: "open", mergeable: false } })]],
    ["a dirty merge state", [pr({ metadata: { state: "open", mergeableState: "dirty" } })]],
    ["requested changes", [pr({ reviewState: "changes_requested" })]],
    ["a draft", [pr({ metadata: { state: "open", draft: true } })]],
    ["an open PR next to a merged one, with a conflict", [pr({ id: "wp-2", status: "merged" }), pr({ metadata: { mergeable: "CONFLICTING" } })]],
  ] as const)("fails closed with %s", (_label, pullRequests) => {
    expect(reconcileReviewPathPullRequests({ pullRequests: [...pullRequests], policy, state: approved }).kind).toBe("unresolved");
  });
});

describe("review stage participant guard", () => {
  const statuses = new Map([["active", "idle"], ["gone", "terminated"]]);
  const policy = (participants: unknown[]) => ({ stages: [{ id: "s1", type: "review", participants }] });

  it.each([
    ["no participants", [], "no_participants"],
    ["only terminated agents", [{ type: "agent", agentId: "gone" }], "no_active_participants"],
    ["only unknown agents", [{ type: "agent", agentId: "missing" }], "no_active_participants"],
  ] as const)("finds a review stage with %s", (_label, participants, reason) => {
    expect(findReviewStageWithoutActiveParticipants(policy([...participants]), statuses)).toMatchObject({ stageIndex: 0, stageId: "s1", reason });
  });

  it.each([
    ["an active agent", [{ type: "agent", agentId: "gone" }, { type: "agent", agentId: "active" }]],
    ["a user", [{ type: "agent", agentId: "gone" }, { type: "user", userId: "board" }]],
  ] as const)("accepts a review stage with %s", (_label, participants) => {
    expect(findReviewStageWithoutActiveParticipants(policy([...participants]), statuses)).toBeNull();
  });

  it("ignores approval stages and leaves an executor-only stage to separation of duties", () => {
    expect(findReviewStageWithoutActiveParticipants({ stages: [{ id: "a", type: "approval", participants: [] }] }, statuses)).toBeNull();
    expect(findReviewStageWithoutActiveParticipants(policy([{ type: "agent", agentId: "active" }]), statuses, { excludeAgentId: "active" })).toBeNull();
  });
});
