import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueRelations,
  issues,
  type Db,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { ensureFreshContinuation } from "../services/fresh-continuation-fallback.js";
import { deliverReconciledExecutions } from "../services/execution-recovery-resolution.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { heartbeatService } from "../services/heartbeat.js";
import { admitExplicitNativeContinuation } from "../services/explicit-native-continuation.js";
import {
  confirmUnidentifiedLocalRunnerStopped,
  hasNativeLocalProcessStop,
} from "../services/native-local-process-stop.js";
import { requestTaskRetry } from "../services/task-retry.js";
import { liftInterruptionBlock, restoreBlockedPendingStageForAdmittedRun } from "../services/interruption-block-release.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

suite("review stage recovery and legacy reconciliation deadlocks", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";
  let engineerId = "";
  let reviewerId = "";
  let flowAgentId = "";
  let userId = "";

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-review-recovery-");
    db = createDb(temporary.connectionString);
    companyId = randomUUID();
    engineerId = randomUUID();
    reviewerId = randomUUID();
    flowAgentId = randomUUID();
    userId = randomUUID();

    await db.insert(authUsers).values({
      id: userId,
      name: "Board",
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "REV",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: userId,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "admin",
    });
    await db.insert(agents).values([
      {
        id: engineerId,
        companyId,
        name: "Engineer",
        role: "engineer",
        status: "idle",
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
        permissions: {},
      },
      {
        id: reviewerId,
        companyId,
        name: "Code Reviewer",
        role: "qa",
        status: "idle",
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
        permissions: {},
      },
      {
        id: flowAgentId,
        companyId,
        name: "Coordinator",
        role: "cto",
        status: "idle",
        adapterType: "claude_local",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
        permissions: {},
      },
    ]);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  function makeApp() {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = {
        type: "board",
        userId,
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "admin", status: "active" }],
        isInstanceAdmin: false,
        source: "session",
      };
      next();
    });
    server.use("/api", issueRoutes(db, {} as any));
    server.use(errorHandler);
    return server;
  }

  function reviewPolicy() {
    return normalizeIssueExecutionPolicy({
      stages: [
        { type: "review", participants: [{ type: "agent", agentId: reviewerId }] },
        { type: "approval", participants: [{ type: "user", userId }] },
      ],
    })!;
  }

  async function occupyAgentSlot(targetAgentId: string) {
    const [blocker] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: targetAgentId,
      status: "running",
      startedAt: new Date(),
      contextSnapshot: {},
    }).returning({ id: heartbeatRuns.id });
    return async () => {
      await db.update(heartbeatRuns)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(heartbeatRuns.id, blocker!.id));
    };
  }

  async function seedHeldIssue(options: {
    status: "in_review" | "in_progress" | "todo" | "blocked";
    assigneeAgentId: string;
    runAgentId?: string;
    runStatus: "failed" | "cancelled";
    errorCode: string | null;
    error: string;
    withActiveReviewStage?: boolean;
    resultJson?: Record<string, unknown>;
    finishedAgoMs?: number;
    holdStatus?: "active" | "settled_blocked";
    holdExtraEvidence?: Record<string, unknown>;
  }) {
    const policy = options.withActiveReviewStage ? reviewPolicy() : null;
    const executionState = policy
      ? {
          status: "pending",
          currentStageId: policy.stages[0].id,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: reviewerId, userId: null },
          returnAssignee: { type: "agent", agentId: engineerId, userId: null },
          reviewRequest: null,
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        }
      : null;

    const [issue] = await db.insert(issues).values({
      companyId,
      title: `Review recovery test ${randomUUID().slice(0, 8)}`,
      status: options.status,
      assigneeAgentId: options.assigneeAgentId,
      assigneeUserId: null,
      executionPolicy: policy as Record<string, unknown> | null,
      executionState,
    }).returning();

    const finishedAt = new Date(Date.now() - (options.finishedAgoMs ?? 60_000));
    const startedAt = new Date(finishedAt.getTime() - 30_000);
    const runAgentId = options.runAgentId ?? options.assigneeAgentId;
    const [run] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: runAgentId,
      issueId: issue!.id,
      runtimeMode: "legacy",
      status: options.runStatus,
      errorCode: options.errorCode,
      error: options.error,
      startedAt,
      finishedAt,
      processPid: null,
      processGroupId: null,
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
      resultJson: options.resultJson ?? {},
      contextSnapshot: { issueId: issue!.id, taskId: issue!.id },
    }).returning();

    const settledBlocked = (options.holdStatus ?? "settled_blocked") === "settled_blocked";
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: issue!.id,
      kind: "active_run_watchdog",
      status: settledBlocked ? "resolved" : "active",
      outcome: settledBlocked ? "blocked" : null,
      ownerType: "board",
      returnOwnerAgentId: runAgentId,
      cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${run!.id}`,
      nextAction: "Inspect the stopped run.",
      resolvedAt: settledBlocked ? finishedAt : null,
      evidence: {
        runId: run!.id,
        originalFailureCode: options.errorCode,
        ...(settledBlocked
          ? {
              automaticRecovery: {
                policy: "preserve_without_replay_v1",
                runId: run!.id,
                replay: "blocked",
                actionOutcome: "unknown",
                recordedAt: finishedAt.toISOString(),
              },
            }
          : {}),
        ...(options.holdExtraEvidence ?? {}),
      },
    }).returning();

    return { issue: issue!, run: run!, action: action! };
  }

  it("auto-continues an active agent review stage after controller lease loss and delivers the review run", async () => {
    const f = await seedHeldIssue({
      status: "in_review",
      assigneeAgentId: reviewerId,
      runStatus: "failed",
      errorCode: "controller_lease_lost",
      error: "Legacy controller lease lost (renewal_rejected)",
      withActiveReviewStage: true,
      resultJson: {
        cancellation: {
          source: "controller_lease",
          expected: false,
          initiator: { type: "system" },
          reason: "Legacy controller lease lost (renewal_rejected)",
          recordedAt: new Date(Date.now() - 60_000).toISOString(),
        },
      },
    });

    const decided = await ensureFreshContinuation(db, {
      companyId,
      runId: f.run.id,
      trigger: "recovery_refused",
    });
    expect(decided).toMatchObject({ kind: "continued", delivery: "recorded" });
    expect(await getExecutionBlocker(db, companyId, f.issue.id)).toBeNull();

    const releaseSlot = await occupyAgentSlot(reviewerId);
    try {
      await deliverReconciledExecutions(db, heartbeatService(db).wakeup);
    } finally {
      await releaseSlot();
    }

    const successors = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, f.run.id));
    expect(successors).toHaveLength(1);
    expect(successors[0]).toMatchObject({
      agentId: reviewerId,
      status: "queued",
      contextSnapshot: expect.objectContaining({
        issueId: f.issue.id,
        forceFreshSession: true,
        previousRunId: f.run.id,
      }),
    });
  }, 60_000);

  it("still holds a plain in_review task without an active agent review stage", async () => {
    const f = await seedHeldIssue({
      status: "in_review",
      assigneeAgentId: engineerId,
      runStatus: "failed",
      errorCode: "controller_lease_lost",
      error: "Legacy controller lease lost (renewal_rejected)",
      withActiveReviewStage: false,
    });

    const decided = await ensureFreshContinuation(db, {
      companyId,
      runId: f.run.id,
      trigger: "recovery_refused",
    });
    expect(decided).toEqual({ kind: "person_owned", reason: "in_review" });
  }, 60_000);

  it("unblocks an operator-cancelled review stage on an explicit agent comment wake while still respecting unsolicited sweeps", async () => {
    const f = await seedHeldIssue({
      status: "in_review",
      assigneeAgentId: reviewerId,
      runStatus: "cancelled",
      errorCode: "cancelled",
      error: "Cancelled by a board operator",
      withActiveReviewStage: true,
      resultJson: {
        cancelledByActorType: "user",
        cancelledByUserId: userId,
        cancellation: {
          source: "operator",
          expected: true,
          initiator: { type: "user", id: userId },
          reason: "Cancelled by a board operator",
          recordedAt: new Date(Date.now() - 60_000).toISOString(),
        },
      },
    });

    // Unsolicited background sweep still respects operator Stop.
    expect(
      await ensureFreshContinuation(db, {
        companyId,
        runId: f.run.id,
        trigger: "held_recovery",
      }),
    ).toMatchObject({ kind: "person_owned" });

    // An explicit agent comment wake (e.g. a flow sweep nudge) settles the
    // legacy reconciliation hold and schedules a fresh review run.
    const [comment] = await db.insert(issueComments).values({
      companyId,
      issueId: f.issue.id,
      authorType: "agent",
      authorAgentId: flowAgentId,
      body: "Please complete the pending code review.",
    }).returning();

    const heartbeat = heartbeatService(db);
    await heartbeat.wakeup(reviewerId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId: f.issue.id, commentId: comment!.id, mutation: "comment" },
      requestedByActorType: "agent",
      requestedByActorId: flowAgentId,
      contextSnapshot: {
        issueId: f.issue.id,
        taskId: f.issue.id,
        commentId: comment!.id,
        wakeCommentId: comment!.id,
        wakeReason: "issue_commented",
        source: "issue.comment",
      },
    });

    expect(await getExecutionBlocker(db, companyId, f.issue.id)).toBeNull();
    const releaseSlot = await occupyAgentSlot(reviewerId);
    try {
      await deliverReconciledExecutions(db, heartbeat.wakeup);
    } finally {
      await releaseSlot();
    }
    const successors = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, f.run.id));
    expect(successors).toHaveLength(1);
    expect(successors[0]!.agentId).toBe(reviewerId);
  }, 60_000);

  it("restores status to in_review when continuing a review stage that recovery had projected to blocked", async () => {
    const f = await seedHeldIssue({
      status: "blocked",
      assigneeAgentId: reviewerId,
      runStatus: "cancelled",
      errorCode: "cancelled",
      error: "Cancelled by a board operator",
      withActiveReviewStage: true,
      resultJson: {
        cancellation: {
          source: "operator",
          expected: true,
          initiator: { type: "user", id: userId },
          reason: "Cancelled by a board operator",
          recordedAt: new Date(Date.now() - 60_000).toISOString(),
        },
      },
    });

    await db.update(issueRecoveryActions)
      .set({
        evidence: {
          ...f.action.evidence,
          legacyCancellationBlock: {
            runId: f.run.id,
            statusVersion: f.issue.statusVersion,
            previousStatus: "in_review",
          },
        },
      })
      .where(eq(issueRecoveryActions.id, f.action.id));

    const decided = await ensureFreshContinuation(db, {
      companyId,
      runId: f.run.id,
      trigger: "continuation_wake",
      explicitWake: true,
    });
    expect(decided).toMatchObject({ kind: "continued" });

    const [updated] = await db.select().from(issues).where(eq(issues.id, f.issue.id));
    expect(updated!.status).toBe("in_review");
  }, 60_000);

  it("wakes an older retryable failed issue on explicit assignment/comment wake while still holding auth failures", async () => {
    const retryable = await seedHeldIssue({
      status: "in_progress",
      assigneeAgentId: engineerId,
      runStatus: "failed",
      errorCode: "adapter_failed",
      error: "Provider exited unexpectedly",
      finishedAgoMs: 3 * 24 * 60 * 60_000,
    });
    const heartbeat = heartbeatService(db);
    await heartbeat.wakeup(engineerId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId: retryable.issue.id, mutation: "update" },
      requestedByActorType: "user",
      requestedByActorId: userId,
      contextSnapshot: { issueId: retryable.issue.id, taskId: retryable.issue.id, source: "issue.update" },
    });
    expect(await getExecutionBlocker(db, companyId, retryable.issue.id)).toBeNull();
    const releaseSlot = await occupyAgentSlot(engineerId);
    try {
      await deliverReconciledExecutions(db, heartbeat.wakeup);
    } finally {
      await releaseSlot();
    }
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, retryable.run.id))).toHaveLength(1);

    const authBlocked = await seedHeldIssue({
      status: "in_progress",
      assigneeAgentId: engineerId,
      runStatus: "failed",
      errorCode: "claude_auth_required",
      error: "Authentication expired",
    });
    expect(
      await ensureFreshContinuation(db, {
        companyId,
        runId: authBlocked.run.id,
        trigger: "continuation_wake",
        explicitWake: true,
      }),
    ).toEqual({ kind: "person_owned", reason: "claude_auth_required" });
  }, 60_000);

  it("admits user comment continuation on a terminal legacy run without local PID instead of process_identity_missing", async () => {
    const f = await seedHeldIssue({
      status: "in_review",
      assigneeAgentId: reviewerId,
      runStatus: "cancelled",
      errorCode: "cancelled",
      error: "Cancelled by a board operator",
      withActiveReviewStage: true,
      resultJson: {
        cancelledByActorType: "user",
        cancelledByUserId: userId,
        cancellation: {
          source: "operator",
          expected: true,
          initiator: { type: "user", id: userId },
          reason: "Cancelled by a board operator",
          recordedAt: new Date(Date.now() - 60_000).toISOString(),
        },
      },
    });
    const [comment] = await db.insert(issueComments).values({
      companyId,
      issueId: f.issue.id,
      authorType: "user",
      authorUserId: userId,
      body: "Please resume the review.",
    }).returning();

    const blocked: string[] = [];
    const admitted = await db.transaction(async (tx) => {
      await tx.select().from(issues).where(eq(issues.id, f.issue.id)).for("update");
      return admitExplicitNativeContinuation({
        db: tx as unknown as typeof db,
        companyId,
        issueId: f.issue.id,
        agentId: reviewerId,
        actorType: "user",
        actorId: userId,
        reason: "issue_commented",
        commentId: comment!.id,
        successorRunId: randomUUID(),
        dryRun: true,
        onBlocked: (reason) => blocked.push(reason),
      });
    });

    expect(blocked).toEqual([]);
    expect(admitted).toMatchObject({ previousRunId: f.run.id, commentId: comment!.id });
  }, 60_000);

  it("allows confirmUnidentifiedLocalRunnerStopped on a terminal legacy run without local PID", async () => {
    const f = await seedHeldIssue({
      status: "in_review",
      assigneeAgentId: reviewerId,
      runStatus: "cancelled",
      errorCode: "cancelled",
      error: "Cancelled by a board operator",
      withActiveReviewStage: true,
    });

    const confirmed = await confirmUnidentifiedLocalRunnerStopped(db, {
      companyId,
      issueId: f.issue.id,
      runId: f.run.id,
      actorId: userId,
    });
    expect(confirmed).toEqual({ runId: f.run.id, alreadyStopped: false });
    expect(await hasNativeLocalProcessStop(db, companyId, f.run.id)).toBe(true);
  }, 60_000);

  it("allows resolving a blocked legacy reconciliation action with sourceIssueStatus=in_review even when the stopped run belonged to the prior implementer", async () => {
    const f = await seedHeldIssue({
      status: "in_review",
      assigneeAgentId: reviewerId,
      runAgentId: engineerId,
      runStatus: "cancelled",
      errorCode: "cancelled",
      error: "Cancelled by a board operator",
      withActiveReviewStage: true,
    });

    const app = makeApp();
    const resolvePayload = {
      actionId: f.action.id,
      outcome: "restored",
      sourceIssueStatus: "in_review",
      resolutionNote: "Confirmed stopped; continue pending review stage.",
      executionReconciliation: {
        runId: f.run.id,
        providerStopped: true,
        actionOutcome: "not_performed",
        outcomeEvidence: "Verified no side effects occurred before the run stopped.",
      },
    };

    const okRes = await request(app)
      .post(`/api/issues/${f.issue.id}/recovery-actions/resolve`)
      .send(resolvePayload);
    expect(okRes.status, JSON.stringify(okRes.body)).toBe(200);
    expect(okRes.body.issue.status).toBe("in_review");
    expect(await getExecutionBlocker(db, companyId, f.issue.id)).toBeNull();

    // Passing sourceIssueStatus: "todo" when a governed stage is pending still refuses to bypass the stage.
    const f2 = await seedHeldIssue({
      status: "in_review",
      assigneeAgentId: reviewerId,
      runStatus: "cancelled",
      errorCode: "cancelled",
      error: "Cancelled by a board operator",
      withActiveReviewStage: true,
    });
    const bypassRes = await request(app)
      .post(`/api/issues/${f2.issue.id}/recovery-actions/resolve`)
      .send({
        ...resolvePayload,
        actionId: f2.action.id,
        sourceIssueStatus: "todo",
        executionReconciliation: {
          ...resolvePayload.executionReconciliation,
          runId: f2.run.id,
        },
      });
    expect(bypassRes.status).toBe(409);
    expect(bypassRes.body).toMatchObject({ details: { code: "recovery_governed_stage_pending" } });
  }, 60_000);

  it("accepts POST /retry on an active agent review stage when the latest run belonged to the prior implementer", async () => {
    const f = await seedHeldIssue({
      status: "in_review",
      assigneeAgentId: reviewerId,
      runAgentId: engineerId,
      runStatus: "cancelled",
      errorCode: "cancelled",
      error: "Cancelled by a board operator",
      withActiveReviewStage: true,
    });

    const retry = await requestTaskRetry({
      db,
      companyId,
      issueId: f.issue.id,
      actorId: userId,
      idempotencyKey: randomUUID(),
      observedRunId: f.run.id,
    });
    expect(retry).toMatchObject({ accepted: true, stale: false, observedRunId: f.run.id });
  }, 60_000);

  // A stalled-review recovery hold can leave a pending agent review/approval
  // stage `blocked`. When a retry or recovery admits the stage's participant
  // again, the issue must be `in_review` so the reviewer can decide.
  async function seedStalledReview(options: {
    stageType?: "review" | "approval";
    participant?: "reviewer" | "other_agent" | "user";
    noPendingStage?: boolean;
  } = {}) {
    const stageType = options.stageType ?? "review";
    const participant = options.participant ?? "reviewer";
    const policy = normalizeIssueExecutionPolicy({
      stages: [{
        type: stageType,
        requireReviewedSha: stageType === "review" ? true : undefined,
        participants: [participant === "user" ? { type: "user", userId }
          : { type: "agent", agentId: participant === "other_agent" ? flowAgentId : reviewerId }],
      }],
    })!;
    const stage = policy.stages[0]!;
    const executionState = options.noPendingStage ? null : {
      status: "pending",
      currentStageId: stage.id,
      currentStageIndex: 0,
      currentStageType: stageType,
      currentParticipant: participant === "user" ? { type: "user", userId, agentId: null }
        : { type: "agent", agentId: participant === "other_agent" ? flowAgentId : reviewerId, userId: null },
      returnAssignee: { type: "agent", agentId: engineerId, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    };
    const blockedAt = new Date(Date.now() - 30_000);
    const [issue] = await db.insert(issues).values({
      companyId,
      title: `Stalled review ${randomUUID().slice(0, 8)}`,
      status: "blocked",
      assigneeAgentId: reviewerId,
      executionPolicy: policy as unknown as Record<string, unknown>,
      executionState,
      lastStatusDecisionId: randomUUID(),
      blockedTransitionAt: blockedAt,
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId: reviewerId,
      issueId: issue!.id,
      runtimeMode: "legacy",
      status: "failed",
      errorCode: "adapter_failed",
      error: "Reviewer stopped before deciding",
      startedAt: new Date(blockedAt.getTime() - 60_000),
      finishedAt: new Date(blockedAt.getTime() - 1_000),
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
      resultJson: {},
      contextSnapshot: { issueId: issue!.id, taskId: issue!.id },
    }).returning();
    const [hold] = await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: issue!.id,
      kind: "stranded_assigned_issue",
      status: "escalated",
      ownerType: "board",
      returnOwnerAgentId: reviewerId,
      cause: "execution_review_participant_recovery",
      fingerprint: `stalled-review:${issue!.id}`,
      nextAction: "The reviewer did not finish the review. Choose a reviewer, or press Retry to ask the same reviewer again.",
      evidence: { runId: run!.id },
    }).returning();
    await db.insert(activityLog).values({
      companyId, actorType: "system", actorId: "recovery", action: "issue.updated", entityType: "issue",
      entityId: issue!.id, createdAt: blockedAt,
      details: { status: "blocked", previousStatus: "in_review", source: "execution_review_participant_recovery" },
    });
    return { issue: issue!, run: run!, hold: hold!, stage };
  }

  async function readIssue(issueId: string) {
    return (await db.select().from(issues).where(eq(issues.id, issueId)))[0]!;
  }

  async function restoreActivity(issueId: string) {
    return db.select().from(activityLog).where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, "issue.updated"),
      eq(activityLog.actorId, "task-recovery")));
  }

  it.each(["review", "approval"] as const)(
    "restores a stalled pending agent %s stage to in_review when the Board retries its reviewer", async stageType => {
      const f = await seedStalledReview({ stageType });
      const receipt = await requestTaskRetry({ db, companyId, issueId: f.issue.id, actorId: userId,
        idempotencyKey: randomUUID(), observedRunId: f.run.id });
      expect(receipt).toMatchObject({ accepted: true });
      const releaseSlot = await occupyAgentSlot(reviewerId);
      try {
        await heartbeatService(db).resumeTaskRetry(companyId, receipt.requestId!);
      } finally {
        await releaseSlot();
      }
      const [queued] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId),
        eq(heartbeatRuns.agentId, reviewerId), eq(heartbeatRuns.issueId, f.issue.id), eq(heartbeatRuns.status, "queued")));
      expect(queued).toBeDefined();
      const restored = await readIssue(f.issue.id);
      expect(restored).toMatchObject({ status: "in_review", blockedTransitionAt: null, blockedOwnerNotifiedAt: null });
      expect(restored.statusVersion).toBeGreaterThan(f.issue.statusVersion);
      expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.hold.id)))[0])
        .toMatchObject({ status: "resolved", outcome: "restored", resolutionNote: "review_stage_recovery_retry_restored" });
      const [activity] = await restoreActivity(f.issue.id);
      expect(activity?.details).toMatchObject({ status: "in_review", previousStatus: "blocked",
        reasonCode: "review_stage_recovery_retry_restored", stageId: f.stage.id, stageType,
        successorRunId: queued!.id, taskRetryRequestId: receipt.requestId });
    }, 60_000);

  it.each(["no_pending_stage", "open_dependency", "declared_unblock", "person_block", "other_agent_stage", "human_stage"] as const)(
    "keeps a recovery-held blocked issue blocked when a retry run is admitted: %s", async scenario => {
      const f = await seedStalledReview({
        noPendingStage: scenario === "no_pending_stage",
        participant: scenario === "other_agent_stage" ? "other_agent" : scenario === "human_stage" ? "user" : "reviewer",
        stageType: scenario === "human_stage" ? "approval" : "review",
      });
      if (scenario === "open_dependency") {
        const [blocker] = await db.insert(issues).values({ companyId, title: "Dependency", status: "todo" }).returning();
        await db.insert(issueRelations).values({ companyId, issueId: blocker!.id, relatedIssueId: f.issue.id, type: "blocks" });
      }
      if (scenario === "declared_unblock") await db.update(issues)
        .set({ unblockDescriptor: { owner: { userId }, action: "Provide the key" } }).where(eq(issues.id, f.issue.id));
      if (scenario === "person_block") await db.insert(activityLog).values({ companyId, actorType: "user", actorId: userId,
        action: "issue.updated", entityType: "issue", entityId: f.issue.id, createdAt: f.issue.blockedTransitionAt!,
        details: { status: "blocked", previousStatus: "in_review" } });
      const task = await readIssue(f.issue.id);
      const [successor] = await db.insert(heartbeatRuns).values({ companyId, agentId: reviewerId, issueId: f.issue.id,
        status: "queued", contextSnapshot: { issueId: f.issue.id, wakeReason: "task_retry" } }).returning();
      const publication = await db.transaction(async tx => restoreBlockedPendingStageForAdmittedRun(tx as unknown as Db, {
        task, agentId: reviewerId, successorRunId: successor!.id, source: "test" }));
      expect(publication).toBeNull();
      expect((await readIssue(f.issue.id)).status).toBe("blocked");
      expect((await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, f.hold.id)))[0]!.status)
        .toBe("escalated");
      expect(await restoreActivity(f.issue.id)).toHaveLength(0);
    }, 60_000);

  it("restores a pending agent review stage to in_review, not todo, when its own failure block is lifted", async () => {
    for (const withStage of [true, false]) {
      const f = await seedStalledReview({ noPendingStage: !withStage });
      await db.update(issues).set({ lastStatusDecisionId: null }).where(eq(issues.id, f.issue.id));
      const task = await readIssue(f.issue.id);
      const [successor] = await db.insert(heartbeatRuns).values({ companyId, agentId: reviewerId, issueId: f.issue.id,
        status: "queued", contextSnapshot: { issueId: f.issue.id } }).returning();
      await liftInterruptionBlock(db, task, [f.hold], [f.run], successor!.id);
      const lifted = await readIssue(f.issue.id);
      expect(lifted.status, `withStage=${withStage}`).toBe(withStage ? "in_review" : "todo");
      const [activity] = await restoreActivity(f.issue.id);
      expect(activity?.details).toMatchObject(withStage
        ? { status: "in_review", reasonCode: "review_stage_recovery_retry_restored", stageId: f.stage.id, stageType: "review" }
        : { status: "todo", reason: "continuation_queued" });
    }
  }, 60_000);

  it("restores in_review when an already queued retry run claims a still-blocked pending review stage", async () => {
    const f = await seedStalledReview();
    // Earlier cases leave reviewer runs behind; free the reviewer's single run slot.
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(and(
      eq(heartbeatRuns.agentId, reviewerId), inArray(heartbeatRuns.status, ["queued", "running"])));
    const [queued] = await db.insert(heartbeatRuns).values({ companyId, agentId: reviewerId, issueId: f.issue.id,
      status: "queued", invocationSource: "on_demand",
      contextSnapshot: { issueId: f.issue.id, taskId: f.issue.id, wakeReason: "task_retry" } }).returning();
    const deps = createHeartbeatQueueTestDependencies(db);
    const [reviewer] = await db.select().from(agents).where(eq(agents.id, reviewerId));
    deps.getAgent.mockResolvedValue(reviewer!);
    const claimed = await createHeartbeatQueue(db, deps).claimQueuedRun(queued!);
    expect(claimed).toMatchObject({ id: queued!.id, status: "running" });
    expect(await readIssue(f.issue.id)).toMatchObject({ status: "in_review", executionRunId: queued!.id });
    const [activity] = await restoreActivity(f.issue.id);
    expect(activity?.details).toMatchObject({ status: "in_review", source: "claim_queued_recovery_retry",
      reasonCode: "review_stage_recovery_retry_restored", successorRunId: queued!.id });
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, queued!.id));
  }, 60_000);
});
