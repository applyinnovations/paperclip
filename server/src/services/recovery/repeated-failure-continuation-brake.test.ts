import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests, agents, authUsers, companies, companyMemberships, createDb,
  heartbeatRuns, issueComments, issueRecoveryActions, issues, nativeRunFinalizations,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { settleUnrecoverableExecutions } from "../execution-recovery-resolution.js";
import { executionControlSchedule } from "../execution-control-work.js";
import {
  continueHeldExecutions,
  ensureFreshContinuation,
  heldExecutionsAwaitingFreshContinuation,
  nextFreshContinuationCheckAt,
  resetBacklogContinuationPacingForTests,
  runsAwaitingSystemContinuation,
} from "../fresh-continuation-fallback.js";
import { nextNativeInterruptionCheckAt } from "../native-interruption-continuation.js";
import { requestTaskRetry } from "../task-retry.js";
import {
  computeFailureSignature,
  REPEATED_EQUIVALENT_FAILURE_THRESHOLD,
  REPEATED_FAILURE_BRAKE_SCHEMA,
} from "./repeated-failure-continuation-brake.js";

describe("computeFailureSignature", () => {
  it("combines generic error codes with structured resultJson.failureCause", () => {
    const a = computeFailureSignature({
      errorCode: "adapter_failed",
      error: "Workspace manifest storage is below its free-space reserve",
      resultJson: { failureCause: "workspace_git_scan_failed" },
    });
    const b = computeFailureSignature({
      errorCode: "adapter_failed",
      error: "Different message text",
      resultJson: { failureCause: "workspace_git_scan_failed" },
    });
    const c = computeFailureSignature({
      errorCode: "adapter_failed",
      resultJson: { failureCause: "provider_http_502" },
    });

    expect(a).toEqual({
      signature: "adapter_failed:workspace_git_scan_failed",
      failureCode: "adapter_failed",
      failureCause: "workspace_git_scan_failed",
      failureLabel: "adapter_failed (workspace_git_scan_failed)",
    });
    expect(b?.signature).toBe(a?.signature);
    expect(c?.signature).toBe("adapter_failed:provider_http_502");
    expect(c?.signature).not.toBe(a?.signature);
  });

  it("normalizes volatile IDs and timestamps in generic error messages when failureCause is absent", () => {
    const a = computeFailureSignature({
      errorCode: "setup_failed",
      error: "Manifest write failed at 2026-12-07T10:25:01.123Z for run 11111111-2222-3333-4444-555555555555 (free 42MB)",
      resultJson: {},
    });
    const b = computeFailureSignature({
      errorCode: "setup_failed",
      error: "Manifest write failed at 2026-12-07T11:27:09.999Z for run aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee (free 19MB)",
      resultJson: {},
    });
    const c = computeFailureSignature({
      errorCode: "setup_failed",
      error: "Repository clone timed out",
      resultJson: {},
    });

    expect(a?.signature).toBe(b?.signature);
    expect(c?.signature).not.toBe(a?.signature);
  });

  it("returns null when errorCode is absent", () => {
    expect(computeFailureSignature({ errorCode: null, error: "boom" })).toBeNull();
    expect(computeFailureSignature({ errorCode: "   ", error: "boom" })).toBeNull();
  });
});

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

