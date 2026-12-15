import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, companyMemberships, createDb, heartbeatRuns, issueThreadInteractions, issues } from "@paperclipai/db";
import { classifyContinuationFailure, recoveryService } from "../services/recovery/service.js";
import { buildStrandedRecoveryEscalationNotice } from "../services/recovery/stranded-notice.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) {
  console.warn(`Skipping self-resolved interaction recovery tests: ${recoveryPostgresSupport.reason}`);
}

const INTERACTION_RECOVERY_SOURCE = "issue.interaction_continuation_recovery";

describe("a run refused as a native_interaction_self_approval", () => {
  const refusedRun = {
    id: "run-1", status: "failed", errorCode: "native_interaction_self_approval", error: "refused",
    retryOfRunId: null, scheduledRetryReason: null, contextSnapshot: {}, resultJson: {},
  };

  it("is never continued automatically", () => {
    expect(classifyContinuationFailure(refusedRun as never)).toMatchObject({ kind: "non_retryable", maxAttempts: 0 });
  });

  it("tells the owner what to do instead of retrying", () => {
    const notice = buildStrandedRecoveryEscalationNotice({
      recoveryActionId: "action-1", recoveryOwner: null, retryOffered: true,
      sourceRun: { id: "run-1", status: "failed", errorCode: "native_interaction_self_approval" },
    });
    expect(notice.presentation).toMatchObject({ title: "Agent cannot use its own approval" });
    expect(notice.metadata.recoveryResponsibility).toBe("user");
  });
});

/**
 * APP-6831: an Engineer asks for a confirmation, the Code Reviewer accepts it,
 * the Engineer consumes it, and the issue then moves to the Code Reviewer for
 * its formal review stage. Stranded-work recovery must never wake the Code
 * Reviewer with that confirmation: the interaction bridge refuses a
 * confirmation to the agent that resolved it (`native_interaction_self_approval`),
 * and a response another agent already consumed is not the reviewer's to replay.
 */
