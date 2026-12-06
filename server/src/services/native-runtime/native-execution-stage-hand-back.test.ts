import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentWakeupRequests, agents, companies, completionContracts, createDb, heartbeatRuns, issueExecutionDecisions, issueWorkProducts, issues, statusDecisions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { EXECUTION_STAGE_HAND_BACK_REASON } from "../issue-execution-policy.js";
import { finalizeNativeRun } from "./native-run-finalizer.js";
import { PaperclipControlPlanePort } from "./paperclip-control-plane-port.js";
import { CONTROL_PLANE_CONFORMANCE_RESULT, CONTROL_PLANE_CONFORMANCE_TERMINAL } from "../../vendor/paperclip-runner/testing.js";
import type { PrpStructuredRunResult } from "../../vendor/paperclip-runner/index.js";

/**
 * Fork APP-306 + APP-3240: a native reviewer's final-stage approval is recorded
 * while its run keeps the task (the issue route defers the status), and its
 * paperclip_finish report applies the outcome. The outcome is the one the
 * legacy route applies: close only when the executor asked for completion,
 * otherwise hand delivery back to the executor and wake it.
 */
const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("native reviewer finish after its own final-stage approval", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("native-stage-hand-back-");
    db = createDb(temporary.connectionString);
  }, 90_000);
  afterAll(async () => { await temporary?.cleanup(); });

  async function reviewerFinishesAfterApproval(options: { completionRequested: boolean }) {
    const companyId = randomUUID(), executorAgentId = randomUUID(), reviewerAgentId = randomUUID();
    const issueId = randomUUID(), runId = randomUUID(), stageId = randomUUID(), decisionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Hand back", issuePrefix: `H${companyId.slice(0, 7)}` });
    await db.insert(agents).values([
      { id: executorAgentId, companyId, name: "Executor", adapterType: "paperclip_runner", status: "active" },
      { id: reviewerAgentId, companyId, name: "Reviewer", adapterType: "paperclip_runner", status: "active" },
    ]);
    // The state the issue route leaves after the reviewer's deferred approval:
    // decision recorded, stage completed, task still in review and assigned to
    // the reviewer whose run holds the execution lock.
    await db.insert(issues).values({ id: issueId, companyId, title: "Ship the fix", status: "in_review", assigneeAgentId: reviewerAgentId,
      executionPolicy: { mode: "normal", commentRequired: true,
        stages: [{ id: stageId, type: "review", approvalsNeeded: 1, participants: [{ id: randomUUID(), type: "agent", agentId: reviewerAgentId }] }] },
      executionState: { status: "completed", currentStageId: null, currentStageIndex: null, currentStageType: null, currentParticipant: null,
        returnAssignee: { type: "agent", agentId: executorAgentId }, reviewRequest: null, completedStageIds: [stageId],
        lastDecisionId: decisionId, lastDecisionOutcome: "approved", changesRequestedCount: 0,
        completionRequested: options.completionRequested } });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: reviewerAgentId, nativeIssueId: issueId, status: "running",
      runtimeMode: "native", contextSnapshot: { issueId } });
    await db.update(issues).set({ executionRunId: runId, checkoutRunId: runId }).where(eq(issues.id, issueId));
    await db.insert(issueExecutionDecisions).values({ id: decisionId, companyId, issueId, stageId, stageType: "review",
      actorAgentId: reviewerAgentId, outcome: "approved", body: "Approved: verified.", createdByRunId: runId });
    const contractId = randomUUID(), sessionId = randomUUID(), runnerId = randomUUID(), contractSha256 = `contract-${runId}`;
    await db.insert(completionContracts).values({ id: contractId, companyId, issueId, revision: 1,
      schemaVersion: "paperclip.completion-contract.v1", policyVersion: "test", risk: "standard",
      completionAuthority: "server_arbiter", incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "standalone-v1", objective: "Ship the fix", criteria: [{ id: "objective", requirement: "Ship the fix" }] },
      canonicalSha256: contractSha256, createdByActorType: "system", createdByActorId: "test" });
    await db.update(heartbeatRuns).set({ completionContractId: contractId, completionContractSha256: contractSha256,
      nativeSessionId: sessionId, runnerInstanceId: runnerId }).where(eq(heartbeatRuns.id, runId));
    const [verified] = await db.insert(issueWorkProducts).values({ companyId, issueId,
      type: "artifact", provider: "test", title: "Review check", status: "completed", reviewState: "approved" }).returning();
    const evidenceRef = `work_product:${verified!.id}`;
    const result = { ...CONTROL_PLANE_CONFORMANCE_RESULT,
      completionClaim: { ...CONTROL_PLANE_CONFORMANCE_RESULT.completionClaim,
        criteria: [{ criterionId: "objective", status: "satisfied", evidenceRefs: [evidenceRef] }] },
      evidence: [{ kind: "work_product", ref: evidenceRef }],
      verification: [{ commandOrCheck: "Review check", status: "passed", artifactRef: evidenceRef }] } as PrpStructuredRunResult;
    const identity = { companyId, agentId: reviewerAgentId, issueId, runId };
    const port = new PaperclipControlPlanePort(db, { ...identity, sessionId, completionContractId: contractId,
      completionContractSha256: contractSha256, sourceInstanceId: runnerId, controlPlaneSourceInstanceId: randomUUID() });
    await port.openRun({ identity: { ...identity, sessionId }, backendKind: "mock", sourceInstanceId: runnerId });
    await port.completeRun({ result, terminal: CONTROL_PLANE_CONFORMANCE_TERMINAL, callerResultId: randomUUID() });
    await finalizeNativeRun({ db, runId, workspaceFinalizeStatus: "succeeded" });
    const [task] = await db.select().from(issues).where(eq(issues.id, issueId));
    const decisions = await db.select().from(statusDecisions).where(eq(statusDecisions.issueId, issueId));
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    return { task: task!, decisions, wakes, executorAgentId, reviewerAgentId, stageId };
  }

  it("hands delivery back to the executor and wakes it when the executor only asked for review (AC2)", async () => {
    const r = await reviewerFinishesAfterApproval({ completionRequested: false });
    expect(r.task).toMatchObject({ status: "in_progress", assigneeAgentId: r.executorAgentId, assigneeUserId: null,
      executionRunId: null, checkoutRunId: null });
    expect(r.task.executionState).toMatchObject({ status: "completed", lastDecisionOutcome: "approved" });
    expect(r.decisions.map(row => [row.toStatus, row.reasonCode])).toEqual([["in_progress", EXECUTION_STAGE_HAND_BACK_REASON]]);
    const executorWakes = r.wakes.filter(wake => wake.agentId === r.executorAgentId);
    expect(executorWakes).toEqual([expect.objectContaining({ reason: "issue_assigned", status: "queued" })]);
    expect((executorWakes[0]!.payload as Record<string, any>).executionStage).toMatchObject({
      wakeRole: "executor", stageId: r.stageId, stageType: "review",
      returnAssignee: { type: "agent", agentId: r.executorAgentId },
      allowedActions: ["continue_delivery", "mark_done"],
    });
    expect(r.wakes.filter(wake => wake.agentId === r.reviewerAgentId)).toEqual([]);
  });

  it("closes the task when the executor marked the work complete (AC3)", async () => {
    const r = await reviewerFinishesAfterApproval({ completionRequested: true });
    expect(r.task).toMatchObject({ status: "done", assigneeAgentId: r.reviewerAgentId });
    expect(r.decisions.map(row => row.toStatus)).toEqual(["done"]);
    expect(r.wakes.filter(wake => wake.agentId === r.executorAgentId && wake.reason === "issue_assigned")).toEqual([]);
  });
});
