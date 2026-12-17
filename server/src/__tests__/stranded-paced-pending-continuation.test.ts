import { randomUUID } from "node:crypto";
import { and, eq, inArray, ne } from "drizzle-orm";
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
import { recoveryService } from "../services/recovery/service.js";
import { QUEUED_RECOVERY_RUNS_PER_AGENT } from "../services/recovery-queue-admission.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) {
  console.warn(`Skipping paced pending continuation stranded-recovery tests: ${recoveryPostgresSupport.reason}`);
}

const HOUR_MS = 60 * 60_000;
const PRE_PROVIDER = { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } };

/**
 * APP-7830: a disk-full outage failed many tasks' runs before provider work.
 * Their continuations were recorded within minutes and then waited, paced a
 * few at a time, behind their agent's deep recovery queue. A day later the
 * stranded sweep judged each task by its day-old failed run alone, blocked
 * all of them and opened a false runtime outage.
 */
describePostgres("stranded recovery leaves paced pending continuations and pre-provider setup failures to their continuation", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("paced-pending-continuation-");
    db = createDb(temporary.connectionString);
  }, 240_000);

  afterEach(async () => {
    for (const table of [issueRecoveryActions, issueComments, activityLog, heartbeatRuns, agentWakeupRequests,
      agentRuntimeState, issues, agents, companyMemberships, companies, authUsers]) {
      await db.delete(table);
    }
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  function recordingWakeups(companyId: string) {
    const calls: Array<{ agentId: string; opts: Record<string, unknown> }> = [];
    const enqueueWakeup = async (agentId: string, opts: Record<string, unknown> = {}) => {
      calls.push({ agentId, opts });
      await db.insert(agentWakeupRequests).values({ companyId, agentId, source: String(opts.source ?? "automation"),
        triggerDetail: String(opts.triggerDetail ?? "system"), reason: typeof opts.reason === "string" ? opts.reason : null,
        payload: (opts.payload as Record<string, unknown> | null) ?? {}, status: "queued", requestedByActorType: "system",
        idempotencyKey: typeof opts.idempotencyKey === "string" ? opts.idempotencyKey : null });
      return { id: randomUUID() } as never;
    };
    return { calls, enqueueWakeup };
  }

  async function seed(input: { status: "in_progress" | "todo"; errorCode: string; resultJson?: Record<string, unknown> }) {
    const companyId = randomUUID(), userId = `board-${companyId.slice(0, 8)}`, agentId = randomUUID(), issueId = randomUUID();
    const prefix = `P${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    await db.insert(authUsers).values({ id: userId, name: "Board", email: `${userId}@example.test`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Paced continuation fixture", issuePrefix: prefix,
      defaultResponsibleUserId: userId, requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Engineer", role: "engineer", status: "idle",
      lifecycleState: "ready", lifecycleHolds: [], adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, issueNumber: 1, identifier: `${prefix}-1`,
      title: "Waiting behind the recovery queue", status: input.status, assigneeAgentId: agentId, responsibleUserId: userId });

    // Two failed attempts, the latest an automatic recovery run that ended 25h ago.
    const retryReason = input.status === "todo" ? "assignment_recovery" : "issue_continuation_needed";
    const firstRunId = randomUUID(), latestRunId = randomUUID(), now = Date.now();
    const failed = (id: string, agoMs: number, extra: Partial<typeof heartbeatRuns.$inferInsert>): typeof heartbeatRuns.$inferInsert => ({
      id, companyId, agentId, scopeKind: "issue", issueId, nativeIssueId: issueId, status: "failed",
      error: "workspace preparation failed", errorCode: input.errorCode, resultJson: input.resultJson ?? {},
      createdAt: new Date(now - agoMs), startedAt: new Date(now - agoMs), finishedAt: new Date(now - agoMs + 60_000), ...extra,
    });
    await db.insert(heartbeatRuns).values([
      failed(firstRunId, 26 * HOUR_MS, { contextSnapshot: { issueId } }),
      failed(latestRunId, 25 * HOUR_MS, { retryOfRunId: firstRunId,
        contextSnapshot: { issueId, retryReason, source: "issue.stranded_assigned_recovery" } }),
    ]);
    return { companyId, agentId, issueId, latestRunId };
  }

  /** A continuation recorded just after the failure, still waiting for delivery. */
  async function pendingContinuation(f: { companyId: string; agentId: string; issueId: string; latestRunId: string }) {
    const recordedAt = new Date(Date.now() - 25 * HOUR_MS + 5 * 60_000);
    await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
      kind: "stranded_assigned_issue", status: "resolved", outcome: "restored", ownerType: "system",
      returnOwnerAgentId: f.agentId, cause: "stranded_assigned_issue", fingerprint: `fresh-continuation:${f.latestRunId}`,
      nextAction: "Paperclip continues the task in a fresh run from its saved work.",
      resolvedAt: recordedAt, createdAt: recordedAt, updatedAt: recordedAt,
      evidence: { runId: f.latestRunId, continuationDelivery: "pending",
        freshContinuation: { schema: "paperclip.fresh-continuation.v1", sourceRunId: f.latestRunId,
          trigger: "assigned_work", recordedAt: recordedAt.toISOString() } } });
  }

  /** The agent's paced recovery queue is full with other tasks' continuations. */
  async function fullRecoveryQueue(f: { companyId: string; agentId: string }) {
    await db.insert(heartbeatRuns).values(Array.from({ length: QUEUED_RECOVERY_RUNS_PER_AGENT }, (): typeof heartbeatRuns.$inferInsert => {
      const otherIssueId = randomUUID();
      return { companyId: f.companyId, agentId: f.agentId, scopeKind: "issue", status: "queued",
        contextSnapshot: { issueId: otherIssueId, wakeReason: "issue_continuation_needed" } };
    }));
  }

  async function strandedOutcome(f: { companyId: string; issueId: string }) {
    const { enqueueWakeup } = recordingWakeups(f.companyId);
    const result = await recoveryService(db, { enqueueWakeup: enqueueWakeup as never })
      .reconcileStrandedAssignedIssues({ companyId: f.companyId });
    const [issue] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, f.issueId));
    // Any open recovery hold on the task: a stranded_assigned_issue escalation,
    // or the reconciliation hold a legacy failure after provider work takes.
    const holds = await db.select().from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.sourceIssueId, f.issueId), inArray(issueRecoveryActions.status, ["active", "escalated"])));
    // A runtime outage (or any other recovery) issue would be a second task.
    const outageIssues = await db.select({ id: issues.id }).from(issues).where(and(
      eq(issues.companyId, f.companyId), ne(issues.id, f.issueId)));
    return { result, status: issue!.status, holds, outageIssues };
  }

  it.each(["in_progress", "todo"] as const)(
    "leaves a %s task whose continuation waits behind its agent's full recovery queue, a day after its failure",
    async (status) => {
      const f = await seed({ status, errorCode: "provider_error" });
      await pendingContinuation(f);
      await fullRecoveryQueue(f);
      const outcome = await strandedOutcome(f);
      expect(outcome.result.escalated).toBe(0);
      expect(outcome.status).toBe(status);
      expect(outcome.holds).toHaveLength(0);
      expect(outcome.outageIssues).toHaveLength(0);
    }, 60_000);

  it.each(["in_progress", "todo"] as const)(
    "leaves a %s task whose latest run failed setup before provider work 25h ago to its continuation",
    async (status) => {
      const f = await seed({ status, errorCode: "setup_failed", resultJson: PRE_PROVIDER });
      const outcome = await strandedOutcome(f);
      expect(outcome.result.escalated).toBe(0);
      expect(outcome.status).toBe(status);
      expect(outcome.holds).toHaveLength(0);
      expect(outcome.outageIssues).toHaveLength(0);
    }, 60_000);

  it("leaves the incident's shape: a pre-provider setup failure whose continuation waits behind the queue", async () => {
    const f = await seed({ status: "in_progress", errorCode: "setup_failed", resultJson: PRE_PROVIDER });
    await pendingContinuation(f);
    await fullRecoveryQueue(f);
    const outcome = await strandedOutcome(f);
    expect(outcome.result.escalated).toBe(0);
    expect(outcome.status).toBe("in_progress");
    expect(outcome.holds).toHaveLength(0);
    expect(outcome.outageIssues).toHaveLength(0);
  }, 60_000);

  it("still escalates a day-old failure after provider work with no pending continuation", async () => {
    const f = await seed({ status: "in_progress", errorCode: "provider_error" });
    const outcome = await strandedOutcome(f);
    expect(outcome.result.escalated).toBe(1);
    expect(outcome.holds).toHaveLength(1);
  }, 60_000);

  it("does not let an orphaned pending continuation, with no recovery queued ahead of it, hide the stall", async () => {
    const f = await seed({ status: "in_progress", errorCode: "provider_error" });
    await pendingContinuation(f);
    const outcome = await strandedOutcome(f);
    expect(outcome.result.escalated).toBe(1);
    expect(outcome.holds).toHaveLength(1);
  }, 60_000);

  it("does not count a continuation owed to a former assignee as the current assignee's path", async () => {
    const f = await seed({ status: "in_progress", errorCode: "provider_error" });
    const formerAgentId = randomUUID();
    await db.insert(agents).values({ id: formerAgentId, companyId: f.companyId, name: "Former", role: "engineer",
      status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await pendingContinuation({ ...f, agentId: formerAgentId });
    await fullRecoveryQueue({ ...f, agentId: formerAgentId });
    const outcome = await strandedOutcome(f);
    expect(outcome.result.escalated).toBe(1);
    expect(outcome.holds).toHaveLength(1);
  }, 60_000);
});
