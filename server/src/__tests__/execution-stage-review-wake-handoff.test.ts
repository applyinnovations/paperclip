import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  completionContracts,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issueWorkProducts,
  issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { issueService } from "../services/issues.js";
import { FRESH_CONTINUATION_SCHEMA } from "../services/fresh-continuation-fallback.js";
import { finalizeNativeRun } from "../services/native-runtime/native-run-finalizer.js";
import { PaperclipControlPlanePort } from "../services/native-runtime/paperclip-control-plane-port.js";
import { CONTROL_PLANE_CONFORMANCE_RESULT, CONTROL_PLANE_CONFORMANCE_TERMINAL } from "../vendor/paperclip-runner/testing.js";
import type { PrpStructuredRunResult } from "../vendor/paperclip-runner/index.js";

const mockAdapterExecute = vi.hoisted(() => vi.fn(async () => ({
  exitCode: 0, signal: null, timedOut: false, errorMessage: null,
  summary: "Reviewed.", provider: "test", model: "test-model",
})));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

const support = await getEmbeddedPostgresTestSupport();

/**
 * APP-7475 (APP-5800, APP-5801): a worker's verified Done entered the
 * configured Code Reviewer stage, but a fresh continuation recorded earlier for
 * the former executor was still pending. Every system wake on the task was
 * coalesced into that continuation, so the reviewer's stage wake and the review
 * sweep's re-dispatch were both skipped, and review attention still reported the
 * stage as covered by its participant. Only a person's comment woke the reviewer.
 */
