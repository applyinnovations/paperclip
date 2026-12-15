import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  approvals,
  companies,
  completionContracts,
  createDb,
  heartbeatRuns,
  issueApprovals,
  issueComments,
  issueRelations,
  issueThreadInteractions,
  issueTreeHolds,
  issueWorkProducts,
  issues,
  statusDecisions,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { finalizeNativeRun } from "./native-run-finalizer.js";
import { nativeCompletionFeedback } from "./native-completion-feedback.js";
import { evaluateNativeCancelGuardrails, NATIVE_CANCEL_ACCEPTED_FEEDBACK } from "./native-cancel-guardrails.js";
import { PaperclipControlPlanePort } from "./paperclip-control-plane-port.js";
import { CONTROL_PLANE_CONFORMANCE_RESULT, CONTROL_PLANE_CONFORMANCE_TERMINAL } from "../../vendor/paperclip-runner/testing.js";
import type { PrpStructuredRunResult } from "../../vendor/paperclip-runner/index.js";

// The finalizer's unlocked read can be made to pass once, so the committer's
// locked re-check is the only guardrail between a concurrent change and the
// cancellation (the TOCTOU window).
const guardrailRace = vi.hoisted(() => ({ passUnlockedOnce: false, lockedRefusals: [] as string[] }));
vi.mock("./native-cancel-guardrails.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./native-cancel-guardrails.js")>();
  return {
    ...actual,
    evaluateNativeCancelGuardrails: async (...args: Parameters<typeof actual.evaluateNativeCancelGuardrails>) => {
      const verdict = await actual.evaluateNativeCancelGuardrails(...args);
      if (args[1].lock && !verdict.ok) guardrailRace.lockedRefusals.push(verdict.code);
      if (!args[1].lock && guardrailRace.passUnlockedOnce) {
        guardrailRace.passUnlockedOnce = false;
        return { ok: true as const, reason: args[1].cancellation!.reason!, evidence: args[1].cancellation!.evidence!, withdrawApprovalIds: [] };
      }
      return verdict;
    },
  };
});

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("governed cancelled disposition on paperclip_finish", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("native-cancel-disposition-");
    db = createDb(temporary.connectionString);
  }, 90_000);
  afterAll(async () => { await temporary?.cleanup(); });

  type Seed = Awaited<ReturnType<typeof seed>>;

  async function seed(options: {
    issue?: Partial<typeof issues.$inferInsert>;
    contextSnapshot?: Record<string, unknown>;
  } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID();
    const issueId = randomUUID(), runId = randomUUID(), parentId = randomUUID();
    const prefix = `C${companyId.slice(0, 7)}`.toUpperCase();
    await db.insert(companies).values({ id: companyId, name: "Cancel", issuePrefix: prefix });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Engineer", adapterType: "paperclip_runner", status: "active" },
      { id: otherAgentId, companyId, name: "Code Reviewer", adapterType: "paperclip_runner", status: "active" },
    ]);
    await db.insert(issues).values({ id: parentId, companyId, title: "Parent", status: "in_progress", assigneeAgentId: otherAgentId,
      identifier: `${prefix}-1`, issueNumber: 1 });
    await db.insert(issues).values({ id: issueId, companyId, title: "Obsolete build", description: "Build the thing",
      status: "in_progress", assigneeAgentId: agentId, parentId, identifier: `${prefix}-2`, issueNumber: 2, ...options.issue });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId, status: "running",
      runtimeMode: "native", contextSnapshot: { issueId, ...options.contextSnapshot } });
    await db.update(issues).set({ executionRunId: runId, checkoutRunId: runId }).where(eq(issues.id, issueId));
    const contractId = randomUUID(), sessionId = randomUUID(), runnerId = randomUUID(), contractSha256 = `contract-${runId}`;
    await db.insert(completionContracts).values({ id: contractId, companyId, issueId, revision: 1,
      schemaVersion: "paperclip.completion-contract.v1", policyVersion: "test", risk: "standard",
      completionAuthority: "server_arbiter", incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "standalone-v1", objective: "Build the thing", criteria: [{ id: "objective", requirement: "Build the thing" }] },
      canonicalSha256: contractSha256, createdByActorType: "system", createdByActorId: "test" });
    await db.update(heartbeatRuns).set({ completionContractId: contractId, completionContractSha256: contractSha256,
      nativeSessionId: sessionId, runnerInstanceId: runnerId }).where(eq(heartbeatRuns.id, runId));
    return { companyId, agentId, otherAgentId, issueId, runId, parentId, prefix, contractId, contractSha256, sessionId, runnerId };
  }

  function report(disposition: string, extra: Record<string, unknown> = {}) {
    return {
      ...CONTROL_PLANE_CONFORMANCE_RESULT,
      reportedWorkDisposition: disposition,
      summary: "APP-9 delivered this work, so this build is no longer needed.",
      completionClaim: { ...CONTROL_PLANE_CONFORMANCE_RESULT.completionClaim, objectiveSatisfied: false,
        criteria: [{ criterionId: "objective", status: "not_satisfied", evidenceRefs: [] }] },
      evidence: [],
      verification: [],
      ...extra,
    } as unknown as PrpStructuredRunResult;
  }

  const cancel = (cancellation: Record<string, unknown> = { reason: "obsolete", evidence: "APP-9 merged in owner/repo#45" }) =>
    report("cancelled", { cancellation });

  async function finish(f: Seed, result: PrpStructuredRunResult) {
    const identity = { companyId: f.companyId, agentId: f.agentId, issueId: f.issueId, runId: f.runId };
    const port = new PaperclipControlPlanePort(db, { ...identity, sessionId: f.sessionId, completionContractId: f.contractId,
      completionContractSha256: f.contractSha256, sourceInstanceId: f.runnerId, controlPlaneSourceInstanceId: randomUUID() });
    await port.openRun({ identity: { ...identity, sessionId: f.sessionId }, backendKind: "mock", sourceInstanceId: f.runnerId });
    await port.completeRun({ result, terminal: { ...CONTROL_PLANE_CONFORMANCE_TERMINAL,
      reportedWorkDisposition: result.reportedWorkDisposition }, callerResultId: randomUUID() });
    await finalizeNativeRun({ db, runId: f.runId, workspaceFinalizeStatus: "succeeded", projectRunStatus: true });
    const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.runId));
    const decisions = await db.select().from(statusDecisions).where(eq(statusDecisions.issueId, f.issueId));
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId));
    const activity = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "issue.native_cancelled")));
    return { task: task!, run: run!, decisions, comments, activity };
  }

  async function refusal(f: Seed, result: PrpStructuredRunResult) {
    return nativeCompletionFeedback(db, f.runId, result).then(() => null, (error: Error) => error.message);
  }

  it("cancels an obsolete task with an inherited reviewed-SHA review stage without starting the review", async () => {
    const reviewStageId = randomUUID();
    const policy = { mode: "normal", commentRequired: true, stages: [{ id: reviewStageId, type: "review", approvalsNeeded: 1,
      requireReviewedSha: true, participants: [{ id: randomUUID(), type: "agent", agentId: randomUUID() }] }] };
    const f = await seed({ issue: { executionPolicy: policy, executionState: null } });
    // The policy's reviewer is a real agent in the company.
    await db.update(issues).set({ executionPolicy: { ...policy, stages: [{ ...policy.stages[0]!,
      participants: [{ id: randomUUID(), type: "agent", agentId: f.otherAgentId }] }] } }).where(eq(issues.id, f.issueId));
    const [{ executionPolicy }] = await db.select({ executionPolicy: issues.executionPolicy }).from(issues).where(eq(issues.id, f.issueId));

    await expect(nativeCompletionFeedback(db, f.runId, cancel())).resolves.toBe(NATIVE_CANCEL_ACCEPTED_FEEDBACK);
    const r = await finish(f, cancel());

    expect(r.task).toMatchObject({ status: "cancelled", checkoutRunId: null, executionRunId: null, executionState: null,
      assigneeAgentId: f.agentId, monitorNextCheckAt: null });
    expect(r.task.executionPolicy).toEqual(executionPolicy);
    expect(r.task.cancelledAt).not.toBeNull();
    expect(r.run.status).toBe("succeeded");
    expect(r.decisions.map(row => [row.toStatus, row.reasonCode])).toEqual([["cancelled", "native_run_cancelled_issue"]]);
    const audit = r.comments.filter(comment => comment.createdByRunId === f.runId);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ authorAgentId: f.agentId });
    expect(audit[0]!.body).toContain("Cancelled (obsolete).");
    expect(audit[0]!.body).toContain("Evidence: APP-9 merged in owner/repo#45");
    expect(audit[0]!.body).toContain("no longer needed");
    expect(r.activity).toEqual([expect.objectContaining({ actorType: "agent", actorId: f.agentId, runId: f.runId,
      entityId: f.issueId, details: expect.objectContaining({ reason: "obsolete", evidence: "APP-9 merged in owner/repo#45" }) })]);
    const pending = await db.select().from(issueThreadInteractions).where(and(eq(issueThreadInteractions.issueId, f.issueId),
      eq(issueThreadInteractions.status, "pending")));
    expect(pending).toEqual([]);
  });

  it("cancels past an unstarted inherited Board approval stage", async () => {
    const f = await seed({ issue: { executionState: null, executionPolicy: { mode: "normal", commentRequired: true, stages: [{
      id: randomUUID(), type: "approval", approvalsNeeded: 1, participants: [{ id: randomUUID(), type: "user", userId: "board-user" }] }] } } });
    await expect(nativeCompletionFeedback(db, f.runId, cancel())).resolves.toBe(NATIVE_CANCEL_ACCEPTED_FEEDBACK);
    const r = await finish(f, cancel({ reason: "duplicate", evidence: "Duplicate of APP-11" }));
    expect(r.task).toMatchObject({ status: "cancelled", executionState: null, checkoutRunId: null, executionRunId: null });
    expect(r.decisions.map(row => row.reasonCode)).toEqual(["native_run_cancelled_issue"]);
  });

  it("withdraws a dead pending Board stage and its approval for a closed pull request", async () => {
    const stageId = randomUUID();
    const f = await seed({ issue: {
      executionPolicy: { mode: "normal", commentRequired: true, stages: [{ id: stageId, type: "approval", approvalsNeeded: 1,
        participants: [{ id: randomUUID(), type: "user", userId: "board-user" }] }] },
      executionState: { status: "pending", currentStageId: stageId, currentStageIndex: 0, currentStageType: "approval",
        currentParticipant: { type: "user", userId: "board-user" }, returnAssignee: null, reviewRequest: null,
        completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null },
    } });
    await db.insert(issueWorkProducts).values({ companyId: f.companyId, issueId: f.issueId, type: "pull_request", provider: "github",
      title: "PR 45", url: "https://github.com/owner/repo/pull/45", status: "closed", metadata: { state: "closed" } });
    const [approval] = await db.insert(approvals).values({ companyId: f.companyId, type: "request_board_approval", status: "pending",
      payload: { title: "Merge PR 45" } }).returning();
    await db.insert(issueApprovals).values({ companyId: f.companyId, issueId: f.issueId, approvalId: approval!.id });

    await expect(nativeCompletionFeedback(db, f.runId, cancel())).resolves.toBe(NATIVE_CANCEL_ACCEPTED_FEEDBACK);
    const r = await finish(f, cancel({ reason: "superseded", evidence: "Superseded by APP-12" }));

    expect(r.task).toMatchObject({ status: "cancelled", executionState: null, checkoutRunId: null, executionRunId: null });
    const [withdrawn] = await db.select().from(approvals).where(eq(approvals.id, approval!.id));
    expect(withdrawn).toMatchObject({ status: "cancelled" });
    expect(withdrawn!.decisionNote).toContain("superseded");
    expect(withdrawn!.decisionNote).toContain("Superseded by APP-12");
  });

  it("refuses a missing or unsupported reason and blank evidence", async () => {
    const f = await seed();
    for (const cancellation of [{ reason: "obsolete", evidence: "   " }, { reason: "because", evidence: "APP-9" }, {}]) {
      expect(await refusal(f, cancel(cancellation))).toMatch(/^\[cancel_reason_or_evidence_required\] .*superseded, obsolete, duplicate or reconciled_already_done/);
    }
  });

  it("refuses an open pull request and allows a merged one", async () => {
    const f = await seed();
    const [pr] = await db.insert(issueWorkProducts).values({ companyId: f.companyId, issueId: f.issueId, type: "pull_request",
      provider: "github", title: "PR 7", url: "https://github.com/owner/repo/pull/7", status: "active", metadata: { state: "open" } }).returning();
    expect(await refusal(f, cancel())).toMatch(/^\[cancel_open_pull_request\] .*pull\/7.*Close the pull request first/);
    await db.update(issueWorkProducts).set({ status: "merged", metadata: { state: "merged" } }).where(eq(issueWorkProducts.id, pr!.id));
    expect(await refusal(f, cancel())).toBeNull();
  });

  it("refuses a live approval and a live Board stage", async () => {
    const f = await seed();
    const [approval] = await db.insert(approvals).values({ companyId: f.companyId, type: "request_board_approval", status: "pending",
      payload: { title: "Approve" } }).returning();
    await db.insert(issueApprovals).values({ companyId: f.companyId, issueId: f.issueId, approvalId: approval!.id });
    expect(await refusal(f, cancel())).toMatch(new RegExp(`^\\[cancel_live_approval_pending\\] .*${approval!.id}`));

    const stageId = randomUUID();
    const g = await seed({ issue: {
      executionPolicy: { mode: "normal", commentRequired: true, stages: [{ id: stageId, type: "approval", approvalsNeeded: 1,
        participants: [{ id: randomUUID(), type: "user", userId: "board-user" }] }] },
      executionState: { status: "pending", currentStageId: stageId, currentStageIndex: 0, currentStageType: "approval",
        currentParticipant: { type: "user", userId: "board-user" }, returnAssignee: null, reviewRequest: null,
        completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null },
    } });
    expect(await refusal(g, cancel())).toMatch(/^\[cancel_live_approval_pending\] .*Board approval stage is pending/);
  });

  it("refuses while open dependents are blocked by the task", async () => {
    const f = await seed();
    const dependentId = randomUUID();
    await db.insert(issues).values({ id: dependentId, companyId: f.companyId, title: "Dependent", status: "blocked",
      identifier: `${f.prefix}-3`, issueNumber: 3 });
    await db.insert(issueRelations).values({ companyId: f.companyId, issueId: f.issueId, relatedIssueId: dependentId, type: "blocks" });
    expect(await refusal(f, cancel())).toMatch(new RegExp(`^\\[cancel_blocked_dependents\\] .*${f.prefix}-3.*set_dependencies`));
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, dependentId));
    expect(await refusal(f, cancel())).toBeNull();
  });

  it("refuses while direct children are open", async () => {
    const f = await seed();
    await db.insert(issues).values({ companyId: f.companyId, title: "Child", status: "todo", parentId: f.issueId,
      identifier: `${f.prefix}-4`, issueNumber: 4 });
    expect(await refusal(f, cancel())).toMatch(new RegExp(`^\\[cancel_open_children\\] .*${f.prefix}-4.*reparent`));
  });

  it("refuses a paused task", async () => {
    const f = await seed();
    await db.insert(issueTreeHolds).values({ companyId: f.companyId, rootIssueId: f.issueId, mode: "pause" });
    expect(await refusal(f, cancel())).toMatch(/^\[cancel_issue_paused\] /);
  });

  it("refuses another assignee, a stage reviewer, a review-only run and another task", async () => {
    const owner = await seed();
    await db.update(issues).set({ assigneeAgentId: owner.otherAgentId }).where(eq(issues.id, owner.issueId));
    expect(await refusal(owner, cancel())).toMatch(/^\[cancel_not_own_active_issue\] .*assigned to someone else/);

    const stageId = randomUUID();
    const reviewer = await seed();
    await db.update(issues).set({
      executionPolicy: { mode: "normal", commentRequired: true, stages: [{ id: stageId, type: "review", approvalsNeeded: 1,
        participants: [{ id: randomUUID(), type: "agent", agentId: reviewer.agentId }] }] },
      executionState: { status: "pending", currentStageId: stageId, currentStageIndex: 0, currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewer.agentId }, returnAssignee: { type: "agent", agentId: reviewer.otherAgentId },
        reviewRequest: null, completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null },
    }).where(eq(issues.id, reviewer.issueId));
    expect(await refusal(reviewer, cancel())).toMatch(/^\[cancel_not_own_active_issue\] .*review or approval participant/);

    const reviewOnly = await seed({ contextSnapshot: { nativeReviewInteractionId: randomUUID(), nativeReviewDecisionId: randomUUID() } });
    expect(await refusal(reviewOnly, cancel())).toMatch(/^\[cancel_not_own_active_issue\] .*review-only run/);

    const other = await seed();
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, other.runId));
    const [foreign] = await db.select().from(issues).where(eq(issues.id, owner.issueId));
    const verdict = await evaluateNativeCancelGuardrails(db, { run: run!, issue: foreign!,
      cancellation: { reason: "obsolete", evidence: "APP-9" } });
    expect(verdict).toMatchObject({ ok: false, code: "cancel_not_own_active_issue" });
  });

  it("re-checks the guardrails under the issue lock and keeps the task when they no longer hold", async () => {
    const f = await seed();
    await expect(nativeCompletionFeedback(db, f.runId, cancel())).resolves.toBe(NATIVE_CANCEL_ACCEPTED_FEEDBACK);
    // A child opens after the report was accepted; the finalizer's read misses it.
    await db.insert(issues).values({ companyId: f.companyId, title: "Late child", status: "todo", parentId: f.issueId,
      identifier: `${f.prefix}-5`, issueNumber: 5 });
    guardrailRace.passUnlockedOnce = true;
    guardrailRace.lockedRefusals.length = 0;
    const r = await finish(f, cancel());

    expect(guardrailRace.lockedRefusals).toEqual(["cancel_open_children"]);
    expect(r.task.status).toBe("in_progress");
    expect(r.decisions.map(row => row.reasonCode)).toEqual(["native_cancel_refused"]);
    expect(r.comments.filter(comment => comment.createdByRunId === f.runId && comment.body.startsWith("Cancelled"))).toEqual([]);
    expect(r.activity).toEqual([]);
  });
});
