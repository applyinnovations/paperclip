import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type Mock } from "vitest";
import { agentWakeupRequests, agents, companies, completionContracts, createDb, heartbeatRuns, issueExecutionDecisions, issueThreadInteractions, issueWorkProducts, issues, statusDecisions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import * as pullRequestMerge from "../github-pull-request-merge.js";
import { EXECUTION_STAGE_HAND_BACK_REASON } from "../issue-execution-policy.js";
import { finalizeNativeRun } from "./native-run-finalizer.js";
import { PaperclipControlPlanePort } from "./paperclip-control-plane-port.js";
import { CONTROL_PLANE_CONFORMANCE_RESULT, CONTROL_PLANE_CONFORMANCE_TERMINAL } from "../../vendor/paperclip-runner/testing.js";
import type { PrpStructuredRunResult } from "../../vendor/paperclip-runner/index.js";

/**
 * A native stage reviewer that recorded its stage decision delivered a review,
 * not the implementer's pull request or requested files. Its finish must not be
 * rejected by the implementer's deliverable checks, and it must not move the
 * task once the next stage owns it. The implementer's checks stay unchanged.
 */
const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("native stage reviewer finish after recording its decision", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let mergeState: Mock<pullRequestMerge.PullRequestMergeStateResolver>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("native-stage-reviewer-finish-");
    db = createDb(temporary.connectionString);
  }, 90_000);
  afterAll(async () => { await temporary?.cleanup(); });
  afterEach(() => { vi.restoreAllMocks(); });

  // The objective asks for a file, and the implementer registered a PR that is
  // still open: both checks reject any run that is not exempt from them.
  const objective = "Fix the export. Export the results as a CSV.";

  type Scenario =
    | { kind: "single"; completionRequested: boolean }
    | { kind: "two"; secondStage: "user" | "agent" };

  async function seed(scenario: Scenario) {
    mergeState = vi.fn<pullRequestMerge.PullRequestMergeStateResolver>().mockResolvedValue("open");
    vi.spyOn(pullRequestMerge, "createPullRequestMergeStateResolver").mockReturnValue(mergeState);
    const companyId = randomUUID(), executorAgentId = randomUUID(), reviewerAgentId = randomUUID(), approverAgentId = randomUUID();
    const issueId = randomUUID(), reviewerRunId = randomUUID(), executorRunId = randomUUID();
    const reviewStageId = randomUUID(), approvalStageId = randomUUID(), decisionId = randomUUID();
    const boardUserId = `board-${randomUUID()}`;
    await db.insert(companies).values({ id: companyId, name: "Stage reviewer", issuePrefix: `S${companyId.slice(0, 7)}` });
    await db.insert(agents).values([
      { id: executorAgentId, companyId, name: "Executor", adapterType: "paperclip_runner", status: "active" },
      { id: reviewerAgentId, companyId, name: "Reviewer", adapterType: "paperclip_runner", status: "active" },
      { id: approverAgentId, companyId, name: "Approver", adapterType: "paperclip_runner", status: "active" },
    ]);
    const reviewStage = { id: reviewStageId, type: "review", approvalsNeeded: 1, participants: [{ id: randomUUID(), type: "agent", agentId: reviewerAgentId }] };
    const approvalStage = { id: approvalStageId, type: "approval", approvalsNeeded: 1, participants: [
      scenario.kind === "two" && scenario.secondStage === "user"
        ? { id: randomUUID(), type: "user", userId: boardUserId }
        : { id: randomUUID(), type: "agent", agentId: approverAgentId },
    ] };
    const returnAssignee = { type: "agent", agentId: executorAgentId };
    const secondParticipant = scenario.kind === "two" && scenario.secondStage === "user"
      ? { type: "user", userId: boardUserId } : { type: "agent", agentId: approverAgentId };
    // The state the issue route leaves after the reviewer's recorded decision.
    const issueState = scenario.kind === "single"
      ? { status: "in_review", assigneeAgentId: reviewerAgentId, assigneeUserId: null,
        executionPolicy: { mode: "normal", commentRequired: true, stages: [reviewStage] },
        executionState: { status: "completed", currentStageId: null, currentStageIndex: null, currentStageType: null, currentParticipant: null,
          returnAssignee, reviewRequest: null, completedStageIds: [reviewStageId], lastDecisionId: decisionId, lastDecisionOutcome: "approved",
          changesRequestedCount: 0, completionRequested: scenario.completionRequested } }
      : { status: "in_review",
        assigneeAgentId: secondParticipant.type === "agent" ? approverAgentId : null,
        assigneeUserId: secondParticipant.type === "user" ? boardUserId : null,
        executionPolicy: { mode: "normal", commentRequired: true, stages: [reviewStage, approvalStage] },
        executionState: { status: "pending", currentStageId: approvalStageId, currentStageIndex: 1, currentStageType: "approval",
          currentParticipant: secondParticipant, returnAssignee, reviewRequest: null, completedStageIds: [reviewStageId],
          lastDecisionId: decisionId, lastDecisionOutcome: "approved", changesRequestedCount: 0 } };
    await db.insert(issues).values({ id: issueId, companyId, title: "Fix the export", description: objective, ...issueState });
    await db.insert(heartbeatRuns).values([
      { id: executorRunId, companyId, agentId: executorAgentId, nativeIssueId: issueId, status: "succeeded", runtimeMode: "native", contextSnapshot: { issueId } },
      { id: reviewerRunId, companyId, agentId: reviewerAgentId, nativeIssueId: issueId, status: "running", runtimeMode: "native", contextSnapshot: { issueId } },
    ]);
    await db.update(issues).set({ executionRunId: reviewerRunId, checkoutRunId: reviewerRunId }).where(eq(issues.id, issueId));
    await db.insert(issueExecutionDecisions).values({ id: decisionId, companyId, issueId, stageId: reviewStageId, stageType: "review",
      actorAgentId: reviewerAgentId, outcome: "approved", body: "Approved: verified.", createdByRunId: reviewerRunId });
    await db.insert(issueWorkProducts).values({ companyId, issueId, createdByRunId: executorRunId, type: "pull_request", provider: "github",
      title: "Export fix", url: "https://github.com/example/project/pull/7", status: "active" });
    return { companyId, issueId, reviewerRunId, executorRunId, executorAgentId, reviewerAgentId, approverAgentId, boardUserId };
  }

  async function finish(ids: { companyId: string; issueId: string }, runId: string, agentId: string, result: PrpStructuredRunResult) {
    const contractId = randomUUID(), sessionId = randomUUID(), runnerId = randomUUID(), contractSha256 = `contract-${runId}`;
    await db.insert(completionContracts).values({ id: contractId, companyId: ids.companyId, issueId: ids.issueId, revision: 1,
      schemaVersion: "paperclip.completion-contract.v1", policyVersion: "test", risk: "standard",
      completionAuthority: "server_arbiter", incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "standalone-v1", objective, criteria: [{ id: "objective", requirement: objective }] },
      canonicalSha256: contractSha256, createdByActorType: "system", createdByActorId: "test" });
    await db.update(heartbeatRuns).set({ completionContractId: contractId, completionContractSha256: contractSha256,
      nativeSessionId: sessionId, runnerInstanceId: runnerId }).where(eq(heartbeatRuns.id, runId));
    const [verified] = await db.insert(issueWorkProducts).values({ companyId: ids.companyId, issueId: ids.issueId,
      type: "artifact", provider: "test", title: "Review check", status: "completed", reviewState: "approved" }).returning();
    const evidenceRef = `work_product:${verified!.id}`;
    const report = { ...result,
      completionClaim: { ...result.completionClaim, criteria: [{ criterionId: "objective", status: "satisfied", evidenceRefs: [evidenceRef] }] },
      evidence: [{ kind: "work_product", ref: evidenceRef }],
      verification: [{ commandOrCheck: "Review check", status: "passed", artifactRef: evidenceRef }] } as PrpStructuredRunResult;
    const identity = { companyId: ids.companyId, agentId, issueId: ids.issueId, runId };
    const port = new PaperclipControlPlanePort(db, { ...identity, sessionId, completionContractId: contractId,
      completionContractSha256: contractSha256, sourceInstanceId: runnerId, controlPlaneSourceInstanceId: randomUUID() });
    await port.openRun({ identity: { ...identity, sessionId }, backendKind: "mock", sourceInstanceId: runnerId });
    await port.completeRun({ result: report, terminal: { ...CONTROL_PLANE_CONFORMANCE_TERMINAL, reportedWorkDisposition: report.reportedWorkDisposition },
      callerResultId: randomUUID() });
    await finalizeNativeRun({ db, runId, workspaceFinalizeStatus: "succeeded" });
    const [task] = await db.select().from(issues).where(eq(issues.id, ids.issueId));
    const decisions = await db.select().from(statusDecisions).where(eq(statusDecisions.issueId, ids.issueId));
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, ids.companyId));
    const cards = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, ids.issueId));
    return { task: task!, decisions, wakes, cards };
  }

  const done = CONTROL_PLANE_CONFORMANCE_RESULT as PrpStructuredRunResult;
  const needsReview = { ...done, reportedWorkDisposition: "needs_review",
    attentionRequests: [{ kind: "review", ownerClass: "human", summary: "Please approve the merge" }] } as PrpStructuredRunResult;

  it("closes a single-stage task with the reviewer's own approval despite an open PR and a requested file", async () => {
    const ids = await seed({ kind: "single", completionRequested: true });
    const r = await finish(ids, ids.reviewerRunId, ids.reviewerAgentId, done);
    expect(r.task.status).toBe("done");
    expect(r.decisions.map(row => row.toStatus)).toEqual(["done"]);
    expect(mergeState).not.toHaveBeenCalled();
    expect(r.cards).toEqual([]);
  });

  it("hands a single-stage task back to the executor despite an open PR and a requested file", async () => {
    const ids = await seed({ kind: "single", completionRequested: false });
    const r = await finish(ids, ids.reviewerRunId, ids.reviewerAgentId, done);
    expect(r.task).toMatchObject({ status: "in_progress", assigneeAgentId: ids.executorAgentId, assigneeUserId: null });
    expect(r.decisions.map(row => [row.toStatus, row.reasonCode])).toEqual([["in_progress", EXECUTION_STAGE_HAND_BACK_REASON]]);
    expect(r.wakes.filter(wake => wake.agentId === ids.executorAgentId)).toEqual([expect.objectContaining({ reason: "issue_assigned" })]);
  });

  it.each(["user", "agent"] as const)("leaves a %s second stage in review when the first-stage reviewer finishes done", async (secondStage) => {
    const ids = await seed({ kind: "two", secondStage });
    const r = await finish(ids, ids.reviewerRunId, ids.reviewerAgentId, done);
    expect(r.task).toMatchObject({ status: "in_review",
      assigneeAgentId: secondStage === "agent" ? ids.approverAgentId : null,
      assigneeUserId: secondStage === "user" ? ids.boardUserId : null });
    expect(r.task.executionState).toMatchObject({ status: "pending", currentStageType: "approval" });
    expect(r.decisions.map(row => [row.toStatus, row.reasonCode])).toEqual([["in_review", "completion_owner_superseded"]]);
    expect(r.wakes.filter(wake => wake.agentId === ids.reviewerAgentId)).toEqual([]);
    expect(r.cards).toEqual([]);
  });

  it.each(["user", "agent"] as const)("binds no review card when the first-stage reviewer reports needs_review to a %s second stage", async (secondStage) => {
    const ids = await seed({ kind: "two", secondStage });
    const r = await finish(ids, ids.reviewerRunId, ids.reviewerAgentId, needsReview);
    expect(r.task).toMatchObject({ status: "in_review",
      assigneeAgentId: secondStage === "agent" ? ids.approverAgentId : null,
      assigneeUserId: secondStage === "user" ? ids.boardUserId : null });
    expect(r.task.executionState).toMatchObject({ status: "pending", currentStageType: "approval" });
    expect(r.decisions.map(row => [row.toStatus, row.reasonCode])).toEqual([["in_review", "completion_owner_superseded"]]);
    expect(r.cards.filter(card => card.kind === "request_confirmation")).toEqual([]);
    expect(r.wakes.filter(wake => wake.agentId === ids.reviewerAgentId)).toEqual([]);
  });

  it("still applies the deliverable checks to the executor's fresh run after a hand-back", async () => {
    const ids = await seed({ kind: "single", completionRequested: false });
    // The reviewer's approval handed delivery back; a new executor run reports done.
    const freshRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: freshRunId, companyId: ids.companyId, agentId: ids.executorAgentId, nativeIssueId: ids.issueId,
      status: "running", runtimeMode: "native", contextSnapshot: { issueId: ids.issueId } });
    await db.update(issues).set({ status: "in_progress", assigneeAgentId: ids.executorAgentId, executionRunId: freshRunId, checkoutRunId: freshRunId })
      .where(eq(issues.id, ids.issueId));
    const r = await finish(ids, freshRunId, ids.executorAgentId, done);
    expect(r.task.status).not.toBe("done");
    expect(r.decisions.map(row => row.toStatus)).not.toContain("done");
    expect(mergeState).toHaveBeenCalled();
  });
});