suite("repeated-equivalent-failure continuation brake", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";
  let agentId = "";
  let userId = "";

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-repeated-failure-brake-");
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
      issuePrefix: "RFB",
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: userId,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Engineer",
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
    await db.delete(companyMemberships).where(and(
      eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalId, userId),
      eq(companyMemberships.principalType, "user"),
    ));
    await db.execute(sql`truncate table issue_recovery_actions, native_run_finalizations, tool_invocations,
      issue_approvals, approvals, issue_thread_interactions, activity_log, agent_wakeup_requests,
      environment_leases, execution_workspaces, heartbeat_runs, issue_comments, issues cascade`);
  });

  afterAll(async () => {
    await db?.$client.end();
    await temporary?.cleanup();
  });

  async function createTask(status: "in_progress" | "blocked" | "todo" = "in_progress") {
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Repeated manifest disk space failure",
      status,
      assigneeAgentId: agentId,
      statusVersion: 1,
    });
    return issueId;
  }

  async function addNativeRunWithHold(input: {
    issueId: string;
    at: Date;
    status?: "failed" | "succeeded" | "interrupted" | "cancelled";
    errorCode?: string | null;
    error?: string | null;
    resultJson?: Record<string, unknown>;
    contextSnapshot?: Record<string, unknown>;
    invocationSource?: string;
    triggerDetail?: string | null;
    wakeupRequestId?: string | null;
    lastUsefulActionAt?: Date | null;
    retryOfRunId?: string | null;
    holdCause?: string;
    withHold?: boolean;
  }) {
    const runId = randomUUID();
    const status = input.status ?? "failed";
    const startedAt = new Date(input.at.getTime() - 30_000);
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: input.invocationSource ?? "automation",
      triggerDetail: input.triggerDetail ?? "system",
      issueId: input.issueId,
      nativeIssueId: input.issueId,
      runtimeMode: "native",
      nativePhase: status === "succeeded" ? "completed" : "terminal_failure",
      status,
      errorCode: input.errorCode === undefined ? (status === "succeeded" ? null : "adapter_failed") : input.errorCode,
      error: input.error === undefined ? "Workspace manifest storage is below its free-space reserve" : input.error,
      resultJson: input.resultJson ?? (status === "succeeded" ? {} : { failureCause: "workspace_git_scan_failed" }),
      contextSnapshot: {
        issueId: input.issueId,
        wakeReason: "issue_recovery_action_restored",
        ...(input.contextSnapshot ?? {}),
      },
      wakeupRequestId: input.wakeupRequestId ?? null,
      retryOfRunId: input.retryOfRunId ?? null,
      lastUsefulActionAt: input.lastUsefulActionAt ?? null,
      startedAt,
      finishedAt: input.at,
      createdAt: new Date(startedAt.getTime() - 5_000),
      responsibleUserId: userId,
    });

    let actionId: string | null = null;
    if (status !== "succeeded" && (input.withHold ?? true)) {
      const holdCause = input.holdCause ?? "native_continuation_requires_reconciliation";
      await db.insert(nativeRunFinalizations).values({
        runId,
        companyId,
        issueId: input.issueId,
        phase: "terminal_failure",
        recoveryState: "blocked",
        failureCode: holdCause,
        leaseOwner: null,
      });
      const [hold] = await db.insert(issueRecoveryActions).values({
        companyId,
        sourceIssueId: input.issueId,
        kind: "active_run_watchdog",
        status: "active",
        ownerType: "system",
        returnOwnerAgentId: agentId,
        cause: holdCause,
        fingerprint: `test-hold:${runId}`,
        nextAction: "Awaiting execution reconciliation",
        evidence: { runId },
        createdAt: input.at,
        updatedAt: input.at,
      }).returning({ id: issueRecoveryActions.id });
      actionId = hold!.id;
    }
    return { runId, actionId };
  }

  const readIssue = async (issueId: string) =>
    (await db.select().from(issues).where(eq(issues.id, issueId)))[0]!;
  const readHold = async (actionId: string) =>
    (await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, actionId)))[0]!;

  it("halts repeated adapter_failed/workspace_git_scan_failed loops cleanly at threshold without re-firing after 1 hour", async () => {
    expect(REPEATED_EQUIVALENT_FAILURE_THRESHOLD).toBe(3);
    const issueId = await createTask("in_progress");
    const t0 = new Date(Date.now() - 10 * 60_000);

    // Failure #1 -> auto-continues as designed (isolated transient failure).
    const r1 = await addNativeRunWithHold({
      issueId,
      at: t0,
      invocationSource: "assignment",
      contextSnapshot: { wakeReason: "issue_assigned" },
    });
    await settleUnrecoverableExecutions(db, new Date(t0.getTime() + 5_000));
    expect((await readHold(r1.actionId!)).evidence.freshContinuation).toMatchObject({
      sourceRunId: r1.runId,
      failureCode: "adapter_failed",
    });

    // Failure #2 -> auto-continues (2nd transient attempt allowed).
    const t1 = new Date(t0.getTime() + 2 * 60_000);
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId));
    const r2 = await addNativeRunWithHold({
      issueId,
      at: t1,
      retryOfRunId: r1.runId,
      contextSnapshot: { previousRunId: r1.runId, recoveryActionId: r1.actionId, wakeReason: "issue_recovery_action_restored" },
    });
    await settleUnrecoverableExecutions(db, new Date(t1.getTime() + 5_000));
    expect((await readHold(r2.actionId!)).evidence.freshContinuation).toMatchObject({
      sourceRunId: r2.runId,
      failureCode: "adapter_failed",
    });

    // Failure #3 (same errorCode + failureCause, no forward progress) -> HALTS cleanly!
    const t2 = new Date(t0.getTime() + 4 * 60_000);
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId));
    const r3 = await addNativeRunWithHold({
      issueId,
      at: t2,
      retryOfRunId: r2.runId,
      contextSnapshot: { previousRunId: r2.runId, recoveryActionId: r2.actionId, wakeReason: "issue_recovery_action_restored" },
    });
    await settleUnrecoverableExecutions(db, new Date(t2.getTime() + 5_000));

    const settledIssue = await readIssue(issueId);
    const settledHold = await readHold(r3.actionId!);
    expect(settledIssue.status).toBe("blocked");
    expect(settledHold.status).toBe("resolved");
    expect(settledHold.outcome).toBe("blocked");
    expect(settledHold.evidence.freshContinuation).toBeUndefined();
    expect(settledHold.evidence.automaticRecovery).toMatchObject({ replay: "blocked", runId: r3.runId });
    expect(settledHold.evidence.freshContinuationCheck).toMatchObject({
      kind: "repeated_failure_halted",
      reason: "repeated_equivalent_failure",
      signature: "adapter_failed:workspace_git_scan_failed",
      failureCode: "adapter_failed",
      failureCause: "workspace_git_scan_failed",
      streakCount: 3,
      threshold: 3,
      runIds: [r3.runId, r2.runId, r1.runId],
      nextCheckAt: null,
    });
    expect(settledHold.evidence.repeatedFailureBrake).toMatchObject({
      schema: REPEATED_FAILURE_BRAKE_SCHEMA,
      signature: "adapter_failed:workspace_git_scan_failed",
      failureCode: "adapter_failed",
      failureCause: "workspace_git_scan_failed",
      streakCount: 3,
    });
    expect(settledHold.nextAction).toContain("3 consecutive identical failures");
    expect(settledHold.nextAction).toContain("adapter_failed (workspace_git_scan_failed)");
    expect(settledHold.nextAction).not.toMatch(/sandbox|inspect|repair|administrator|reconcile/i);

    // Disposition worker must NOT spin-recheck or re-trigger on held execution pass.
    const checkNow = new Date(t2.getTime() + 60_000);
    expect(await heldExecutionsAwaitingFreshContinuation(db, checkNow, 10)).toEqual([]);
    expect(await nextFreshContinuationCheckAt(db, checkNow)).toBeNull();
    expect(await executionControlSchedule(db).disposition()).toBeNull();
    expect(await runsAwaitingSystemContinuation(db, companyId, [issueId], [r3.runId], checkNow)).toEqual(new Set());

    // Rolling 1-hour window slides forward (+65m and +3h) -> still halted, never silently re-fires!
    for (const offsetMs of [65 * 60_000, 180 * 60_000]) {
      const later = new Date(t2.getTime() + offsetMs);
      await settleUnrecoverableExecutions(db, later);
      expect(await continueHeldExecutions(db, later)).toMatchObject({ checked: 0, continued: 0 });
      expect(await ensureFreshContinuation(db, {
        companyId,
        runId: r3.runId,
        trigger: "held_recovery",
        now: later,
      })).toMatchObject({
        kind: "repeated_failure_halted",
        signature: "adapter_failed:workspace_git_scan_failed",
        streakCount: 3,
      });
      expect((await readIssue(issueId)).status).toBe("blocked");
    }
  }, 60_000);

  it("allows distinct failure causes under adapter_failed to continue normally", async () => {
    const issueId = await createTask("in_progress");
    const t0 = new Date(Date.now() - 5 * 60_000);

    await addNativeRunWithHold({
      issueId,
      at: t0,
      resultJson: { failureCause: "workspace_git_scan_failed" },
      withHold: false,
    });
    await addNativeRunWithHold({
      issueId,
      at: new Date(t0.getTime() + 60_000),
      resultJson: { failureCause: "provider_http_502" },
      withHold: false,
    });
    const r3 = await addNativeRunWithHold({
      issueId,
      at: new Date(t0.getTime() + 120_000),
      resultJson: { failureCause: "workspace_git_scan_failed" },
    });

    expect(await ensureFreshContinuation(db, {
      companyId,
      runId: r3.runId,
      trigger: "recovery_refused",
      now: new Date(t0.getTime() + 125_000),
    })).toMatchObject({ kind: "continued" });
  }, 60_000);

  it("exempts graceful server_shutdown_interrupted runs from the repeated-failure streak brake", async () => {
    const issueId = await createTask("in_progress");
    const t0 = new Date(Date.now() - 5 * 60_000);

    await addNativeRunWithHold({
      issueId,
      at: t0,
      status: "interrupted",
      errorCode: "server_shutdown_interrupted",
      error: "Interrupted by graceful server shutdown",
      resultJson: {},
      withHold: false,
    });
    await addNativeRunWithHold({
      issueId,
      at: new Date(t0.getTime() + 60_000),
      status: "interrupted",
      errorCode: "server_shutdown_interrupted",
      error: "Interrupted by graceful server shutdown",
      resultJson: {},
      withHold: false,
    });
    const r3 = await addNativeRunWithHold({
      issueId,
      at: new Date(t0.getTime() + 120_000),
      status: "interrupted",
      errorCode: "server_shutdown_interrupted",
      error: "Interrupted by graceful server shutdown",
      resultJson: {},
    });

    expect(await ensureFreshContinuation(db, {
      companyId,
      runId: r3.runId,
      trigger: "recovery_refused",
      now: new Date(t0.getTime() + 125_000),
    })).toMatchObject({ kind: "continued" });
  }, 60_000);

  it("resets the streak after a succeeded run or a run with forward progress", async () => {
    const issueId = await createTask("in_progress");
    const t0 = new Date(Date.now() - 10 * 60_000);

    await addNativeRunWithHold({ issueId, at: t0, withHold: false });
    await addNativeRunWithHold({ issueId, at: new Date(t0.getTime() + 60_000), withHold: false });
    await addNativeRunWithHold({
      issueId,
      at: new Date(t0.getTime() + 120_000),
      status: "succeeded",
      withHold: false,
    });
    const r4 = await addNativeRunWithHold({ issueId, at: new Date(t0.getTime() + 180_000) });

    expect(await ensureFreshContinuation(db, {
      companyId,
      runId: r4.runId,
      trigger: "recovery_refused",
      now: new Date(t0.getTime() + 185_000),
    })).toMatchObject({ kind: "continued" });

    // Separate task: forward progress (`lastUsefulActionAt`) resets streak on the current run.
    const issue2 = await createTask("in_progress");
    await addNativeRunWithHold({ issueId: issue2, at: t0, withHold: false });
    await addNativeRunWithHold({ issueId: issue2, at: new Date(t0.getTime() + 60_000), withHold: false });
    const progressRun = await addNativeRunWithHold({
      issueId: issue2,
      at: new Date(t0.getTime() + 120_000),
      lastUsefulActionAt: new Date(t0.getTime() + 115_000),
    });
    expect(await ensureFreshContinuation(db, {
      companyId,
      runId: progressRun.runId,
      trigger: "recovery_refused",
      now: new Date(t0.getTime() + 125_000),
    })).toMatchObject({ kind: "continued" });
  }, 60_000);

  it("resets the streak and permits continuation on explicit human Retry and user wake", async () => {
    const issueId = await createTask("in_progress");
    const t0 = new Date(Date.now() - 10 * 60_000);

    await addNativeRunWithHold({ issueId, at: t0, withHold: false });
    await addNativeRunWithHold({ issueId, at: new Date(t0.getTime() + 60_000), withHold: false });
    const r3 = await addNativeRunWithHold({ issueId, at: new Date(t0.getTime() + 120_000) });

    await settleUnrecoverableExecutions(db, new Date(t0.getTime() + 125_000));
    expect((await readIssue(issueId)).status).toBe("blocked");
    expect((await readHold(r3.actionId!)).evidence.freshContinuationCheck).toMatchObject({
      kind: "repeated_failure_halted",
      nextCheckAt: null,
    });

    // Human presses Retry -> held execution is now eligible and continues!
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      membershipRole: "owner",
      status: "active",
    });
    const receipt = await requestTaskRetry({
      db,
      companyId,
      issueId,
      actorId: userId,
      observedRunId: r3.runId,
      idempotencyKey: randomUUID(),
    });
    expect(receipt).toMatchObject({ accepted: true });

    const afterRetry = new Date(Date.now() + 5_000);
    expect(await continueHeldExecutions(db, afterRetry)).toMatchObject({ continued: 1 });

    // When the human-retried Run 4 later fails with the same cause (and its retry wake
    // is completed, no longer pending), it starts a fresh streak of 1 (does not count
    // Run 1–3 behind it), continues through attempt 2, and halts again on attempt 3.
    const t4 = new Date(afterRetry.getTime() + 60_000);
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId));
    const r4 = await addNativeRunWithHold({
      issueId,
      at: t4,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      wakeupRequestId: receipt.requestId!,
      contextSnapshot: { wakeReason: "task_retry", taskRetryRequestId: receipt.requestId },
    });
    await db.update(agentWakeupRequests).set({ status: "completed", runId: r4.runId, finishedAt: t4 })
      .where(eq(agentWakeupRequests.id, receipt.requestId!));
    expect(await ensureFreshContinuation(db, {
      companyId,
      runId: r4.runId,
      trigger: "recovery_refused",
      now: new Date(t4.getTime() + 5_000),
    })).toMatchObject({ kind: "continued", delivery: "recorded" });

    // Run 5 (auto continuation of Run 4) -> streak = 2 -> continues.
    const t5 = new Date(t4.getTime() + 60_000);
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId));
    const r5 = await addNativeRunWithHold({
      issueId,
      at: t5,
      retryOfRunId: r4.runId,
      contextSnapshot: { previousRunId: r4.runId, wakeReason: "issue_recovery_action_restored" },
    });
    expect(await ensureFreshContinuation(db, {
      companyId,
      runId: r5.runId,
      trigger: "recovery_refused",
      now: new Date(t5.getTime() + 5_000),
    })).toMatchObject({ kind: "continued", delivery: "recorded" });

    // Run 6 (auto continuation of Run 5) -> streak = 3 -> halts cleanly again!
    const t6 = new Date(t5.getTime() + 60_000);
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId));
    const r6 = await addNativeRunWithHold({
      issueId,
      at: t6,
      retryOfRunId: r5.runId,
      contextSnapshot: { previousRunId: r5.runId, wakeReason: "issue_recovery_action_restored" },
    });
    expect(await ensureFreshContinuation(db, {
      companyId,
      runId: r6.runId,
      trigger: "recovery_refused",
      now: new Date(t6.getTime() + 5_000),
    })).toMatchObject({
      kind: "repeated_failure_halted",
      signature: "adapter_failed:workspace_git_scan_failed",
      streakCount: 3,
      runIds: [r6.runId, r5.runId, r4.runId],
    });
  }, 60_000);

  it("permits continuation when a new user comment wake arrives after a repeated-failure halt", async () => {
    const issueId = await createTask("in_progress");
    const t0 = new Date(Date.now() - 10 * 60_000);

    await addNativeRunWithHold({ issueId, at: t0, withHold: false });
    await addNativeRunWithHold({ issueId, at: new Date(t0.getTime() + 60_000), withHold: false });
    const r3 = await addNativeRunWithHold({ issueId, at: new Date(t0.getTime() + 120_000) });

    await settleUnrecoverableExecutions(db, new Date(t0.getTime() + 125_000));
    expect((await readIssue(issueId)).status).toBe("blocked");

    // User posts a comment (deferred wake) after Run 3 failed -> permits continuation.
    const [comment] = await db.insert(issueComments).values({
      companyId,
      issueId,
      authorType: "user",
      authorUserId: userId,
      body: "Disk space freed, please try again.",
    }).returning();
    await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      status: "deferred_issue_execution",
      requestedByActorType: "user",
      requestedByActorId: userId,
      requestedAt: new Date(t0.getTime() + 180_000),
      payload: {
        issueId,
        commentId: comment!.id,
        _paperclipWakeContext: { issueId, wakeReason: "issue_commented", wakeCommentIds: [comment!.id] },
      },
    });

    expect(await ensureFreshContinuation(db, {
      companyId,
      runId: r3.runId,
      trigger: "continuation_wake",
      now: new Date(t0.getTime() + 185_000),
    })).toMatchObject({ kind: "continued", delivery: "saved_input" });
  }, 60_000);

  it("ignores cancelled-at-dispatch reconciliation markers between consecutive failures", async () => {
    const issueId = await createTask("in_progress");
    const t0 = new Date(Date.now() - 10 * 60_000);

    await addNativeRunWithHold({ issueId, at: t0, withHold: false });
    // Cancelled-at-dispatch marker (never started) must not break the streak.
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "automation",
      issueId,
      nativeIssueId: issueId,
      runtimeMode: "native",
      status: "cancelled",
      errorCode: "execution_reconciliation_required",
      startedAt: null,
      finishedAt: new Date(t0.getTime() + 30_000),
      createdAt: new Date(t0.getTime() + 25_000),
      contextSnapshot: { issueId, wakeReason: "issue_continuation_needed" },
    });
    await addNativeRunWithHold({ issueId, at: new Date(t0.getTime() + 60_000), withHold: false });
    const r3 = await addNativeRunWithHold({ issueId, at: new Date(t0.getTime() + 120_000) });

    expect(await ensureFreshContinuation(db, {
      companyId,
      runId: r3.runId,
      trigger: "recovery_refused",
      now: new Date(t0.getTime() + 125_000),
    })).toMatchObject({
      kind: "repeated_failure_halted",
      signature: "adapter_failed:workspace_git_scan_failed",
      streakCount: 3,
    });
  }, 60_000);

  it("settles repeated native restart-class interruption holds cleanly without disposition spin", async () => {
    const issueId = await createTask("in_progress");
    const t0 = new Date(Date.now() - 10 * 60_000);

    await addNativeRunWithHold({
      issueId,
      at: t0,
      errorCode: "native_runner_process_exited",
      error: "Runner process exited with code 137",
      resultJson: {},
      withHold: false,
    });
    await addNativeRunWithHold({
      issueId,
      at: new Date(t0.getTime() + 60_000),
      errorCode: "native_runner_process_exited",
      error: "Runner process exited with code 137",
      resultJson: {},
      withHold: false,
    });
    const r3 = await addNativeRunWithHold({
      issueId,
      at: new Date(t0.getTime() + 120_000),
      errorCode: "native_runner_process_exited",
      error: "Runner process exited with code 137",
      resultJson: {},
      holdCause: "native_runner_process_exited",
    });

    await settleUnrecoverableExecutions(db, new Date(t0.getTime() + 125_000));

    expect((await readIssue(issueId)).status).toBe("blocked");
    const hold = await readHold(r3.actionId!);
    expect(hold.status).toBe("resolved");
    expect(hold.outcome).toBe("blocked");
    expect(hold.evidence.freshContinuationCheck).toMatchObject({
      kind: "repeated_failure_halted",
      signature: "native_runner_process_exited",
      streakCount: 3,
      nextCheckAt: null,
    });
    expect(await nextNativeInterruptionCheckAt(db)).toBeNull();
    expect(await executionControlSchedule(db).disposition()).toBeNull();
  }, 60_000);
});
