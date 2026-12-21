import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
  nativeRunFinalizations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  DEFAULT_MAX_CONSECUTIVE_DETERMINISTIC_RECOVERY_FAILURES,
  REPEATED_RECOVERY_FAILURE_CAUSE,
  REPEATED_RECOVERY_FAILURE_COMMENT_TITLE,
  detectConsecutiveDeterministicRecoveryFailure,
  normalizeRecoveryError,
  type RecoveryLoopRunSample,
} from "../services/recovery/deterministic-recovery-loop-breaker.js";
import {
  deliverReconciledExecutions,
  settleUnrecoverableExecutions,
} from "../services/execution-recovery-resolution.js";
import {
  FRESH_CONTINUATION_ACTOR,
  FRESH_CONTINUATION_SCHEMA,
  continueHeldExecutions,
  resetBacklogContinuationPacingForTests,
} from "../services/fresh-continuation-fallback.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { heartbeatService } from "../services/heartbeat.js";
import { assignedWorkSweep } from "../services/recovery/assigned-work-sweep.js";
import { deliverPendingRecoveryWakes } from "../services/recovery/legacy-workspace-rehome.js";

function sampleRun(overrides: Partial<RecoveryLoopRunSample> = {}): RecoveryLoopRunSample {
  return {
    id: randomUUID(),
    status: "failed",
    errorCode: "native_session_interrupted",
    error:
      "native_session_interrupted: native_session_recovery_failed: Kubernetes syncIn directory transfer failed (exit 43):\ntar: scripts/new-secret.sh: Cannot open: File exists",
    retryOfRunId: randomUUID(),
    scheduledRetryReason: null,
    contextSnapshot: { wakeReason: "issue_recovery_action_restored" },
    startedAt: new Date("2026-12-06T10:30:00.000Z"),
    finishedAt: new Date("2026-12-06T10:35:00.000Z"),
    createdAt: new Date("2026-12-06T10:30:00.000Z"),
    ...overrides,
  };
}

