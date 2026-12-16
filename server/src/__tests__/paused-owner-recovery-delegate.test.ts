import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import { attentionService } from "../services/attention.js";
import { recoveryService } from "../services/recovery/service.js";
import { RETRY_FROM_SAVED_WORK_NEXT_ACTION } from "../services/recovery/stranded-notice.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) {
  console.warn(`Skipping paused-owner recovery delegate tests: ${recoveryPostgresSupport.reason}`);
}

type RecordedWake = {
  agentId: string;
  opts: Record<string, unknown>;
};

describePostgres("paused-owner recovery delegate and /attention presentation", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("paused-owner-delegate-");
    db = createDb(temporary.connectionString);
  }, 240_000);

  afterEach(async () => {
    for (const table of [
      issueRecoveryActions,
      issueComments,
      activityLog,
      heartbeatRuns,
      agentWakeupRequests,
      agentRuntimeState,
      issues,
      agents,
      companyMemberships,
      companies,
      authUsers,
    ]) {
      await db.delete(table);
    }
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  function wakeRecorder(companyId: string) {
    const calls: RecordedWake[] = [];
    const enqueueWakeup = async (agentId: string, opts: Record<string, unknown> = {}) => {
      const idempotencyKey = typeof opts.idempotencyKey === "string" ? opts.idempotencyKey : null;
      const issueId = typeof (opts.payload as Record<string, unknown> | undefined)?.issueId === "string"
        ? String((opts.payload as Record<string, unknown>).issueId)
        : null;
      const guard = opts.issueStateGuard as { oncePerIdempotencyKey?: boolean } | undefined;
      if (guard?.oncePerIdempotencyKey && idempotencyKey && issueId) {
        const [existing] = await db
          .select({ id: agentWakeupRequests.id })
          .from(agentWakeupRequests)
          .where(
            and(
              eq(agentWakeupRequests.companyId, companyId),
              sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
              eq(agentWakeupRequests.idempotencyKey, idempotencyKey),
            ),
          )
          .limit(1);
        if (existing) return null;
      }
      calls.push({ agentId, opts });
      const runId = randomUUID();
      await db.insert(agentWakeupRequests).values({
        companyId,
        agentId,
        source: String(opts.source ?? "automation"),
        triggerDetail: String(opts.triggerDetail ?? "system"),
        reason: typeof opts.reason === "string" ? opts.reason : null,
        payload: (opts.payload as Record<string, unknown> | null) ?? {},
        status: "queued",
        requestedByActorType: typeof opts.requestedByActorType === "string" ? opts.requestedByActorType : "system",
        requestedByActorId: typeof opts.requestedByActorId === "string" ? opts.requestedByActorId : null,
        idempotencyKey,
      });
      return { id: runId } as never;
    };
    return { calls, enqueueWakeup };
  }

  async function seedCompany(input: {
    managerStatus?: "idle" | "paused" | "terminated" | null;
    managerWakeOnDemand?: boolean;
    ownerStatus: "idle" | "paused";
    ownerPauseReason?: string | null;
    ownerHolds?: string[];
    issueStatus?: "in_progress" | "todo" | "in_review" | "blocked";
    reviewParticipant?: "owner" | null;
  }) {
    const companyId = randomUUID();
    const userId = `board-user-${companyId.slice(0, 8)}`;
    const managerId = input.managerStatus ? randomUUID() : null;
    const ownerId = randomUUID();
    const executorId = input.reviewParticipant === "owner" ? randomUUID() : null;
    const issueId = randomUUID();
    const prefix = `D${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`;

    await db.insert(authUsers).values({
      id: userId,
      name: "Board Owner",
      email: `${userId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Delegate Recovery Fixture",
      issuePrefix: prefix,
      defaultResponsibleUserId: userId,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });

    if (managerId && input.managerStatus) {
      await db.insert(agents).values({
        id: managerId,
        companyId,
        name: "Manager B",
        role: "cto",
        status: input.managerStatus,
        lifecycleState: input.managerStatus === "paused" ? "paused" : "ready",
        lifecycleHolds: input.managerStatus === "paused" ? ["manual"] : [],
        pauseReason: input.managerStatus === "paused" ? "manual" : null,
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {
          heartbeat: {
            wakeOnDemand: input.managerWakeOnDemand ?? true,
            maxConcurrentRuns: 1,
          },
        },
        permissions: {},
      });
    }

    if (executorId) {
      await db.insert(agents).values({
        id: executorId,
        companyId,
        name: "Executor E",
        role: "engineer",
        status: "idle",
        lifecycleState: "ready",
        lifecycleHolds: [],
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
        permissions: {},
      });
    }

    await db.insert(agents).values({
      id: ownerId,
      companyId,
      name: "Agent A",
      role: "engineer",
      reportsTo: managerId,
      status: input.ownerStatus,
      lifecycleState: input.ownerStatus === "paused" ? "paused" : "ready",
      lifecycleHolds: input.ownerHolds ?? (input.ownerStatus === "paused" ? ["budget"] : []),
      pauseReason: input.ownerStatus === "paused" ? (input.ownerPauseReason ?? "budget") : null,
      pausedAt: input.ownerStatus === "paused" ? new Date() : null,
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });

    const isReview = input.issueStatus === "in_review" && input.reviewParticipant === "owner";
    const stageId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      issueNumber: 1,
      identifier: `${prefix}-1`,
      title: "Stranded task owned by Agent A",
      status: input.issueStatus ?? "in_progress",
      assigneeAgentId: isReview ? executorId : ownerId,
      responsibleUserId: userId,
      ...(isReview
        ? {
            executionPolicy: {
              mode: "normal",
              commentRequired: true,
              stages: [
                {
                  id: stageId,
                  type: "review",
                  approvalsNeeded: 1,
                  participants: [{ id: randomUUID(), type: "agent", agentId: ownerId, userId: null }],
                },
              ],
            },
            executionState: {
              status: "pending",
              currentStageId: stageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: ownerId, userId: null },
              returnAssignee: { type: "agent", agentId: executorId, userId: null },
              reviewRequest: null,
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          }
        : {}),
    });

    return { companyId, userId, managerId, ownerId, executorId, issueId };
  }

  function findCommentRows(comment: typeof issueComments.$inferSelect) {
    const metadata = comment.metadata as {
      sections?: Array<{ title: string; rows: Array<Record<string, unknown>> }>;
    } | null;
    return metadata?.sections?.flatMap((section) => section.rows) ?? [];
  }

  it("names reachable Manager B as delegate, omits dead Press Retry, wakes Manager B once, and surfaces delegate in /attention", async () => {
    const f = await seedCompany({
      managerStatus: "idle",
      ownerStatus: "paused",
      ownerPauseReason: "budget",
      ownerHolds: ["budget"],
      issueStatus: "in_progress",
    });
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    const recovery = recoveryService(db, { enqueueWakeup: enqueueWakeup as never });

    const first = await recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    expect(first.escalated).toBe(1);

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(action).toBeDefined();
    expect(action!.nextAction).not.toMatch(/press retry/i);
    expect(action!.nextAction).toContain("Manager B");
    expect(action!.nextAction.toLowerCase()).toMatch(/resume|budget/);
    expect(action!.evidence).toMatchObject({
      delegateAgentId: f.managerId,
      delegateAgentName: "Manager B",
      ownerAgentStatus: "paused",
      ownerPauseReason: "budget",
    });

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, f.issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).not.toMatch(/press retry/i);
    const rows = findCommentRows(comments[0]!);
    expect(rows).toContainEqual({
      type: "agent_link",
      label: "Delegate",
      agentId: f.managerId,
      name: "Manager B",
    });
    const nextActionRow = rows.find((row) => row.label === "Next action");
    expect(String(nextActionRow?.value ?? "")).not.toMatch(/press retry/i);
    expect(String(nextActionRow?.value ?? "")).toContain("Manager B");

    // Manager B received exactly one idempotent wake.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.agentId).toBe(f.managerId);

    // Repeat sweep (and even re-opening to in_progress against the same active recovery action) must not duplicate the wake.
    await recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    expect(calls).toHaveLength(1);
    await db
      .update(issues)
      .set({ status: "in_progress" })
      .where(eq(issues.id, f.issueId));
    await recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    expect(calls).toHaveLength(1);

    // /attention recovery_action card surfaces Manager B and does not offer Press Retry.
    const feed = await attentionService(db).list(f.companyId, { userId: f.userId });
    const card = feed.items.find(
      (item) => item.sourceKind === "recovery_action" && item.subject.id === action!.id,
    );
    expect(card).toBeDefined();
    expect(card!.subject.title).not.toMatch(/press retry/i);
    expect(card!.subject.title).toContain("Manager B");
    expect(card!.subject.metadata).toMatchObject({
      delegateAgentId: f.managerId,
      delegateAgentName: "Manager B",
    });
    expect(card!.whyNow).toContain("Manager B");
    expect(card!.whyNow).not.toMatch(/press retry/i);
    const summaryExcerpt = card!.detail?.kind === "generic" ? card!.detail.summaryExcerpt ?? "" : "";
    expect(summaryExcerpt).toContain("Manager B");
    expect(summaryExcerpt).not.toMatch(/press retry/i);
  }, 60_000);

  it.each([
    { label: "root agent with no manager", managerStatus: null, managerWakeOnDemand: true },
    { label: "agent with paused manager", managerStatus: "paused" as const, managerWakeOnDemand: true },
    { label: "agent with wake-disabled manager", managerStatus: "idle" as const, managerWakeOnDemand: false },
  ])("handles paused $label without dead Press Retry, without delegate wake, and keeps Board Inbox card", async ({ managerStatus, managerWakeOnDemand }) => {
    const f = await seedCompany({
      managerStatus,
      managerWakeOnDemand,
      ownerStatus: "paused",
      ownerPauseReason: "budget",
      ownerHolds: ["budget"],
      issueStatus: "in_progress",
    });
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    const recovery = recoveryService(db, { enqueueWakeup: enqueueWakeup as never });

    const res = await recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    expect(res.escalated).toBe(1);

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(action).toBeDefined();
    expect(action!.nextAction).not.toMatch(/press retry/i);
    expect(action!.nextAction.toLowerCase()).toContain("resume");
    expect(action!.nextAction.toLowerCase()).toContain("reassign");
    expect(action!.evidence).toMatchObject({
      delegateAgentId: null,
      delegateAgentName: null,
      ownerAgentStatus: "paused",
      ownerPauseReason: "budget",
    });

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, f.issueId));
    expect(comments).toHaveLength(1);
    const rows = findCommentRows(comments[0]!);
    expect(rows.find((row) => row.label === "Delegate")).toBeUndefined();
    expect(String(rows.find((row) => row.label === "Next action")?.value ?? "")).not.toMatch(/press retry/i);

    // No manager wake queued.
    expect(calls).toHaveLength(0);

    // Board Inbox keeps the card.
    const feed = await attentionService(db).list(f.companyId, { userId: f.userId });
    const card = feed.items.find(
      (item) => item.sourceKind === "recovery_action" && item.subject.id === action!.id,
    );
    expect(card).toBeDefined();
    expect(card!.subject.title).not.toMatch(/press retry/i);
    expect(card!.subject.metadata?.delegateAgentId).toBeUndefined();
  }, 60_000);

  it("surfaces delegate Manager B and omits dead Press Retry for a paused reviewer on an in_review stage", async () => {
    const f = await seedCompany({
      managerStatus: "idle",
      ownerStatus: "paused",
      ownerPauseReason: "manual",
      ownerHolds: ["manual"],
      issueStatus: "in_review",
      reviewParticipant: "owner",
    });
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    const recovery = recoveryService(db, { enqueueWakeup: enqueueWakeup as never });

    const res = await recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    expect(res.escalated).toBe(1);

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(action).toBeDefined();
    expect(action!.nextAction).not.toMatch(/press retry/i);
    expect(action!.nextAction).toContain("Manager B");
    expect(action!.evidence).toMatchObject({
      delegateAgentId: f.managerId,
      delegateAgentName: "Manager B",
      ownerAgentStatus: "paused",
    });

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, f.issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).not.toMatch(/press retry/i);
    expect(findCommentRows(comments[0]!)).toContainEqual({
      type: "agent_link",
      label: "Delegate",
      agentId: f.managerId,
      name: "Manager B",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.agentId).toBe(f.managerId);
  }, 60_000);

  it("live-resolves Manager B in /attention for a previously-escalated recovery action with stale Press Retry text", async () => {
    const f = await seedCompany({
      managerStatus: "idle",
      ownerStatus: "paused",
      ownerPauseReason: "budget",
      ownerHolds: ["budget"],
      issueStatus: "blocked",
    });
    const [legacyAction] = await db
      .insert(issueRecoveryActions)
      .values({
        companyId: f.companyId,
        sourceIssueId: f.issueId,
        kind: "stranded_assigned_issue",
        status: "active",
        ownerType: "board",
        previousOwnerAgentId: f.ownerId,
        returnOwnerAgentId: f.ownerId,
        cause: "stranded_assigned_issue",
        fingerprint: `source_scoped_recovery:${f.companyId}:${f.issueId}:stranded_assigned_issue`,
        evidence: { sourceIssueId: f.issueId },
        nextAction: RETRY_FROM_SAVED_WORK_NEXT_ACTION,
      })
      .returning();

    const feed = await attentionService(db).list(f.companyId, { userId: f.userId });
    const card = feed.items.find(
      (item) => item.sourceKind === "recovery_action" && item.subject.id === legacyAction!.id,
    );
    expect(card).toBeDefined();
    expect(card!.subject.title).not.toMatch(/press retry/i);
    expect(card!.subject.title).toContain("Manager B");
    expect(card!.subject.metadata).toMatchObject({
      delegateAgentId: f.managerId,
      delegateAgentName: "Manager B",
    });
    expect(card!.whyNow).toContain("Manager B");
    const summaryExcerpt = card!.detail?.kind === "generic" ? card!.detail.summaryExcerpt ?? "" : "";
    expect(summaryExcerpt).toContain("Manager B");
    expect(summaryExcerpt).not.toMatch(/press retry/i);
  }, 60_000);

  it("keeps RETRY_FROM_SAVED_WORK_NEXT_ACTION unchanged for an unpaused agent with a genuine failed run", async () => {
    const f = await seedCompany({
      managerStatus: "idle",
      ownerStatus: "idle",
      ownerHolds: [],
      issueStatus: "in_progress",
    });
    const failedRunId = randomUUID();
    const earlierRunId = randomUUID();
    const now = Date.now();
    await db.insert(heartbeatRuns).values([
      {
        id: earlierRunId,
        companyId: f.companyId,
        agentId: f.ownerId,
        scopeKind: "issue",
        issueId: f.issueId,
        nativeIssueId: f.issueId,
        status: "failed",
        resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
        error: "provider returned an unexpected error",
        errorCode: "provider_error",
        contextSnapshot: { issueId: f.issueId },
        createdAt: new Date(now - 26 * 60 * 60_000),
        startedAt: new Date(now - 26 * 60 * 60_000),
        finishedAt: new Date(now - 26 * 60 * 60_000 + 60_000),
      },
      {
        id: failedRunId,
        companyId: f.companyId,
        agentId: f.ownerId,
        scopeKind: "issue",
        issueId: f.issueId,
        nativeIssueId: f.issueId,
        retryOfRunId: earlierRunId,
        status: "failed",
        resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
        error: "provider returned an unexpected error again",
        errorCode: "provider_error",
        contextSnapshot: {
          issueId: f.issueId,
          retryReason: "issue_continuation_needed",
          source: "issue.stranded_assigned_recovery",
        },
        createdAt: new Date(now - 25 * 60 * 60_000),
        startedAt: new Date(now - 25 * 60 * 60_000),
        finishedAt: new Date(now - 25 * 60 * 60_000 + 60_000),
      },
    ]);

    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    const recovery = recoveryService(db, { enqueueWakeup: enqueueWakeup as never });

    const res = await recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    expect(res.escalated).toBe(1);

    const [action] = await db
      .select()
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(action).toBeDefined();
    expect(action!.nextAction).toBe(RETRY_FROM_SAVED_WORK_NEXT_ACTION);
    expect(action!.evidence).not.toHaveProperty("delegateAgentId");

    const comments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, f.issueId));
    expect(comments).toHaveLength(1);
    const rows = findCommentRows(comments[0]!);
    expect(rows.find((row) => row.label === "Delegate")).toBeUndefined();
    expect(String(rows.find((row) => row.label === "Next action")?.value ?? "")).toBe(
      RETRY_FROM_SAVED_WORK_NEXT_ACTION,
    );

    // No manager wake queued for an unpaused agent's genuine failed run.
    expect(calls.filter((call) => call.agentId === f.managerId)).toHaveLength(0);

    const feed = await attentionService(db).list(f.companyId, { userId: f.userId });
    const card = feed.items.find(
      (item) => item.sourceKind === "recovery_action" && item.subject.id === action!.id,
    );
    expect(card).toBeDefined();
    expect(card!.subject.title).toBe(RETRY_FROM_SAVED_WORK_NEXT_ACTION);
    expect(card!.subject.metadata?.delegateAgentId).toBeUndefined();
  }, 60_000);
});
