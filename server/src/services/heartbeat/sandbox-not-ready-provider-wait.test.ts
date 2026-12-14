import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issues,
  type Db,
} from "@paperclipai/db";
import { JsonRpcCallError, type SandboxNotReadyReason } from "@paperclipai/plugin-sdk";
import type { AdapterExecutionContext, AdapterExecutionResult } from "../../adapters/index.js";
import {
  closeTestDatabase,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { logger } from "../../middleware/logger.js";
import { createProcessMetricsRegistry } from "../../process-metrics.js";
import * as environmentOrchestrator from "../environment-run-orchestrator.js";
import {
  ENVIRONMENT_PROVIDER_WAIT_KEY,
  ENVIRONMENT_PROVIDER_WAIT_POLICIES,
  ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
} from "../environment-provider-wait.js";
import { resetEnvironmentProviderWaitCounts } from "../environment-provider-wait-metrics.js";
import { executionFailureRetryCount } from "../execution-recovery-attempt.js";
import { getExecutionBlocker } from "../execution-blocker.js";
import { taskInterruptionPresentation } from "../task-interruption-presentation.js";
import { requestTaskRetry } from "../task-retry.js";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (_input: AdapterExecutionContext): Promise<AdapterExecutionResult> => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Completed after sandbox became Ready.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../../adapters/index.js", async () => {
  const actual = await vi.importActual<typeof import("../../adapters/index.js")>("../../adapters/index.js");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));