describe("deterministic recovery loop breaker (unit)", () => {
  it("normalizes per-attempt ephemeral values while preserving semantic error details", () => {
    const first = normalizeRecoveryError(
      "2026-12-06T10:27:12.345Z Pod paperclip-sbx-1a2b3c pod=paperclip-sbx-abc123 runId=c6b75450-789a-4c2d-a7bd-1e6cedd893e3 " +
        "pid=4123 attempt=1/3 after 4200ms: Kubernetes syncIn directory transfer failed (exit 43):\n" +
        "tar: scripts/new-secret.sh: Cannot open: File exists",
    );
    const second = normalizeRecoveryError(
      "2026-12-06T10:48:55.901Z Pod paperclip-sbx-9z8y7x pod=paperclip-sbx-xyz987 runId=3d11b504-a324-4f5f-a773-272fa8c8a819 " +
        "pid=9981 attempt=2/3 after 5150ms: Kubernetes syncIn directory transfer failed (exit 43):   " +
        "tar: scripts/new-secret.sh: Cannot open: File exists",
    );
    const differentFile = normalizeRecoveryError(
      "2026-12-06T10:48:55.901Z Pod paperclip-sbx-9z8y7x pod=paperclip-sbx-xyz987 runId=3d11b504-a324-4f5f-a773-272fa8c8a819 " +
        "pid=9981 attempt=2/3 after 5150ms: Kubernetes syncIn directory transfer failed (exit 43): " +
        "tar: scripts/other-file.sh: Cannot open: File exists",
    );
    const differentExit = normalizeRecoveryError(
      "2026-12-06T10:48:55.901Z Pod paperclip-sbx-9z8y7x pod=paperclip-sbx-xyz987 runId=3d11b504-a324-4f5f-a773-272fa8c8a819 " +
        "pid=9981 attempt=2/3 after 5150ms: Kubernetes syncIn directory transfer failed (exit 1): " +
        "tar: scripts/new-secret.sh: Cannot open: File exists",
    );

    expect(first).toBe(second);
    expect(first).toContain("exit 43");
    expect(first).toContain("scripts/new-secret.sh");
    expect(first).not.toBe(differentFile);
    expect(first).not.toBe(differentExit);
  });

  it("trips at 3 consecutive recovery runs with the same errorCode and normalized error", () => {
    const r1 = sampleRun({
      createdAt: new Date("2026-12-06T10:27:00.000Z"),
      error: "pod=sbx-111 Kubernetes syncIn directory transfer failed (exit 43): tar: scripts/new-secret.sh: File exists",
    });
    const r2 = sampleRun({
      createdAt: new Date("2026-12-06T10:45:00.000Z"),
      error: "pod=sbx-222 Kubernetes syncIn directory transfer failed (exit 43): tar: scripts/new-secret.sh: File exists",
    });
    const r3 = sampleRun({
      createdAt: new Date("2026-12-06T11:03:00.000Z"),
      error: "pod=sbx-333 Kubernetes syncIn directory transfer failed (exit 43): tar: scripts/new-secret.sh: File exists",
    });

    const two = detectConsecutiveDeterministicRecoveryFailure([r1, r2]);
    expect(two).toEqual({
      tripped: false,
      count: 2,
      threshold: DEFAULT_MAX_CONSECUTIVE_DETERMINISTIC_RECOVERY_FAILURES,
    });

    const three = detectConsecutiveDeterministicRecoveryFailure([r2, r3, r1]);
    expect(three).toMatchObject({
      tripped: true,
      count: 3,
      threshold: 3,
      errorCode: "native_session_interrupted",
      runIds: [r1.id, r2.id, r3.id],
      latestRunId: r3.id,
    });
  });

  it("resets the count on a different errorCode, different normalized error, success, or non-recovery run", () => {
    const baseTime = Date.parse("2026-12-06T10:00:00.000Z");
    const mk = (offsetMin: number, overrides: Partial<RecoveryLoopRunSample> = {}) =>
      sampleRun({ createdAt: new Date(baseTime + offsetMin * 60_000), ...overrides });

    // Different errorCode breaks the streak.
    expect(
      detectConsecutiveDeterministicRecoveryFailure([
        mk(1),
        mk(2),
        mk(3, { errorCode: "native_workspace_sync_out_retry_exhausted" }),
      ]),
    ).toMatchObject({ tripped: false, count: 1 });

    // Different normalized error breaks the streak.
    expect(
      detectConsecutiveDeterministicRecoveryFailure([
        mk(1, { error: "tar: scripts/a.sh: Cannot open: File exists" }),
        mk(2, { error: "tar: scripts/a.sh: Cannot open: File exists" }),
        mk(3, { error: "tar: scripts/b.sh: Cannot open: File exists" }),
      ]),
    ).toMatchObject({ tripped: false, count: 1 });

    // A succeeded run breaks the streak.
    expect(
      detectConsecutiveDeterministicRecoveryFailure([
        mk(1),
        mk(2),
        mk(3, { status: "succeeded", errorCode: null, error: null }),
        mk(4),
        mk(5),
      ]),
    ).toMatchObject({ tripped: false, count: 2 });

    // A non-recovery run (e.g. user Retry) breaks the streak.
    expect(
      detectConsecutiveDeterministicRecoveryFailure([
        mk(1),
        mk(2),
        mk(3, { retryOfRunId: null, contextSnapshot: { wakeReason: "task_retry" } }),
        mk(4),
        mk(5),
      ]),
    ).toMatchObject({ tripped: false, count: 2 });

    // Synthetic dispatch-refusal cancellations are neutral and do not reset a streak.
    const r1 = mk(1);
    const r2 = mk(2);
    const refusal = mk(3, {
      status: "cancelled",
      startedAt: null,
      errorCode: "execution_reconciliation_required",
      error: "execution_reconciliation_required",
    });
    const r3 = mk(4);
    expect(detectConsecutiveDeterministicRecoveryFailure([r1, r2, refusal, r3])).toMatchObject({
      tripped: true,
      count: 3,
      runIds: [r1.id, r2.id, r3.id],
    });
  });
});

const support = await getEmbeddedPostgresTestSupport();
const dbSuite = support.supported ? describe : describe.skip;