describe.skipIf(!support.supported)("execution-stage reviewer wake on hand-off", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("execution-stage-review-wake-");
    db = createDb(temporary.connectionString);
    heartbeat = heartbeatService(db);
  }, 90_000);
  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    await temporary?.cleanup();
  });

  async function seedTask(options: { continuationOwner?: "worker" | "reviewer" } = {}) {
    const companyId = randomUUID(), workerId = randomUUID(), reviewerId = randomUUID(), issueId = randomUUID();
    const userId = `owner-${randomUUID()}`;
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Review hand-off", issuePrefix: `H${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" });
    await db.insert(agents).values([
      { id: workerId, companyId, name: "Cycle Time Engineer", adapterType: "paperclip_runner", status: "active" },
      { id: reviewerId, companyId, name: "Code Reviewer", role: "engineer", adapterType: "codex_local", status: "active",
        adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} },
    ]);
    await db.insert(issues).values({ id: issueId, companyId, title: "Add retention", status: "in_progress", assigneeAgentId: workerId,
      responsibleUserId: userId, executionPolicy: { mode: "normal", commentRequired: true,
        stages: [{ id: randomUUID(), type: "review", approvalsNeeded: 1, participants: [{ id: randomUUID(), type: "agent", agentId: reviewerId }] }] } });
    if (options.continuationOwner) {
      // An earlier interrupted run was continued fresh; its delivery is still pending.
      const ownerId = options.continuationOwner === "worker" ? workerId : reviewerId;
      const sourceRunId = randomUUID(), recordedAt = new Date(Date.now() - 60 * 60_000);
      await db.insert(heartbeatRuns).values({ id: sourceRunId, companyId, agentId: ownerId, nativeIssueId: issueId, status: "failed",
        runtimeMode: "native", contextSnapshot: { issueId }, finishedAt: recordedAt });
      await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: issueId, kind: "active_run_watchdog", status: "resolved",
        outcome: "restored", ownerType: "system", returnOwnerAgentId: ownerId, cause: "fresh_continuation",
        fingerprint: `fresh-continuation:${sourceRunId}`, nextAction: "Continue from the last saved work.", resolvedAt: recordedAt,
        evidence: { runId: sourceRunId, executionReconciliation: { runId: sourceRunId }, continuationDelivery: "pending",
          freshContinuation: { schema: FRESH_CONTINUATION_SCHEMA, recordedAt: recordedAt.toISOString() } } });
    }
    return { companyId, workerId, reviewerId, issueId };
  }

  /** The worker's native run reports verified Done; the finalizer starts the review stage. */
  async function finishWorkerRun(task: Awaited<ReturnType<typeof seedTask>>) {
    const { companyId, workerId: agentId, issueId } = task;
    const runId = randomUUID(), contractId = randomUUID(), sessionId = randomUUID(), runnerId = randomUUID();
    const contractSha256 = `contract-${runId}`;
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId, status: "running",
      runtimeMode: "native", contextSnapshot: { issueId } });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    await db.insert(completionContracts).values({ id: contractId, companyId, issueId, revision: 1,
      schemaVersion: "paperclip.completion-contract.v1", policyVersion: "test", risk: "standard",
      completionAuthority: "server_arbiter", incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "standalone-v1", objective: "Add retention", criteria: [{ id: "objective", requirement: "Add retention" }] },
      canonicalSha256: contractSha256, createdByActorType: "system", createdByActorId: "test" });
    await db.update(heartbeatRuns).set({ completionContractId: contractId, completionContractSha256: contractSha256,
      nativeSessionId: sessionId, runnerInstanceId: runnerId }).where(eq(heartbeatRuns.id, runId));
    const [verified] = await db.insert(issueWorkProducts).values({ companyId, issueId, type: "artifact", provider: "test",
      title: "CI", status: "completed", reviewState: "approved" }).returning();
    const evidenceRef = `work_product:${verified!.id}`;
    const result = { ...CONTROL_PLANE_CONFORMANCE_RESULT,
      completionClaim: { ...CONTROL_PLANE_CONFORMANCE_RESULT.completionClaim,
        criteria: [{ criterionId: "objective", status: "satisfied", evidenceRefs: [evidenceRef] }] },
      evidence: [{ kind: "work_product", ref: evidenceRef }],
      verification: [{ commandOrCheck: "CI", status: "passed", artifactRef: evidenceRef }] } as PrpStructuredRunResult;
    const identity = { companyId, agentId, issueId, runId };
    const port = new PaperclipControlPlanePort(db, { ...identity, sessionId, completionContractId: contractId,
      completionContractSha256: contractSha256, sourceInstanceId: runnerId, controlPlaneSourceInstanceId: randomUUID() });
    await port.openRun({ identity: { ...identity, sessionId }, backendKind: "mock", sourceInstanceId: runnerId });
    await port.completeRun({ result, terminal: CONTROL_PLANE_CONFORMANCE_TERMINAL, callerResultId: randomUUID() });
    await finalizeNativeRun({ db, runId, workspaceFinalizeStatus: "succeeded" });
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
    return runId;
  }

  async function reviewerWork(task: { companyId: string; reviewerId: string }) {
    const wakes = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, task.companyId), eq(agentWakeupRequests.agentId, task.reviewerId)));
    const runs = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, task.companyId), eq(heartbeatRuns.agentId, task.reviewerId)));
    return { wakes, runs };
  }

  async function reviewAttention(issueId: string) {
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    return (await issueService(db).listReviewAttention(issue!.companyId, [issue!])).get(issueId);
  }

  it("starts the reviewer's stage run although the former executor's fresh continuation is still pending", async () => {
    const task = await seedTask({ continuationOwner: "worker" });
    await finishWorkerRun(task);
    const [handedOff] = await db.select().from(issues).where(eq(issues.id, task.issueId));
    expect(handedOff).toMatchObject({ status: "in_review", assigneeAgentId: task.reviewerId });

    await heartbeat.dispatchPendingNativeStatusWakeups({ companyId: task.companyId });

    const { wakes, runs } = await reviewerWork(task);
    expect(wakes.filter(wake => wake.reason === "issue_continuation_pending")).toEqual([]);
    expect(runs).toEqual([expect.objectContaining({
      contextSnapshot: expect.objectContaining({ wakeReason: "execution_review_requested", issueId: task.issueId }) })]);
    expect(wakes.find(wake => wake.requestedByActorId === "native-status-committer"))
      .toMatchObject({ reason: "execution_review_requested", status: "coalesced", runId: runs[0]!.id });
    expect(await reviewAttention(task.issueId)).toMatchObject({ state: "covered",
      paths: expect.arrayContaining([expect.objectContaining({ kind: "active_run", responder: "Code Reviewer" })]) });
    await heartbeat.drainActiveRunExecutions();
  });

  it("re-dispatches a stage participant left without a run or wake, once per sweep cycle", async () => {
    const task = await seedTask({ continuationOwner: "worker" });
    await finishWorkerRun(task);
    // The stage wake was lost: no queued wake and no reviewer run remain.
    await db.delete(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, task.companyId), eq(agentWakeupRequests.agentId, task.reviewerId)));
    await db.update(issues).set({ updatedAt: new Date(Date.now() - 30 * 60_000) }).where(eq(issues.id, task.issueId));

    expect(await reviewAttention(task.issueId)).toMatchObject({
      state: "stalled",
      paths: [expect.objectContaining({ kind: "execution_participant", responder: "Code Reviewer" })],
    });

    const first = await heartbeat.reconcileStrandedAssignedIssues({ companyId: task.companyId, issueId: task.issueId });
    expect(first).toMatchObject({ reviewParticipantRequeued: 1, issueIds: [task.issueId] });
    const afterFirst = await reviewerWork(task);
    expect(afterFirst.wakes.filter(wake => wake.status === "skipped")).toEqual([]);
    expect(afterFirst.runs).toHaveLength(1);
    expect(await reviewAttention(task.issueId)).toMatchObject({ state: "covered" });

    // Debounce: the participant's live run covers the stage on the next sweep.
    const second = await heartbeat.reconcileStrandedAssignedIssues({ companyId: task.companyId, issueId: task.issueId });
    expect(second.reviewParticipantRequeued).toBe(0);
    expect((await reviewerWork(task)).runs).toHaveLength(1);
    await heartbeat.drainActiveRunExecutions();
  });

  it("still coalesces the participant's own system wake into its own pending continuation", async () => {
    const task = await seedTask({ continuationOwner: "reviewer" });
    await finishWorkerRun(task);

    await heartbeat.dispatchPendingNativeStatusWakeups({ companyId: task.companyId });

    const { wakes, runs } = await reviewerWork(task);
    expect(runs.filter(run => run.status !== "failed")).toEqual([]);
    expect(wakes).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: "issue_continuation_pending", status: "skipped" })]));
  });
});