describePostgres("interaction continuation recovery for self-resolved or consumed confirmations", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("interaction-self-resolved-recovery-");
    db = createDb(temporary.connectionString);
  }, 240_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  type Fixture = {
    companyId: string;
    engineerId: string;
    reviewerId: string;
    issueId: string;
    interactionId: string;
    resolvedAt: Date;
  };

  async function seed(input: {
    resolvedBy: "reviewer" | "user";
    issueStatus: "in_review" | "in_progress";
    executionStateCompleted?: boolean;
  }): Promise<Fixture> {
    const companyId = randomUUID(), engineerId = randomUUID(), reviewerId = randomUUID();
    const issueId = randomUUID(), interactionId = randomUUID();
    const issuePrefix = `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    // Well past the accept-time grace window.
    const resolvedAt = new Date(Date.now() - 30 * 60_000);
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix,
      defaultResponsibleUserId: "responsible-user", requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member" });
    const agentRow = (id: string, name: string, role: string) => ({
      id, companyId, name, role, status: "idle" as const, adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    });
    await db.insert(agents).values([
      agentRow(engineerId, "Engineer", "engineer"),
      agentRow(reviewerId, "Code Reviewer", "qa"),
    ]);
    const stageId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId, title: "Build issue under formal review", status: input.issueStatus, priority: "medium",
      assigneeAgentId: reviewerId, responsibleUserId: "responsible-user", issueNumber: 1, identifier: `${issuePrefix}-1`,
      ...(input.executionStateCompleted ? { executionState: {
        status: "completed", currentStageId: null, currentStageIndex: null, currentStageType: null,
        currentParticipant: null, returnAssignee: null, completedStageIds: [stageId],
        lastDecisionId: null, lastDecisionOutcome: null,
      } } : {}),
    });
    await db.insert(issueThreadInteractions).values({
      id: interactionId, companyId, issueId, kind: "request_confirmation", status: "accepted",
      continuationPolicy: "wake_assignee", createdByAgentId: engineerId,
      ...(input.resolvedBy === "reviewer" ? { resolvedByAgentId: reviewerId } : { resolvedByUserId: "responsible-user" }),
      resolvedAt, updatedAt: resolvedAt,
      payload: { version: 1, prompt: "native-review: ready to hand off?" },
      result: { version: 1, outcome: "accepted" },
    });
    return { companyId, engineerId, reviewerId, issueId, interactionId, resolvedAt };
  }

  async function insertRun(f: Fixture, input: {
    agentId: string;
    status: "succeeded" | "running";
    at: Date;
    context?: Record<string, unknown>;
  }) {
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: input.agentId, invocationSource: "automation", triggerDetail: "system",
      status: input.status, contextSnapshot: { issueId: f.issueId, taskId: f.issueId, ...input.context },
      createdAt: input.at, startedAt: input.at, finishedAt: input.status === "running" ? null : input.at, updatedAt: input.at,
    }).returning();
    return run!;
  }

  function interactionRecoveryWakes(enqueueWakeup: ReturnType<typeof vi.fn>) {
    return enqueueWakeup.mock.calls.filter((call) => JSON.stringify(call).includes(INTERACTION_RECOVERY_SOURCE));
  }

  it("still recovers an accepted confirmation that no agent consumed (control)", async () => {
    const f = await seed({ resolvedBy: "user", issueStatus: "in_progress" });
    await db.update(issues).set({ assigneeAgentId: f.engineerId }).where(eq(issues.id, f.issueId));
    const enqueueWakeup = vi.fn(async () => null);

    await recoveryService(db, { enqueueWakeup }).reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId });

    expect(interactionRecoveryWakes(enqueueWakeup)).toHaveLength(1);
    expect(enqueueWakeup).toHaveBeenCalledWith(f.engineerId, expect.anything());
  });

  it("never wakes the agent that resolved a confirmation with it, even before anyone consumed it", async () => {
    const f = await seed({ resolvedBy: "reviewer", issueStatus: "in_progress" });
    const enqueueWakeup = vi.fn(async () => null);

    await recoveryService(db, { enqueueWakeup }).reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId });

    expect(interactionRecoveryWakes(enqueueWakeup)).toEqual([]);
  });

  it("treats a confirmation another agent already consumed as consumed after ownership moves", async () => {
    const f = await seed({ resolvedBy: "user", issueStatus: "in_review", executionStateCompleted: true });
    // The Engineer consumed the confirmation in a batched wake (interactionIds).
    await insertRun(f, { agentId: f.engineerId, status: "succeeded", at: new Date(f.resolvedAt.getTime() + 60_000),
      context: { source: "issue.interaction.accept", interactionIds: [f.interactionId] } });
    const enqueueWakeup = vi.fn(async () => null);

    await recoveryService(db, { enqueueWakeup }).reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId });

    expect(interactionRecoveryWakes(enqueueWakeup)).toEqual([]);
  });

  it("queues no continuation when the reviewer finishes a monitored review while the sweep reads it (APP-6463)", async () => {
    const f = await seed({ resolvedBy: "reviewer", issueStatus: "in_review", executionStateCompleted: true });
    await insertRun(f, { agentId: f.engineerId, status: "succeeded", at: new Date(f.resolvedAt.getTime() + 60_000),
      context: { source: "issue.interaction.accept", interactionId: f.interactionId } });
    const reviewerRun = await insertRun(f, { agentId: f.reviewerId, status: "running", at: new Date(Date.now() - 60_000) });
    await db.update(issues).set({ executionRunId: reviewerRun.id }).where(eq(issues.id, f.issueId));
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, {
      enqueueWakeup,
      afterStrandedLatestRunRead: async (read) => {
        if (read.runId !== reviewerRun.id) return;
        // The reviewer schedules its monitor and finishes after the sweep read its run as running.
        await db.update(issues).set({ monitorNextCheckAt: new Date(Date.now() + 60 * 60_000), executionRunId: null,
          checkoutRunId: null }).where(eq(issues.id, f.issueId));
        await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
          .where(eq(heartbeatRuns.id, reviewerRun.id));
      },
    });

    const result = await recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId });

    expect(result.continuationRequeued).toBe(0);
    expect(interactionRecoveryWakes(enqueueWakeup)).toEqual([]);
  });

  it("re-reads an in_review issue with a completed stage whose latest run was still finishing", async () => {
    // A user resolved the confirmation and nobody consumed it, so only the
    // stale `running` snapshot separates this sweep from a continuation wake.
    const f = await seed({ resolvedBy: "user", issueStatus: "in_review", executionStateCompleted: true });
    const reviewerRun = await insertRun(f, { agentId: f.reviewerId, status: "running", at: new Date(Date.now() - 60_000) });
    await db.update(issues).set({ executionRunId: reviewerRun.id }).where(eq(issues.id, f.issueId));
    const enqueueWakeup = vi.fn(async () => null);
    const recovery = recoveryService(db, {
      enqueueWakeup,
      afterStrandedLatestRunRead: async (read) => {
        if (read.runId !== reviewerRun.id) return;
        await db.update(issues).set({ monitorNextCheckAt: new Date(Date.now() + 60 * 60_000), executionRunId: null,
          checkoutRunId: null }).where(eq(issues.id, f.issueId));
        await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
          .where(eq(heartbeatRuns.id, reviewerRun.id));
      },
    });

    const result = await recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId });

    expect(result.continuationRequeued).toBe(0);
    expect(enqueueWakeup).not.toHaveBeenCalled();
  });
});