dbSuite("deterministic recovery loop breaker (DB integration)", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";
  let agentId = "";
  let userId = "";

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-recovery-loop-breaker-");
    db = createDb(temporary.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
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
      issuePrefix: "RLB",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: userId,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Builder",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
      permissions: {},
    });
  }, 60_000);

  afterEach(async () => {
    resetBacklogContinuationPacingForTests(db);
    await heartbeatService(db).drainActiveRunExecutions();
    await db.execute(
      sql`truncate table issue_recovery_actions, native_run_finalizations, issue_comments, activity_log, agent_wakeup_requests, heartbeat_runs, issues cascade`,
    );
  });

  afterAll(async () => {
    await db?.$client.end();
    await temporary?.cleanup();
  });

  async function occupyAgentSlot() {
    const [other] = await db
      .insert(issues)
      .values({ companyId, title: "Busy slot", status: "in_progress", assigneeAgentId: agentId })
      .returning();
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      issueId: other!.id,
      status: "running",
      contextSnapshot: { issueId: other!.id },
    });
  }

  async function seedNativeFailedRun(input: {
    issueId: string;
    createdAt: Date;
    wakeReason: string;
    errorCode: string;
    error: string;
    status?: "failed" | "succeeded";
    retryOfRunId?: string | null;
    withActiveHold?: boolean;
    holdCause?: string;
  }) {
    const runId = randomUUID();
    const finishedAt = new Date(input.createdAt.getTime() + 60_000);
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: input.wakeReason === "issue_assigned" ? "assignment" : "automation",
      issueId: input.issueId,
      nativeIssueId: input.issueId,
      runtimeMode: "native",
      status: input.status ?? "failed",
      errorCode: input.status === "succeeded" ? null : input.errorCode,
      error: input.status === "succeeded" ? null : input.error,
      retryOfRunId: input.retryOfRunId ?? null,
      startedAt: input.createdAt,
      finishedAt,
      createdAt: input.createdAt,
      responsibleUserId: userId,
      nativePhase: input.status === "succeeded" ? "committed" : "terminal_failure",
      contextSnapshot: {
        issueId: input.issueId,
        taskId: input.issueId,
        wakeReason: input.wakeReason,
        ...(input.retryOfRunId ? { previousRunId: input.retryOfRunId, retryOfRunId: input.retryOfRunId } : {}),
      },
    });
    if (input.status !== "succeeded") {
      await db.insert(nativeRunFinalizations).values({
        runId,
        companyId,
        issueId: input.issueId,
        phase: "terminal_failure",
        recoveryState: "blocked",
        failureCode: input.holdCause ?? input.errorCode,
        leaseOwner: null,
      });
    }
    let actionId: string | null = null;
    if (input.withActiveHold) {
      const [action] = await db
        .insert(issueRecoveryActions)
        .values({
          companyId,
          sourceIssueId: input.issueId,
          kind: "active_run_watchdog",
          status: "active",
          ownerType: "board",
          returnOwnerAgentId: agentId,
          cause: input.holdCause ?? "native_session_interrupted",
          fingerprint: `native-interruption:${runId}`,
          nextAction: "Recovery pending.",
          maxAttempts: 3,
          createdAt: finishedAt,
          evidence: {
            runId,
            originalFailureCode: input.errorCode,
            nativeFailureBlock: { runId, statusVersion: 1 },
          },
        })
        .returning();
      actionId = action!.id;
    }
    return { runId, actionId, finishedAt };
  }

  it("stops re-waking after 3 consecutive recovery runs with the same deterministic error, blocks the issue with a comment, and keeps the owner", async () => {
    const issueId = randomUUID();
    const base = Date.now() - 20 * 60_000;
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Smoke test syncIn failure",
      status: "in_progress",
      assigneeAgentId: agentId,
      statusVersion: 1,
    });

    // Initial assignment run fails first, followed by 3 consecutive recovery runs with the same error.
    const initial = await seedNativeFailedRun({
      issueId,
      createdAt: new Date(base),
      wakeReason: "issue_assigned",
      errorCode: "native_session_interrupted",
      error: "pod=sbx-000 Kubernetes syncIn directory transfer failed (exit 43): tar: scripts/new-secret.sh: Cannot open: File exists",
    });
    const rec1 = await seedNativeFailedRun({
      issueId,
      createdAt: new Date(base + 3 * 60_000),
      wakeReason: "issue_recovery_action_restored",
      retryOfRunId: initial.runId,
      errorCode: "native_session_interrupted",
      error: "pod=sbx-111 Kubernetes syncIn directory transfer failed (exit 43): tar: scripts/new-secret.sh: Cannot open: File exists",
    });
    const rec2 = await seedNativeFailedRun({
      issueId,
      createdAt: new Date(base + 6 * 60_000),
      wakeReason: "issue_recovery_action_restored",
      retryOfRunId: rec1.runId,
      errorCode: "native_session_interrupted",
      error: "pod=sbx-222 Kubernetes syncIn directory transfer failed (exit 43): tar: scripts/new-secret.sh: Cannot open: File exists",
    });
    const rec3 = await seedNativeFailedRun({
      issueId,
      createdAt: new Date(base + 9 * 60_000),
      wakeReason: "issue_recovery_action_restored",
      retryOfRunId: rec2.runId,
      errorCode: "native_session_interrupted",
      error: "pod=sbx-333 Kubernetes syncIn directory transfer failed (exit 43): tar: scripts/new-secret.sh: Cannot open: File exists",
      withActiveHold: true,
    });

    await occupyAgentSlot();
    const heartbeat = heartbeatService(db);
    await settleUnrecoverableExecutions(db);
    await deliverReconciledExecutions(db, heartbeat.wakeup);

    // No 4th recovery run was created.
    const runsForIssue = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.issueId, issueId)));
    expect(runsForIssue).toHaveLength(4);

    // Issue is blocked and still assigned to its original owner.
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(updatedIssue).toMatchObject({
      status: "blocked",
      assigneeAgentId: agentId,
      executionRunId: null,
      checkoutRunId: null,
    });

    // Exactly one system comment names the repeating error and all 3 failing recovery run IDs.
    const comments = await db
      .select()
      .from(issueComments)
      .where(and(eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId)));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.authorType).toBe("system");
    expect(comments[0]!.presentation).toMatchObject({
      kind: "system_notice",
      title: REPEATED_RECOVERY_FAILURE_COMMENT_TITLE,
    });
    expect(comments[0]!.body).toContain("native_session_interrupted");
    expect(comments[0]!.body).toContain("tar: scripts/new-secret.sh: Cannot open: File exists");
    expect(comments[0]!.body).toContain(rec1.runId);
    expect(comments[0]!.body).toContain(rec2.runId);
    expect(comments[0]!.body).toContain(rec3.runId);

    // Active board recovery action prevents assigned-work sweep from re-waking,
    // while leaving executionBlocker clear so a human Retry is not blocked.
    const activeActions = await db
      .select()
      .from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.sourceIssueId, issueId), eq(issueRecoveryActions.status, "active")));
    expect(activeActions).toHaveLength(1);
    expect(activeActions[0]).toMatchObject({
      cause: REPEATED_RECOVERY_FAILURE_CAUSE,
      ownerType: "board",
      returnOwnerAgentId: agentId,
    });
    expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();

    // Repeated recovery passes and assigned-work sweep neither re-wake nor duplicate the comment.
    const sweepWake = vi.fn(async () => ({ id: randomUUID() }));
    const sweep = assignedWorkSweep(db, { enqueueWakeup: sweepWake });
    const sweepResult = await sweep.checkIssue({ companyId, issueId });
    expect(sweepResult?.verdict).toMatchObject({ kind: "ok", clause: "waiting", reason: "board_confirmation" });
    expect(sweepWake).not.toHaveBeenCalled();

    await settleUnrecoverableExecutions(db);
    await continueHeldExecutions(db);
    await deliverReconciledExecutions(db, heartbeat.wakeup);

    expect(
      await db
        .select()
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.issueId, issueId))),
    ).toHaveLength(4);
    expect(
      await db
        .select()
        .from(issueComments)
        .where(and(eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId))),
    ).toHaveLength(1);
  }, 60_000);

  it("resets the streak and continues recovery when the error changes or a run succeeds", async () => {
    const base = Date.now() - 20 * 60_000;
    await occupyAgentSlot();
    const heartbeat = heartbeatService(db);

    // Case 1: 2 runs with error A, then 1 run with error B -> recovery continues.
    const diffIssueId = randomUUID();
    await db.insert(issues).values({
      id: diffIssueId,
      companyId,
      title: "Different error resets count",
      status: "blocked",
      assigneeAgentId: agentId,
      statusVersion: 1,
      blockedTransitionAt: new Date(base + 10 * 60_000),
    });
    const a1 = await seedNativeFailedRun({
      issueId: diffIssueId,
      createdAt: new Date(base),
      wakeReason: "issue_recovery_action_restored",
      errorCode: "native_session_interrupted",
      error: "tar: scripts/a.sh: Cannot open: File exists",
    });
    const a2 = await seedNativeFailedRun({
      issueId: diffIssueId,
      createdAt: new Date(base + 3 * 60_000),
      wakeReason: "issue_recovery_action_restored",
      retryOfRunId: a1.runId,
      errorCode: "native_session_interrupted",
      error: "tar: scripts/a.sh: Cannot open: File exists",
    });
    const b1 = await seedNativeFailedRun({
      issueId: diffIssueId,
      createdAt: new Date(base + 6 * 60_000),
      wakeReason: "issue_recovery_action_restored",
      retryOfRunId: a2.runId,
      errorCode: "native_session_interrupted",
      error: "tar: scripts/b.sh: Cannot open: File exists",
      withActiveHold: true,
    });

    await settleUnrecoverableExecutions(db);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const diffSuccessors = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, b1.runId));
    expect(diffSuccessors).toHaveLength(1);
    expect(diffSuccessors[0]!.contextSnapshot).toMatchObject({ wakeReason: "issue_recovery_action_restored" });

    // Case 2: 2 runs with error A, then 1 success, then 2 runs with error A -> recovery still continues.
    const successIssueId = randomUUID();
    await db.insert(issues).values({
      id: successIssueId,
      companyId,
      title: "Success resets count",
      status: "blocked",
      assigneeAgentId: agentId,
      statusVersion: 1,
      blockedTransitionAt: new Date(base + 16 * 60_000),
    });
    const s1 = await seedNativeFailedRun({
      issueId: successIssueId,
      createdAt: new Date(base),
      wakeReason: "issue_recovery_action_restored",
      errorCode: "native_session_interrupted",
      error: "workspace_source_quarantined",
    });
    await seedNativeFailedRun({
      issueId: successIssueId,
      createdAt: new Date(base + 3 * 60_000),
      wakeReason: "issue_recovery_action_restored",
      retryOfRunId: s1.runId,
      errorCode: "native_session_interrupted",
      error: "workspace_source_quarantined",
    });
    await seedNativeFailedRun({
      issueId: successIssueId,
      createdAt: new Date(base + 6 * 60_000),
      wakeReason: "issue_recovery_action_restored",
      status: "succeeded",
      errorCode: "native_session_interrupted",
      error: "",
    });
    const s4 = await seedNativeFailedRun({
      issueId: successIssueId,
      createdAt: new Date(base + 9 * 60_000),
      wakeReason: "issue_recovery_action_restored",
      errorCode: "native_session_interrupted",
      error: "workspace_source_quarantined",
    });
    const s5 = await seedNativeFailedRun({
      issueId: successIssueId,
      createdAt: new Date(base + 12 * 60_000),
      wakeReason: "issue_recovery_action_restored",
      retryOfRunId: s4.runId,
      errorCode: "native_session_interrupted",
      error: "workspace_source_quarantined",
      withActiveHold: true,
    });

    await settleUnrecoverableExecutions(db);
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    const successResetSuccessors = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.retryOfRunId, s5.runId));
    expect(successResetSuccessors).toHaveLength(1);
    expect(successResetSuccessors[0]!.contextSnapshot).toMatchObject({ wakeReason: "issue_recovery_action_restored" });
  }, 60_000);

  it("stops an already-pending automatic continuation in deliverReconciledExecutions and deliverPendingRecoveryWakes", async () => {
    const base = Date.now() - 15 * 60_000;

    // 1. Pre-existing pending continuation in deliverReconciledExecutions.
    const pendingIssueId = randomUUID();
    await db.insert(issues).values({
      id: pendingIssueId,
      companyId,
      title: "Pending continuation guard",
      status: "todo",
      assigneeAgentId: agentId,
    });
    const p1 = await seedNativeFailedRun({
      issueId: pendingIssueId,
      createdAt: new Date(base),
      wakeReason: "issue_recovery_action_restored",
      errorCode: "setup_failed",
      error: "workspace_source_quarantined",
    });
    const p2 = await seedNativeFailedRun({
      issueId: pendingIssueId,
      createdAt: new Date(base + 2 * 60_000),
      wakeReason: "issue_recovery_action_restored",
      retryOfRunId: p1.runId,
      errorCode: "setup_failed",
      error: "workspace_source_quarantined",
    });
    const p3 = await seedNativeFailedRun({
      issueId: pendingIssueId,
      createdAt: new Date(base + 4 * 60_000),
      wakeReason: "issue_recovery_action_restored",
      retryOfRunId: p2.runId,
      errorCode: "setup_failed",
      error: "workspace_source_quarantined",
    });
    const [pendingAction] = await db
      .insert(issueRecoveryActions)
      .values({
        companyId,
        sourceIssueId: pendingIssueId,
        kind: "active_run_watchdog",
        status: "resolved",
        outcome: "restored",
        ownerType: "system",
        returnOwnerAgentId: agentId,
        cause: "fresh_continuation",
        fingerprint: `fresh-continuation:${p3.runId}`,
        nextAction: "Continuing.",
        resolvedAt: new Date(base + 5 * 60_000),
        evidence: {
          runId: p3.runId,
          continuationDelivery: "pending",
          freshContinuation: {
            schema: FRESH_CONTINUATION_SCHEMA,
            sourceRunId: p3.runId,
            recordedAt: new Date(base + 5 * 60_000).toISOString(),
          },
          executionReconciliation: {
            runId: p3.runId,
            actorId: FRESH_CONTINUATION_ACTOR,
            providerStopped: true,
            actionOutcome: "mixed",
            outcomeEvidence: "fresh",
            recordedAt: new Date(base + 5 * 60_000).toISOString(),
          },
        },
      })
      .returning();

    const wakeSpy = vi.fn(async () => ({ id: randomUUID() }));
    await deliverReconciledExecutions(
      db,
      wakeSpy as unknown as Parameters<typeof deliverReconciledExecutions>[1],
    );
    expect(wakeSpy).not.toHaveBeenCalled();
    const [reconciledIssue] = await db.select().from(issues).where(eq(issues.id, pendingIssueId));
    expect(reconciledIssue).toMatchObject({ status: "blocked", assigneeAgentId: agentId });
    const [reconciledAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, pendingAction!.id));
    expect(reconciledAction!.evidence.continuationDelivery).toBe("invalidated");
    const pendingComments = await db
      .select()
      .from(issueComments)
      .where(and(eq(issueComments.companyId, companyId), eq(issueComments.issueId, pendingIssueId)));
    expect(pendingComments).toHaveLength(1);
    expect(pendingComments[0]!.body).toContain("workspace_source_quarantined");
    expect(pendingComments[0]!.body).toContain(p1.runId);
    expect(pendingComments[0]!.body).toContain(p2.runId);
    expect(pendingComments[0]!.body).toContain(p3.runId);

    // 2. Pre-existing pending wake in deliverPendingRecoveryWakes (legacy workspace rehome / released writer).
    const rehomeIssueId = randomUUID();
    await db.insert(issues).values({
      id: rehomeIssueId,
      companyId,
      title: "Pending rehome wake guard",
      status: "todo",
      assigneeAgentId: agentId,
    });
    const r1 = await seedNativeFailedRun({
      issueId: rehomeIssueId,
      createdAt: new Date(base),
      wakeReason: "issue_recovery_action_restored",
      errorCode: "setup_failed",
      error: "workspace_source_quarantined",
    });
    const r2 = await seedNativeFailedRun({
      issueId: rehomeIssueId,
      createdAt: new Date(base + 2 * 60_000),
      wakeReason: "issue_recovery_action_restored",
      retryOfRunId: r1.runId,
      errorCode: "setup_failed",
      error: "workspace_source_quarantined",
    });
    const r3 = await seedNativeFailedRun({
      issueId: rehomeIssueId,
      createdAt: new Date(base + 4 * 60_000),
      wakeReason: "issue_recovery_action_restored",
      retryOfRunId: r2.runId,
      errorCode: "setup_failed",
      error: "workspace_source_quarantined",
    });
    const [rehomeAction] = await db
      .insert(issueRecoveryActions)
      .values({
        companyId,
        sourceIssueId: rehomeIssueId,
        kind: "stranded_assigned_issue",
        status: "resolved",
        outcome: "restored",
        ownerType: "system",
        returnOwnerAgentId: agentId,
        cause: "stranded_assigned_issue",
        fingerprint: `rehome:${rehomeIssueId}`,
        nextAction: "Continuing.",
        resolvedAt: new Date(base + 5 * 60_000),
        evidence: {
          latestRunId: r3.runId,
          legacyWorkspaceRehome: { wake: "pending", wakeRetryAt: 0 },
        },
      })
      .returning();

    const rehomeWakeSpy = vi.fn(async () => ({ id: randomUUID() }));
    await deliverPendingRecoveryWakes(
      db,
      rehomeWakeSpy,
      { companyId, issueId: rehomeIssueId },
      { key: "legacyWorkspaceRehome", actorId: "legacy-workspace-rehome", forceFreshSession: true },
    );
    expect(rehomeWakeSpy).not.toHaveBeenCalled();
    const [rehomeIssue] = await db.select().from(issues).where(eq(issues.id, rehomeIssueId));
    expect(rehomeIssue).toMatchObject({ status: "blocked", assigneeAgentId: agentId });
    const [updatedRehomeAction] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.id, rehomeAction!.id));
    expect((updatedRehomeAction!.evidence.legacyWorkspaceRehome as Record<string, unknown>).wake).toBe("not_owed");
  }, 60_000);

  it("blocks an in_progress issue in assignedWorkSweep instead of re-waking after 3 consecutive deterministic recovery failures", async () => {
    const issueId = randomUUID();
    const base = Date.now() - 15 * 60_000;
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Sweep repeated failure guard",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    const r1 = await seedNativeFailedRun({
      issueId,
      createdAt: new Date(base),
      wakeReason: "issue_recovery_action_restored",
      errorCode: "setup_failed",
      error: "workspace_source_quarantined",
    });
    const r2 = await seedNativeFailedRun({
      issueId,
      createdAt: new Date(base + 2 * 60_000),
      wakeReason: "issue_recovery_action_restored",
      retryOfRunId: r1.runId,
      errorCode: "setup_failed",
      error: "workspace_source_quarantined",
    });
    const r3 = await seedNativeFailedRun({
      issueId,
      createdAt: new Date(base + 4 * 60_000),
      wakeReason: "issue_recovery_action_restored",
      retryOfRunId: r2.runId,
      errorCode: "setup_failed",
      error: "workspace_source_quarantined",
    });

    const sweepWake = vi.fn(async () => ({ id: randomUUID() }));
    const sweep = assignedWorkSweep(db, { enqueueWakeup: sweepWake });
    await sweep.checkIssue({ companyId, issueId });
    expect(sweepWake).not.toHaveBeenCalled();

    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(updatedIssue).toMatchObject({ status: "blocked", assigneeAgentId: agentId });
    const comments = await db
      .select()
      .from(issueComments)
      .where(and(eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId)));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain(r1.runId);
    expect(comments[0]!.body).toContain(r2.runId);
    expect(comments[0]!.body).toContain(r3.runId);
  }, 60_000);
});
