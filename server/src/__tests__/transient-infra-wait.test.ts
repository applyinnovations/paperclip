import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  issueRecoveryActions,
  issues,
  type Db,
} from "@paperclipai/db";
import { attentionService } from "../services/attention.js";
import { issueService } from "../services/issues.js";
import { recoveryService } from "../services/recovery/service.js";
import {
  AGENT_HEALTH_RECOVERED_AUTO_RESUME_NOTE,
  AGENT_RECOVERY_AUTO_RESUME_PER_PASS,
  TRANSIENT_INFRA_WAIT_BACKOFF_MS,
  TRANSIENT_INFRA_WAIT_MAX_ATTEMPTS,
  TRANSIENT_INFRA_WAIT_WAKE_POLICY_TYPE,
} from "../services/recovery/transient-infra-wait.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("transient_infra_wait lane and agent-recovery auto-resume", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;

  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("transient-infra-wait-");
    db = createDb(external ?? temporary!.connectionString);
    db.$client.options.onnotice = () => {};
  }, 30_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.execute(sql`truncate companies cascade`);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  async function seedCompany(opts: { withManager?: boolean; engineerStatus?: "idle" | "error" | "paused" } = {}) {
    const companyId = randomUUID();
    const prefix = `TW${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Transient Wait Co", issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false });
    const managerId = opts.withManager === false ? null : randomUUID();
    if (managerId) {
      await db.insert(agents).values({ id: managerId, companyId, name: "Engineering Manager", role: "cto",
        title: "Chief Technology Officer", status: "idle", adapterType: "codex_local", adapterConfig: {},
        runtimeConfig: {}, permissions: {} });
    }
    const engineerId = randomUUID();
    await db.insert(agents).values({ id: engineerId, companyId, name: "Builder", role: "engineer",
      title: "Software Engineer", status: opts.engineerStatus ?? "idle", reportsTo: managerId,
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    return { companyId, prefix, managerId, engineerId };
  }

  async function createIssue(input: { companyId: string; prefix: string; issueNumber: number; assigneeAgentId: string }) {
    const [row] = await db.insert(issues).values({
      companyId: input.companyId,
      title: `Task ${input.issueNumber}`,
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: input.assigneeAgentId,
      issueNumber: input.issueNumber,
      identifier: `${input.prefix}-${input.issueNumber}`,
    }).returning();
    return row!;
  }

  function failedRun(agentId: string, errorCode: string, error = `${errorCode}: temporary failure`) {
    const now = new Date();
    return {
      id: randomUUID(),
      agentId,
      status: "failed",
      error,
      errorCode,
      contextSnapshot: { retryReason: "issue_continuation_needed" },
      livenessState: "failed" as const,
      startedAt: now,
      createdAt: now,
      finishedAt: now,
    };
  }

  async function escalate(recovery: ReturnType<typeof recoveryService>, issueId: string, agentId: string, errorCode: string) {
    return recovery.escalateStrandedAssignedIssue({
      issue: (await issueService(db).getById(issueId))!,
      previousStatus: "in_progress",
      latestRun: failedRun(agentId, errorCode),
    });
  }

  async function actionsFor(issueId: string) {
    return db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, issueId))
      .orderBy(issueRecoveryActions.createdAt);
  }

  async function activeAction(issueId: string) {
    const rows = await actionsFor(issueId);
    return rows.find((row) => row.status === "active" || row.status === "escalated") ?? null;
  }

  async function makeDue(actionId: string) {
    await db.update(issueRecoveryActions).set({ timeoutAt: new Date(Date.now() - 1_000) })
      .where(eq(issueRecoveryActions.id, actionId));
  }

  async function boardRecoveryCards(companyId: string) {
    const attention = await attentionService(db).list(companyId, { userId: "board-user-1" });
    return attention.items.filter((item) => item.sourceKind === "recovery_action");
  }

  it.each(["setup_failed", "adapter_failed", "provider_transient"])(
    "parks a %s failure on a system-owned transient_infra_wait instead of a Board card",
    async (errorCode) => {
      const { companyId, prefix, engineerId } = await seedCompany();
      const issue = await createIssue({ companyId, prefix, issueNumber: 1, assigneeAgentId: engineerId });
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
      const recovery = recoveryService(db, { enqueueWakeup });

      expect(await escalate(recovery, issue.id, engineerId, errorCode)).toMatchObject({
        status: "blocked",
        assigneeAgentId: engineerId,
      });
      const action = (await activeAction(issue.id))!;
      expect(action).toMatchObject({
        kind: "stranded_assigned_issue",
        status: "active",
        ownerType: "system",
        ownerAgentId: null,
        recoveryIssueId: null,
        returnOwnerAgentId: engineerId,
        attemptCount: 0,
        maxAttempts: TRANSIENT_INFRA_WAIT_MAX_ATTEMPTS,
        wakePolicy: expect.objectContaining({ type: TRANSIENT_INFRA_WAIT_WAKE_POLICY_TYPE, errorCode,
          preservesSourceAssignee: true }),
        evidence: expect.objectContaining({
          routingPolicy: "system_transient_infra_wait_v1",
          transientInfraWait: expect.objectContaining({ state: "waiting", attempt: 0, errorCode,
            backoffMs: [...TRANSIENT_INFRA_WAIT_BACKOFF_MS] }),
          assigneeAgentHealth: expect.objectContaining({ status: "idle" }),
        }),
      });
      const delay = action.timeoutAt!.getTime() - action.lastAttemptAt!.getTime();
      expect(Math.abs(delay - 5 * 60_000)).toBeLessThan(5_000);
      expect(await boardRecoveryCards(companyId)).toHaveLength(0);
      expect(enqueueWakeup).not.toHaveBeenCalled();
      const [activity] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, issue.id),
        eq(activityLog.action, "issue.updated")));
      expect(activity?.details).toMatchObject({ transientInfraWait: expect.objectContaining({ state: "waiting" }) });
    },
  );

  it("retries on a 5m -> 15m -> 1h -> 4h backoff and escalates to the manager after 4 attempts", async () => {
    const { companyId, prefix, managerId, engineerId } = await seedCompany();
    const issue = await createIssue({ companyId, prefix, issueNumber: 1, assigneeAgentId: engineerId });
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
    const recovery = recoveryService(db, { enqueueWakeup });

    await escalate(recovery, issue.id, engineerId, "adapter_failed");
    for (let attempt = 1; attempt <= TRANSIENT_INFRA_WAIT_MAX_ATTEMPTS; attempt += 1) {
      const wait = (await activeAction(issue.id))!;
      expect(wait).toMatchObject({ ownerType: "system", attemptCount: attempt - 1 });
      const delay = wait.timeoutAt!.getTime() - wait.lastAttemptAt!.getTime();
      expect(Math.abs(delay - TRANSIENT_INFRA_WAIT_BACKOFF_MS[attempt - 1]!)).toBeLessThan(5_000);

      // Not due yet: nothing happens, and the pass asks to come back at the deadline.
      enqueueWakeup.mockClear();
      const early = await recovery.reconcileActiveRecoveryActions({ companyId });
      expect(early.requeued).toBe(0);
      expect(early.blockerStallRetryAt).toBe(wait.timeoutAt!.getTime());
      expect(enqueueWakeup).not.toHaveBeenCalled();

      await makeDue(wait.id);
      const due = await recovery.reconcileActiveRecoveryActions({ companyId });
      expect(due.requeued).toBe(1);
      expect(enqueueWakeup).toHaveBeenCalledWith(engineerId, expect.objectContaining({
        reason: "issue_continuation_needed",
        payload: expect.objectContaining({ issueId: issue.id }),
        contextSnapshot: expect.objectContaining({ source: "issue.transient_infra_wait_retry", recoveryAttempt: attempt }),
      }));
      const [retried] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, wait.id));
      expect(retried).toMatchObject({ status: "resolved", outcome: "restored", attemptCount: attempt,
        resolutionNote: `transient_infra_wait_retry:${attempt}` });
      expect(await issueService(db).getById(issue.id)).toMatchObject({ status: "todo", assigneeAgentId: engineerId });

      // The retry fails the same way and is escalated again.
      await escalate(recovery, issue.id, engineerId, "adapter_failed");
    }

    const exhausted = (await activeAction(issue.id))!;
    const [recoveryIssue] = await db.select().from(issues).where(and(eq(issues.companyId, companyId),
      eq(issues.originKind, "stranded_issue_recovery")));
    expect(recoveryIssue).toMatchObject({ assigneeAgentId: managerId, originId: "runtime_outage:transient_infra" });
    expect(exhausted).toMatchObject({
      ownerType: "agent",
      ownerAgentId: managerId,
      returnOwnerAgentId: engineerId,
      recoveryIssueId: recoveryIssue!.id,
      wakePolicy: expect.objectContaining({ type: "runtime_recovery_owner", preservesSourceAssignee: true }),
      evidence: expect.objectContaining({
        transientInfraWait: expect.objectContaining({ state: "exhausted", attemptsUsed: TRANSIENT_INFRA_WAIT_MAX_ATTEMPTS }),
      }),
    });
    expect(await issueService(db).getById(issue.id)).toMatchObject({ status: "blocked", assigneeAgentId: engineerId });
    expect(enqueueWakeup).toHaveBeenCalledWith(managerId, expect.objectContaining({
      reason: "issue_runtime_recovery_requested",
      payload: expect.objectContaining({ issueId: recoveryIssue!.id }),
    }));
    expect(await boardRecoveryCards(companyId)).toHaveLength(0);
  });

  it("falls back to the Board on exhaustion only when no manager is reachable", async () => {
    const { companyId, prefix, engineerId } = await seedCompany({ withManager: false });
    const issue = await createIssue({ companyId, prefix, issueNumber: 1, assigneeAgentId: engineerId });
    const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
    const recovery = recoveryService(db, { enqueueWakeup });

    await escalate(recovery, issue.id, engineerId, "setup_failed");
    const wait = (await activeAction(issue.id))!;
    // The wait's last slot is spent while the assignee could not take a retry.
    await db.update(issueRecoveryActions).set({ attemptCount: TRANSIENT_INFRA_WAIT_MAX_ATTEMPTS - 1 })
      .where(eq(issueRecoveryActions.id, wait.id));
    await db.update(agents).set({ status: "pending_approval" }).where(eq(agents.id, engineerId));
    await makeDue(wait.id);
    expect((await recovery.reconcileActiveRecoveryActions({ companyId })).escalated).toBe(1);

    expect(await activeAction(issue.id)).toMatchObject({
      id: wait.id,
      ownerType: "board",
      ownerAgentId: null,
      recoveryIssueId: null,
      attemptCount: TRANSIENT_INFRA_WAIT_MAX_ATTEMPTS,
      wakePolicy: expect.objectContaining({ type: "board_escalation", preservesSourceAssignee: true }),
      evidence: expect.objectContaining({ transientInfraWait: expect.objectContaining({ state: "exhausted" }) }),
    });
    const [exhaustedActivity] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, issue.id),
      eq(activityLog.action, "issue.transient_infra_wait_exhausted")));
    expect(exhaustedActivity?.details).toMatchObject({ recoveryOwnerType: "board" });
  });

  it.each([
    ["configuration_incomplete"],
    ["execution_reconciliation_required"],
    ["native_continuation_requires_reconciliation"],
  ])("never enrolls a %s failure in the wait lane", async (errorCode) => {
    const { companyId, prefix, engineerId } = await seedCompany();
    const issue = await createIssue({ companyId, prefix, issueNumber: 1, assigneeAgentId: engineerId });
    const recovery = recoveryService(db, { enqueueWakeup: vi.fn(async () => ({ id: randomUUID() }) as never) });
    await escalate(recovery, issue.id, engineerId, errorCode);
    const action = await activeAction(issue.id);
    expect(action?.wakePolicy).not.toMatchObject({ type: TRANSIENT_INFRA_WAIT_WAKE_POLICY_TYPE });
    expect(action?.ownerType).not.toBe("system");
  });

  describe("auto-resume on agent health recovery", () => {
    async function seedBoardHolds(count: number, engineerStatus: "error" | "paused") {
      const company = await seedCompany({ engineerStatus });
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
      const recovery = recoveryService(db, { enqueueWakeup });
      const issueIds: string[] = [];
      for (let n = 1; n <= count; n += 1) {
        const issue = await createIssue({ ...company, issueNumber: n, assigneeAgentId: company.engineerId });
        await escalate(recovery, issue.id, company.engineerId, "unclassified_run_failure");
        issueIds.push(issue.id);
      }
      return { ...company, enqueueWakeup, recovery, issueIds };
    }

    it.each(["error", "paused"] as const)(
      "resumes Board-owned stranded holds after %s -> idle within the per-pass rate limit",
      async (from) => {
        const total = AGENT_RECOVERY_AUTO_RESUME_PER_PASS + 2;
        const f = await seedBoardHolds(total, from);
        expect((await activeAction(f.issueIds[0]!))?.ownerType).toBe("board");

        // First pass records the unhealthy assignee; nothing resumes while it stays unhealthy.
        const observed = await f.recovery.reconcileActiveRecoveryActions({ companyId: f.companyId });
        expect(observed.requeued).toBe(0);
        expect((await activeAction(f.issueIds[0]!))?.evidence).toMatchObject({
          assigneeAgentHealth: expect.objectContaining({ status: from }),
        });

        await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.engineerId));
        const before = Date.now();
        const first = await f.recovery.reconcileActiveRecoveryActions({ companyId: f.companyId });
        expect(first.requeued).toBe(AGENT_RECOVERY_AUTO_RESUME_PER_PASS);
        expect(first.blockerStallRetryAt).toBeGreaterThan(before);
        expect(f.enqueueWakeup).toHaveBeenCalledTimes(AGENT_RECOVERY_AUTO_RESUME_PER_PASS);

        const second = await f.recovery.reconcileActiveRecoveryActions({ companyId: f.companyId });
        expect(second.requeued).toBe(total - AGENT_RECOVERY_AUTO_RESUME_PER_PASS);

        for (const issueId of f.issueIds) {
          expect(await activeAction(issueId)).toBeNull();
          const [resolved] = await actionsFor(issueId);
          expect(resolved).toMatchObject({ status: "resolved", outcome: "restored",
            resolutionNote: AGENT_HEALTH_RECOVERED_AUTO_RESUME_NOTE });
          expect(await issueService(db).getById(issueId)).toMatchObject({ status: "todo", assigneeAgentId: f.engineerId });
        }
        expect(f.enqueueWakeup).toHaveBeenCalledWith(f.engineerId, expect.objectContaining({
          contextSnapshot: expect.objectContaining({ source: "issue.agent_health_recovered_auto_resume" }),
        }));
      },
    );

    it("resumes a transient_infra_wait hold early once its errored assignee is idle again", async () => {
      const { companyId, prefix, engineerId } = await seedCompany({ engineerStatus: "error" });
      const issue = await createIssue({ companyId, prefix, issueNumber: 1, assigneeAgentId: engineerId });
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }) as never);
      const recovery = recoveryService(db, { enqueueWakeup });
      await escalate(recovery, issue.id, engineerId, "adapter_failed");
      const wait = (await activeAction(issue.id))!;
      expect(wait.evidence).toMatchObject({ assigneeAgentHealth: expect.objectContaining({ status: "error" }) });

      await db.update(agents).set({ status: "idle" }).where(eq(agents.id, engineerId));
      expect((await recovery.reconcileActiveRecoveryActions({ companyId })).requeued).toBe(1);
      const [resumed] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, wait.id));
      expect(resumed).toMatchObject({ status: "resolved", attemptCount: 1,
        resolutionNote: AGENT_HEALTH_RECOVERED_AUTO_RESUME_NOTE });
      expect(await issueService(db).getById(issue.id)).toMatchObject({ status: "todo" });
    });

    it("never auto-resumes a user-blocked task, a task with an open blocker, or a reconciliation-required hold", async () => {
      const f = await seedBoardHolds(3, "error");
      const [userBlocked, dependent, reconciliation] = f.issueIds as [string, string, string];
      await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user", actorId: "board-user-1",
        action: "issue.updated", entityType: "issue", entityId: userBlocked,
        details: { status: "blocked", previousStatus: "in_progress" } });
      const blocker = await createIssue({ ...f, issueNumber: 99, assigneeAgentId: f.engineerId });
      await issueService(db).update(dependent, { blockedByIssueIds: [blocker.id] });
      await db.update(issueRecoveryActions).set({ cause: "native_continuation_requires_reconciliation" })
        .where(eq(issueRecoveryActions.sourceIssueId, reconciliation));

      await f.recovery.reconcileActiveRecoveryActions({ companyId: f.companyId });
      await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.engineerId));
      const pass = await f.recovery.reconcileActiveRecoveryActions({ companyId: f.companyId });
      expect(pass.requeued).toBe(0);
      expect(f.enqueueWakeup).not.toHaveBeenCalled();
      for (const issueId of f.issueIds) {
        expect(await issueService(db).getById(issueId)).toMatchObject({ status: "blocked" });
        expect(await activeAction(issueId)).not.toBeNull();
      }
    });
  });
});
