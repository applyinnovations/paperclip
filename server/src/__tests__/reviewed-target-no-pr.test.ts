import { describe, expect, it } from "vitest";
import type { IssueExecutionPolicy } from "@paperclipai/shared";
import {
  applyIssueExecutionPolicyTransition,
  normalizeIssueExecutionPolicy,
} from "../services/issue-execution-policy.ts";
import { extractLinkedPullRequestUrls } from "../services/reviewed-target-no-pr.ts";

const coderAgentId = "11111111-1111-4111-8111-111111111111";
const qaAgentId = "22222222-2222-4222-8222-222222222222";
const sha = "0123456789abcdef0123456789abcdef01234567";
const noPrBody = "RFC reviewed; nothing to merge.\n\nReviewed-Target: no-pr";

function flaggedPolicy() {
  return normalizeIssueExecutionPolicy({
    stages: [{ type: "review", requireReviewedSha: true, participants: [{ type: "agent", agentId: qaAgentId }] }],
  })!;
}

function approve(input: {
  policy: IssueExecutionPolicy;
  commentBody?: string;
  decision?: "approve" | "request_changes";
  requestedStatus?: string;
  linkedPullRequests?: readonly string[];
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
    linkedPullRequests: input.linkedPullRequests,
  });
}

function rejection(run: () => unknown) {
  try {
    run();
  } catch (caught) {
    return caught as any;
  }
  throw new Error("expected a rejection");
}

describe("Reviewed-Target: no-pr on a requireReviewedSha review stage", () => {
  it.each([
    { name: "approve", decision: "approve" as const },
    { name: "status done", status: "done" },
  ])("$name on an issue with no linked PR completes the stage", ({ decision, status }) => {
    const policy = flaggedPolicy();
    const result = approve({ policy, commentBody: noPrBody, decision, requestedStatus: status, linkedPullRequests: [] });
    expect(result.decision).toMatchObject({ stageType: "review", outcome: "approved", body: noPrBody });
    expect(result.patch.executionState).toMatchObject({ status: "completed" });
  });

  it("is rejected with reviewed_sha_required on an issue with a linked PR", () => {
    const policy = flaggedPolicy();
    const pr = "https://github.com/example/repo/pull/7";
    const error = rejection(() =>
      approve({ policy, commentBody: noPrBody, decision: "approve", linkedPullRequests: [pr] }),
    );
    expect(error.status).toBe(422);
    expect(error.details).toEqual({
      code: "reviewed_sha_required",
      reason: "reviewed_target_no_pr_has_pull_request",
      stageId: policy.stages[0]!.id,
      stageType: "review",
      linkedPullRequests: [pr],
    });
    expect(error.message).toContain("linked pull request");
    expect(error.message).toContain("Reviewed-SHA: <sha>");
  });

  it("fails closed when the caller did not check for linked PRs", () => {
    const policy = flaggedPolicy();
    const error = rejection(() => approve({ policy, commentBody: noPrBody, decision: "approve" }));
    expect(error.status).toBe(422);
    expect(error.details).toMatchObject({
      code: "reviewed_sha_required",
      reason: "reviewed_target_no_pr_has_pull_request",
      linkedPullRequests: null,
    });
  });

  it("still requires the line on an issue with a linked PR and no attestation", () => {
    const policy = flaggedPolicy();
    const error = rejection(() =>
      approve({
        policy,
        commentBody: "LGTM",
        decision: "approve",
        linkedPullRequests: ["https://github.com/example/repo/pull/7"],
      }),
    );
    expect(error.status).toBe(422);
    expect(error.details).toEqual({ code: "reviewed_sha_required", stageId: policy.stages[0]!.id, stageType: "review" });
    expect(error.message).toContain("Reviewed-SHA: <sha>");
    expect(error.message).toContain("linked or referenced pull request");
  });

  it("still requires the line when the caller did not check for linked PRs", () => {
    const policy = flaggedPolicy();
    const error = rejection(() => approve({ policy, commentBody: "LGTM", decision: "approve" }));
    expect(error.status).toBe(422);
    expect(error.details).toEqual({ code: "reviewed_sha_required", stageId: policy.stages[0]!.id, stageType: "review" });
  });

  it("accepts a valid Reviewed-SHA on an issue with a linked PR", () => {
    const policy = flaggedPolicy();
    const result = approve({
      policy,
      commentBody: `LGTM\nReviewed-SHA: ${sha}`,
      decision: "approve",
      linkedPullRequests: ["https://github.com/example/repo/pull/7"],
    });
    expect(result.decision).toMatchObject({ outcome: "approved" });
  });

  it("prefers a valid Reviewed-SHA over the attestation", () => {
    const policy = flaggedPolicy();
    const result = approve({
      policy,
      commentBody: `${noPrBody}\nReviewed-SHA: ${sha}`,
      decision: "approve",
      linkedPullRequests: ["https://github.com/example/repo/pull/7"],
    });
    expect(result.decision).toMatchObject({ outcome: "approved" });
  });
});

describe("requireReviewedSha on an issue with no linked PR (APP-2025)", () => {
  it.each([
    { name: "approve", decision: "approve" as const },
    { name: "status done", status: "done" },
  ])("$name without Reviewed-SHA or Reviewed-Target completes the stage", ({ decision, status }) => {
    const policy = flaggedPolicy();
    const result = approve({ policy, commentBody: "RFC reads well.", decision, requestedStatus: status, linkedPullRequests: [] });
    expect(result.decision).toMatchObject({ stageType: "review", outcome: "approved", body: "RFC reads well." });
    expect(result.patch.executionState).toMatchObject({ status: "completed" });
  });

  it("still requires a comment", () => {
    const policy = flaggedPolicy();
    const error = rejection(() => approve({ policy, decision: "approve", linkedPullRequests: [] }));
    expect(error.status).toBe(422);
    expect(error.details).toMatchObject({ code: "structured_review_decision_required" });
  });
});

describe("extractLinkedPullRequestUrls", () => {
  const canonical = "https://github.com/example/repo/pull/42";

  it.each([
    "https://github.com/example/repo/pull/42",
    "https://GitHub.com/example/repo/pull/42",
    "HTTPS://GITHUB.COM/example/repo/PULL/42",
    "http://github.com/example/repo/pull/42",
    "https://www.github.com/example/repo/pull/42",
    "github.com/example/repo/pull/42",
    "https://github.com/example/repo/pulls/42",
    "[PR](https://github.com/example/repo/pull/42/files)",
  ])("finds %s", (text) => {
    expect(extractLinkedPullRequestUrls([`see ${text} for details`])).toEqual([canonical]);
  });

  it("deduplicates references that differ only in case", () => {
    expect(
      extractLinkedPullRequestUrls(["https://github.com/example/repo/pull/42", "https://GITHUB.com/example/repo/pull/42"]),
    ).toEqual([canonical]);
  });

  it.each([
    "https://github.com/example/repo/issues/42",
    "https://github.com/example/repo/commit/0123456",
    "https://gitlab.com/example/repo/pull/42",
    "https://github.com/example/repo/pull/0",
    // Short refs in prose are not PR links (APP-2388).
    "paperclip#236",
    "applyinnovations/paperclip#236",
    "deployments#778",
    "GH-236",
    "#236",
  ])("ignores %s", (text) => {
    expect(extractLinkedPullRequestUrls([text, null, undefined])).toEqual([]);
  });
});