import { heartbeatService } from "../heartbeat.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbedded = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbedded("sandbox not-Ready provider-wait lane (APP-2763)", () => {
  let db: Db;
  let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    embedded = await startEmbeddedPostgresTestDatabase("paperclip-sandbox-not-ready-wait-");
    db = createDb(embedded.connectionString);
    await db
      .insert(authUsers)
      .values({
        id: "responsible-user",
        name: "Responsible User",
        email: "responsible@example.test",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflictDoNothing();
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await closeTestDatabase(db, embedded);
  });

  beforeEach(() => {
    resetEnvironmentProviderWaitCounts();
    mockAdapterExecute.mockClear();
  });

  async function seedQueuedIssueRun() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    const issueId = randomUUID();
    const now = new Date();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values({
      id: companyId,
      name: `Test ${issuePrefix}`,
      issuePrefix,
      issueCounter: 1,
      budgetMonthlyCents: 100_000,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "responsible-user",
      status: "active",
      membershipRole: "member",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "SandboxAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId },
      status: "queued",
      runId,
      requestedAt: now,
      updatedAt: now,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
      updatedAt: now,
      createdAt: now,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Wait for Sandbox Ready instead of blocking",
      description: "Verify sandbox-not-ready waits in environment_provider_wait.",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
      startedAt: now,
    });
    await db.update(heartbeatRuns).set({ scopeKind: "issue", issueId }).where(eq(heartbeatRuns.id, runId));

    return { companyId, agentId, runId, issueId };
  }

  function sandboxNotReadyRpcError(reason: SandboxNotReadyReason, detail: string) {
    return new JsonRpcCallError({
      code: -32000,
      message: "Sandbox paperclip-tenant/pc-test did not reach Ready phase within 300000ms",
      data: {
        schema: "paperclip/environment-acquire-error/v1",
        providerDiagnostic: { reason, detail },
      },
    });
  }

  function failAcquireWithNotReady(failures: Array<{ reason: SandboxNotReadyReason; detail: string }>) {
    let index = 0;
    const acquisitions = { refused: 0, delegated: 0 };
    const originalFactory = environmentOrchestrator.environmentRunOrchestrator;
    const spy = vi.spyOn(environmentOrchestrator, "environmentRunOrchestrator").mockImplementation((database, options = {}) => {
      const runtime = originalFactory(database, options).runtime;
      return originalFactory(database, {
        ...options,
        environmentRuntime: {
          ...runtime,
          acquireRunLease: async (input) => {
            if (index < failures.length) {
              const failure = failures[index]!;
              index += 1;
              acquisitions.refused += 1;
              throw sandboxNotReadyRpcError(failure.reason, failure.detail);
            }
            acquisitions.delegated += 1;
            return runtime.acquireRunLease(input);
          },
        },
      });
    });
    return { acquisitions, restore: () => spy.mockRestore() };
  }

  async function runsFor(agentId: string) {
    const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    return rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  async function promoteLatestScheduledRetry(heartbeat: ReturnType<typeof heartbeatService>, agentId: string) {
    const scheduled = (await runsFor(agentId)).filter((run) => run.status === "scheduled_retry");
    expect(scheduled).toHaveLength(1);
    const due = new Date();
    await db.update(heartbeatRuns).set({ scheduledRetryAt: due }).where(eq(heartbeatRuns.id, scheduled[0]!.id));
    await heartbeat.promoteDueScheduledRetries(due);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    return scheduled[0]!;
  }

  async function shiftWaitingSince(agentId: string, elapsedMs: number) {
    const [waiting] = (await runsFor(agentId)).filter((run) => run.status === "scheduled_retry");
    expect(waiting).toMatchObject({ scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON });
    const snapshot = (waiting!.contextSnapshot ?? {}) as Record<string, unknown>;
    const wait = (snapshot[ENVIRONMENT_PROVIDER_WAIT_KEY] ?? {}) as Record<string, unknown>;
    await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: {
          ...snapshot,
          [ENVIRONMENT_PROVIDER_WAIT_KEY]: {
            ...wait,
            waitingSince: new Date(Date.now() - elapsedMs).toISOString(),
          },
        },
      })
      .where(eq(heartbeatRuns.id, waiting!.id));
  }

  async function waitForValue<T>(read: () => Promise<T | null>, timeoutMs = 10_000): Promise<T | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await read();
      if (value !== null) return value;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return null;
  }

  it.each([
    [
      "admission denied",
      "admission_denied" as const,
      "sandbox-memory-limit-contract denied pod",
      "admission denied: sandbox-memory-limit-contract denied pod",
    ],
    [
      "init-container crash loop",
      "crash_loop" as const,
      "seed-nix CrashLoopBackOff",
      "container crash loop: seed-nix CrashLoopBackOff",
    ],
  ])(
    "re-queues %s in environment_provider_wait without blocking the issue or setting the agent to error, then succeeds when Ready",
    async (_label, reason, detail, expectedCause) => {
      const { companyId, agentId, runId, issueId } = await seedQueuedIssueRun();
      const warnSpy = vi.spyOn(logger, "warn");
      const errorSpy = vi.spyOn(logger, "error");
      const lease = failAcquireWithNotReady([
        { reason, detail },
        { reason, detail },
      ]);
      try {
        const heartbeat = heartbeatService(db);
        await heartbeat.resumeQueuedRuns();
        await heartbeat.drainActiveRunExecutions();

        const afterFirst = await runsFor(agentId);
        expect(afterFirst.map((r) => [r.status, r.errorCode, r.scheduledRetryReason])).toEqual([
          ["failed", "environment_provider_unavailable", null],
          ["scheduled_retry", null, ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON],
        ]);
        // Enters uncharged environment_provider_wait immediately: zero failure retries charged.
        expect(executionFailureRetryCount(afterFirst[1]!)).toBe(0);
        expect(afterFirst[1]).toMatchObject({ retryOfRunId: runId, scheduledRetryAttempt: 1 });

        const [issueAfterFirst] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(issueAfterFirst).toMatchObject({ status: "in_progress", executionRunId: afterFirst[1]!.id });
        const [agentAfterFirst] = await db.select().from(agents).where(eq(agents.id, agentId));
        expect(agentAfterFirst?.status).toBe("idle");
        expect(await getExecutionBlocker(db, companyId, issueId)).toBeNull();

        const waitingPresentation = await taskInterruptionPresentation(db, issueAfterFirst!);
        expect(waitingPresentation).toMatchObject({
          state: "working",
          canRetry: false,
          retryWait: {
            reason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
            message: expect.stringContaining(expectedCause),
          },
        });

        // Second attempt also times out: still waiting, backoff increases to 2 min, still uncharged.
        await promoteLatestScheduledRetry(heartbeat, agentId);
        const afterSecond = await runsFor(agentId);
        expect(afterSecond.map((r) => [r.status, r.scheduledRetryReason])).toEqual([
          ["failed", null],
          ["failed", ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON],
          ["scheduled_retry", ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON],
        ]);
        expect(executionFailureRetryCount(afterSecond[2]!)).toBe(0);
        expect(afterSecond[2]!.scheduledRetryAt!.getTime() - afterSecond[2]!.createdAt.getTime())
          .toBeGreaterThanOrEqual(ENVIRONMENT_PROVIDER_WAIT_POLICIES.sandbox_not_ready.delaysMs[1]! - 1_000);

        const [issueAfterSecond] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(issueAfterSecond?.status).toBe("in_progress");
        const [agentAfterSecond] = await db.select().from(agents).where(eq(agents.id, agentId));
        expect(agentAfterSecond?.status).toBe("idle");

        // Visibility: metric incremented on both waits, environment_provider_wait logged, run event recorded,
        // and PaperclipSandboxLeaseTimeouts log line emitted on every attempt.
        const metricsText = await createProcessMetricsRegistry().metrics();
        expect(metricsText).toContain(
          `paperclip_environment_provider_unavailable_total{outcome="requeued",reason="${reason}"} 2`,
        );
        const waitLogs = warnSpy.mock.calls.filter(
          (call) => (call[0] as Record<string, unknown> | undefined)?.event === ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
        );
        expect(waitLogs).toHaveLength(2);
        const leaseTimeoutAlertLines = errorSpy.mock.calls.filter((call) => {
          const obj = call[0] as { err?: { message?: string } } | undefined;
          const msg = call[1];
          return (
            msg === "heartbeat execution setup failed" &&
            typeof obj?.err?.message === "string" &&
            obj.err.message.includes("Failed to acquire lease for environment") &&
            obj.err.message.includes("did not reach Ready phase")
          );
        });
        expect(leaseTimeoutAlertLines).toHaveLength(2);

        const run1Events = await db
          .select()
          .from(heartbeatRunEvents)
          .where(eq(heartbeatRunEvents.runId, runId));
        expect(
          run1Events.some(
            (ev) =>
              ev.eventType === "lifecycle" &&
              (ev.payload as Record<string, unknown> | null)?.event === ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON &&
              ev.message?.includes(expectedCause),
          ),
        ).toBe(true);

        // Platform recovers on third attempt: run succeeds without ever blocking the issue or erroring the agent.
        const retriedRun = await promoteLatestScheduledRetry(heartbeat, agentId);
        const settled = await runsFor(agentId);
        const successors = settled.filter((r) => r.retryOfRunId === afterSecond[1]!.id);
        expect(successors).toHaveLength(1);
        expect(successors[0]).toMatchObject({ id: retriedRun.id, status: "succeeded" });
        expect(mockAdapterExecute).toHaveBeenCalled();
        expect(lease.acquisitions.refused).toBe(2);
        expect(lease.acquisitions.delegated).toBeGreaterThanOrEqual(1);

        const [finalIssue] = await db.select().from(issues).where(eq(issues.id, issueId));
        expect(finalIssue?.status).not.toBe("blocked");
        const [finalAgent] = await db.select().from(agents).where(eq(agents.id, agentId));
        expect(finalAgent?.status).not.toBe("error");
        const recoveryActions = await db
          .select()
          .from(issueRecoveryActions)
          .where(eq(issueRecoveryActions.sourceIssueId, issueId));
        expect(recoveryActions.filter((a) => a.kind === "stranded_assigned_issue")).toEqual([]);
      } finally {
        lease.restore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    },
    60_000,
  );

  it("waits past 30 min up to the ~1 h bound, then escalates once naming the last cause", async () => {
    const { companyId, agentId, issueId } = await seedQueuedIssueRun();
    const lease = failAcquireWithNotReady([
      { reason: "crash_loop", detail: "seed-nix CrashLoopBackOff" },
      { reason: "admission_denied", detail: "sandbox-memory-limit-contract denied pod" },
      { reason: "admission_denied", detail: "sandbox-memory-limit-contract denied pod" },
    ]);
    try {
      const heartbeat = heartbeatService(db);
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();

      // At 35 minutes (past the 30 min default ceiling, inside the 1 h sandbox_not_ready ceiling),
      // the wait lane must STILL re-queue instead of exhausting.
      await shiftWaitingSince(agentId, 35 * 60_000);
      await promoteLatestScheduledRetry(heartbeat, agentId);
      const midWait = await runsFor(agentId);
      expect(midWait.at(-1)).toMatchObject({
        status: "scheduled_retry",
        scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
        scheduledRetryAttempt: 2,
      });

      // Past the 1 h bound: exhausts and escalates once, naming the last cause.
      await shiftWaitingSince(agentId, ENVIRONMENT_PROVIDER_WAIT_POLICIES.sandbox_not_ready.ceilingMs! + 1_000);
      await promoteLatestScheduledRetry(heartbeat, agentId);

      const exhausted = await runsFor(agentId);
      expect(exhausted.map((r) => [r.status, r.errorCode])).toEqual([
        ["failed", "environment_provider_unavailable"],
        ["failed", "environment_provider_unavailable"],
        ["failed", "environment_provider_unavailable"],
      ]);
      expect(mockAdapterExecute).not.toHaveBeenCalled();

      const blocked = await waitForValue(async () => {
        const [row] = await db.select().from(issues).where(eq(issues.id, issueId));
        return row?.status === "blocked" ? row : null;
      });
      expect(blocked).not.toBeNull();

      // Agent stays idle (consistent with APP-2439).
      const [agentRow] = await db.select().from(agents).where(eq(agents.id, agentId));
      expect(agentRow?.status).toBe("idle");

      // Exactly one escalation action and one escalation comment naming the last cause.
      const actions = await db
        .select()
        .from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, issueId));
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({ ownerType: "system", cause: "environment_provider_unavailable" });

      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
      expect(comments).toHaveLength(1);
      expect((comments[0]!.presentation as { title?: string } | null)?.title).toBe("Sandbox did not become Ready");
      expect(comments[0]!.body).toContain(
        "Sandbox did not become Ready for 1 h: admission denied: sandbox-memory-limit-contract denied pod",
      );

      // Run/issue providerFailure.message also names the last cause and offers Retry.
      const presentation = await taskInterruptionPresentation(db, blocked!);
      expect(presentation).toMatchObject({
        state: "failed",
        responsibility: "system",
        canRetry: true,
        providerFailure: {
          category: "timeout",
          providerCode: "admission_denied",
          message: expect.stringContaining(
            "Sandbox did not become Ready for 1 h: admission denied: sandbox-memory-limit-contract denied pod",
          ),
        },
      });

      const metricsText = await createProcessMetricsRegistry().metrics();
      expect(metricsText).toContain(
        'paperclip_environment_provider_unavailable_total{outcome="requeued",reason="crash_loop"} 1',
      );
      expect(metricsText).toContain(
        'paperclip_environment_provider_unavailable_total{outcome="requeued",reason="admission_denied"} 1',
      );
      expect(metricsText).toContain(
        'paperclip_environment_provider_unavailable_total{outcome="exhausted",reason="admission_denied"} 1',
      );

      // Manual Retry works once platform recovers.
      const receipt = await requestTaskRetry({
        db,
        companyId,
        issueId,
        actorId: "responsible-user",
        idempotencyKey: randomUUID(),
        observedRunId: presentation!.observedRunId,
      });
      expect(receipt.accepted).toBe(true);
      await heartbeat.resumeTaskRetry(companyId, receipt.requestId!);
      await heartbeat.drainActiveRunExecutions();
      const succeeded = await waitForValue(
        async () => (await runsFor(agentId)).find((r) => r.status === "succeeded") ?? null,
      );
      expect(succeeded).not.toBeNull();
      expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
    } finally {
      lease.restore();
    }
  }, 60_000);
});
