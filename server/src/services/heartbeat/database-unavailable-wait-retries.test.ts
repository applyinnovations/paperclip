import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { closeTestDatabase, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { logger } from "../../middleware/logger.js";
import { createRunDispatch } from "../../modules/run-dispatch/index.js";
import { startProcessMetricsServer } from "../../process-metrics.js";
import { createAgentIdentityRedactor } from "../agent-identity-redaction.js";
import {
  DATABASE_UNAVAILABLE_CODE,
  DATABASE_UNAVAILABLE_EXHAUSTED_REASON,
  DATABASE_UNAVAILABLE_WAIT,
  DATABASE_UNAVAILABLE_WAIT_KEY,
  DATABASE_UNAVAILABLE_WAIT_RETRY_REASON,
} from "../database-unavailable-wait.js";
import { resetEnvironmentProviderWaitCounts } from "../environment-provider-wait-metrics.js";
import { buildStrandedRecoveryEscalationNotice } from "../recovery/stranded-notice.js";
import * as usageReceipts from "../usage-receipts.js";
import { createHeartbeatAgentStatus } from "./agent-status.js";
import { createHeartbeatRetries, type HeartbeatRetryDependencies } from "./retries.js";
import { createHeartbeatRunCompletion, type CompleteHeartbeatRunInput, type HeartbeatRunCompletionDependencies } from "./run-completion.js";
import { createHeartbeatLifecycle, type HeartbeatLifecycleDependencies } from "./run-lifecycle.js";
import { createHeartbeatRunPreparation } from "./run-preparation.js";
import { createHeartbeatRunState, getAdapterSessionCodec } from "./run-state.js";
import { buildEffectiveRunSessionConfigMetadata, WorkspaceValidationFailure } from "./workspaces.js";

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../run-failure-report.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../run-failure-report.js")>();
  return { ...actual, reportRunFailure: vi.fn(actual.reportRunFailure) };
});

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported && !process.env.PAPERCLIP_TEST_DATABASE_URL)("database_unavailable_wait end-to-end bootstrap recovery", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;

  beforeAll(async () => {
    vi.spyOn(usageReceipts, "indexPendingUsageReceipts").mockResolvedValue(new Map());
    vi.spyOn(usageReceipts, "recoverPendingRunUsageReceipts").mockResolvedValue([]);
    const external = process.env.PAPERCLIP_TEST_DATABASE_URL;
    if (external) {
      db = createDb(external);
    } else {
      database = await startEmbeddedPostgresTestDatabase("paperclip-db-unavailable-wait");
      db = createDb(database.connectionString);
    }
    await db.execute(sql`set client_min_messages = warning`);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await closeTestDatabase(db, database);
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    resetEnvironmentProviderWaitCounts();
    await db.execute(sql`truncate table companies restart identity cascade`);
  });

  async function createHarness(options?: { issueStatus?: "todo" | "in_progress"; now?: () => Date; issuePrefix?: string }) {
    const [company] = await db.insert(companies).values({ name: "DB Wait Co", issuePrefix: options?.issuePrefix ?? "DBW" }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company.id,
      name: "Builder",
      adapterType: "process",
      status: "running",
      lifecycleState: "ready",
    }).returning();
    const [issue] = await db.insert(issues).values({
      companyId: company.id,
      title: "Survive transient Postgres 53300",
      status: options?.issueStatus ?? "in_progress",
      assigneeAgentId: agent.id,
      responsibleUserId: "user-1",
    }).returning();
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId: company.id,
      agentId: agent.id,
      source: "assignment",
      status: "claimed",
      payload: { issueId: issue.id },
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: company.id,
      agentId: agent.id,
      scopeKind: "issue",
      issueId: issue.id,
      responsibleUserId: "user-1",
      wakeupRequestId: wake.id,
      status: "running",
      runtimeMode: "legacy",
      contextSnapshot: { issueId: issue.id, taskId: issue.id, wakeReason: "issue_assigned" },
    }).returning();
    await db.update(issues).set({ executionRunId: run.id }).where(eq(issues.id, issue.id));

    const state = createHeartbeatRunState(db);
    const preparation = createHeartbeatRunPreparation(db);
    const agentStatus = createHeartbeatAgentStatus(db);
    const finalizeAgentStatus = vi.fn(agentStatus.finalizeAgentStatus);
    const releaseIssueExecutionAndPromote = vi.fn(async (targetRun: { id: string; companyId: string }) => {
      await db.update(issues).set({ executionRunId: null })
        .where(and(eq(issues.companyId, targetRun.companyId), eq(issues.executionRunId, targetRun.id)));
    });
    const lifecycleDeps = {
      ...state,
      ...preparation,
      issuesSvc: { addComment: vi.fn(), listReviewAttention: vi.fn() },
      recovery: { escalateStrandedAssignedIssue: vi.fn() },
      companySkills: { completeTestRunForIssue: vi.fn() },
      budgets: { getInvocationBlock: vi.fn(async () => null) },
      treeControlSvc: { getActivePauseHoldGate: vi.fn(async () => null) },
      enqueueWakeup: vi.fn(),
      getCurrentUserRedactionOptions: vi.fn<HeartbeatLifecycleDependencies["getCurrentUserRedactionOptions"]>(async () => ({ enabled: false })),
      getAgentInvokability: vi.fn<HeartbeatLifecycleDependencies["getAgentInvokability"]>(async () => ({ invokable: true })),
      emitTerminalAgentTaskRun: vi.fn(),
      budgetHooks: {},
    } satisfies HeartbeatLifecycleDependencies;
    const lifecycle = createHeartbeatLifecycle(db, lifecycleDeps);
    const retryDeps = {
      runDispatch: createRunDispatch(db),
      getAgent: state.getAgent,
      getRun: state.getRun,
      resolveSessionBeforeForWakeup: state.resolveSessionBeforeForWakeup,
      resolveResponsibleUserIdForRunContext: preparation.resolveResponsibleUserIdForRunContext,
      getAgentInvokability: lifecycleDeps.getAgentInvokability,
      appendRunEvent: lifecycle.appendRunEvent,
      escalatePlanApprovalResumeFailureNeedsAttention: vi.fn(async () => null),
      recordPlanApprovalResumeFailureRetry: vi.fn(async () => null),
      setRunStatusIfRunning: lifecycle.setRunStatusIfRunning,
      setWakeupStatus: lifecycle.setWakeupStatus,
      releaseIssueExecutionAndPromote,
      finalizeAgentStatus,
      getWorktreeExecutionCutoff: async () => null,
      applyRunDispatchPostCommitEffects: vi.fn(),
    } satisfies HeartbeatRetryDependencies;
    const retries = createHeartbeatRetries(db, retryDeps);
    const scheduleBoundedRetryForRun = vi.fn((
      targetRun: typeof heartbeatRuns.$inferSelect,
      targetAgent: typeof agents.$inferSelect,
      opts?: Parameters<typeof retries.scheduleBoundedRetryForRun>[2],
    ) => retries.scheduleBoundedRetryForRun(targetRun, targetAgent, {
      ...(options?.now ? { now: options.now() } : {}),
      ...opts,
    }));

    const completionDeps = {
      ...state,
      ...lifecycle,
      classifyAndPersistRunLiveness: vi.fn<HeartbeatRunCompletionDependencies["classifyAndPersistRunLiveness"]>(async (r) => r),
      completeSkillTestRunForHeartbeatOutcome: vi.fn(async () => null),
      refreshContinuationSummaryForRun: vi.fn(async () => null),
      findRunIssueComment: vi.fn(async () => null),
      findLatestCompletedFinalAgentMessage: vi.fn(async () => null),
      finalizeIssueCommentPolicy: vi.fn<HeartbeatRunCompletionDependencies["finalizeIssueCommentPolicy"]>(async () => ({ outcome: "not_applicable", queuedRun: null })),
      handleIssueReviewPathDisposition: vi.fn(async () => undefined),
      handleRunLivenessContinuation: vi.fn(async () => undefined),
      handleSuccessfulRunHandoff: vi.fn(async () => undefined),
      updateRuntimeState: vi.fn(async () => undefined),
      scheduleBoundedRetryForRun,
      scheduleInteractionContinuationInfrastructureRetryIfEligible: vi.fn(async () => null),
      timerClaimWasFirstHeartbeat: vi.fn(() => undefined),
      releaseIssueExecutionAndPromote,
      finalizeAgentStatus,
      enqueueWakeup: vi.fn(),
      issuesSvc: { addComment: vi.fn() },
      recovery: {
        reconcileLegacyContinuation: vi.fn<HeartbeatRunCompletionDependencies["recovery"]["reconcileLegacyContinuation"]>(),
        reconcileResolvedDependencyWakeBackstop: vi.fn<HeartbeatRunCompletionDependencies["recovery"]["reconcileResolvedDependencyWakeBackstop"]>(),
      },
      getCurrentUserRedactionOptions: lifecycleDeps.getCurrentUserRedactionOptions,
      budgetHooks: {},
      runLogStore: { finalize: vi.fn<HeartbeatRunCompletionDependencies["runLogStore"]["finalize"]>(async () => ({ bytes: 64, sha256: "abc", compressed: false })) },
      traceStore: { finalize: vi.fn<HeartbeatRunCompletionDependencies["traceStore"]["finalize"]>() },
      processRunCancellationSettlements: new Map(),
      failedProcessRunCancellations: new Map(),
    } satisfies HeartbeatRunCompletionDependencies;
    const completion = createHeartbeatRunCompletion(db, completionDeps);

    return {
      company,
      agent,
      issue,
      run,
      completion,
      retries,
      finalizeAgentStatus,
      releaseIssueExecutionAndPromote,
      scheduleBoundedRetryForRun,
    };
  }

  it("re-queues 53300 bootstrap failures with exponential backoff, keeps issue active and agent idle, records /metrics and logs, and succeeds once DB recovers", async () => {
    const start = new Date("2026-12-01T09:22:00.000Z");
    let currentTime = new Date(start.getTime());
    const h = await createHarness({ issueStatus: "in_progress", now: () => currentTime });
    const errorLogSpy = vi.spyOn(logger, "error");
    const warnLogSpy = vi.spyOn(logger, "warn");
    const metricsServer = await startProcessMetricsServer({ config: { port: 0, host: "127.0.0.1" } });
    const { port } = metricsServer.address() as AddressInfo;
    const scrape = async () => (await fetch(`http://127.0.0.1:${port}/metrics`)).text();

    try {
      const pg53300 = Object.assign(new Error('too many connections for role "paperclip"'), { code: "53300" });
      await h.completion.failRunSetup({
        run: h.run,
        runId: h.run.id,
        outerErr: pg53300,
        signal: new AbortController().signal,
        providerDispatchStarted: false,
        identityRedactor: createAgentIdentityRedactor("secret"),
        readFailureReportSecrets: () => [],
      });

      // 1. Original run classified as database_unavailable before provider work started.
      const [failedFirst] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, h.run.id));
      expect(failedFirst).toMatchObject({
        status: "failed",
        errorCode: DATABASE_UNAVAILABLE_CODE,
        resultJson: {
          databaseUnavailable: { code: "53300", cause: "connection_limit" },
          executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        },
      });

      // 2. Loki alert log line ("heartbeat execution setup failed" + "too many connections") remains intact.
      const setupLog = errorLogSpy.mock.calls.find((call) => call[1] === "heartbeat execution setup failed");
      expect(setupLog).toBeDefined();
      expect(JSON.stringify(setupLog![0])).toContain("too many connections");

      // 3. Run was re-queued in the uncharged database_unavailable_wait lane with 30s initial backoff.
      const [retryRun1] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, h.run.id));
      expect(retryRun1).toMatchObject({
        status: "scheduled_retry",
        scheduledRetryReason: DATABASE_UNAVAILABLE_WAIT_RETRY_REASON,
        scheduledRetryAttempt: 1,
      });
      expect(retryRun1!.scheduledRetryAt!.getTime() - start.getTime()).toBe(30_000);
      expect(retryRun1!.contextSnapshot).toMatchObject({
        executionRetryAccounting: { version: 1, failureRetries: 0, maxTurnContinuations: 0, databaseWaits: 1 },
        [DATABASE_UNAVAILABLE_WAIT_KEY]: { waitingSince: start.toISOString(), cause: "connection_limit" },
      });

      // 4. Issue stays in_progress (never blocked) and points at the scheduled retry.
      const [issueAfterFirst] = await db.select().from(issues).where(eq(issues.id, h.issue.id));
      expect(issueAfterFirst).toMatchObject({ status: "in_progress", executionRunId: retryRun1!.id });

      // 5. Agent is NOT put in error, and finalizeAgentStatus was NOT called with "failed".
      const [agentAfterFirst] = await db.select().from(agents).where(eq(agents.id, h.agent.id));
      expect(agentAfterFirst).toMatchObject({ status: "idle", errorReason: null });
      expect(h.finalizeAgentStatus).not.toHaveBeenCalledWith(h.agent.id, "failed", expect.anything(), expect.anything());

      // 6. Visible on /metrics, structured warn logs, and run timeline.
      expect(await scrape()).toContain('paperclip_environment_provider_unavailable_total{outcome="requeued",reason="database_unavailable"} 1');
      expect(warnLogSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "database_unavailable_wait",
          outcome: "requeued",
          reason: DATABASE_UNAVAILABLE_CODE,
          cause: "connection_limit",
          runId: h.run.id,
          retryRunId: retryRun1!.id,
          attempt: 1,
        }),
        expect.stringContaining("database_unavailable_wait"),
      );
      const firstTimelineEvents = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, h.run.id));
      expect(firstTimelineEvents.some((ev) =>
        ev.eventType === "lifecycle"
        && ev.message?.includes("database-unavailable wait retry 1/")
        && (ev.payload as Record<string, unknown> | null)?.retryReason === DATABASE_UNAVAILABLE_WAIT_RETRY_REASON,
      )).toBe(true);

      // Re-scheduling the same failed run reuses the existing retry without double-counting /metrics.
      const duplicate = await h.retries.scheduleBoundedRetryForRun(failedFirst!, agentAfterFirst!, { now: currentTime });
      expect(duplicate).toMatchObject({ outcome: "scheduled", reusedExisting: true, run: { id: retryRun1!.id } });
      expect(await scrape()).toContain('paperclip_environment_provider_unavailable_total{outcome="requeued",reason="database_unavailable"} 1');

      // 7. Second attempt also hits 53300 -> backs off exponentially to 60s, still uncharged and agent still idle.
      currentTime = new Date(start.getTime() + 30_000);
      await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, retryRun1!.id));
      await db.update(agents).set({ status: "running" }).where(eq(agents.id, h.agent.id));
      const [runningRetry1] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retryRun1!.id));
      await h.completion.failRunSetup({
        run: runningRetry1!,
        runId: runningRetry1!.id,
        outerErr: new Error("Failed query: select 1", { cause: pg53300 }),
        signal: new AbortController().signal,
        providerDispatchStarted: false,
        identityRedactor: createAgentIdentityRedactor("secret"),
        readFailureReportSecrets: () => [],
      });

      const [retryRun2] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, retryRun1!.id));
      expect(retryRun2).toMatchObject({
        status: "scheduled_retry",
        scheduledRetryReason: DATABASE_UNAVAILABLE_WAIT_RETRY_REASON,
        scheduledRetryAttempt: 2,
      });
      expect(retryRun2!.scheduledRetryAt!.getTime() - currentTime.getTime()).toBe(60_000);
      expect(retryRun2!.contextSnapshot).toMatchObject({
        executionRetryAccounting: { version: 1, failureRetries: 0, maxTurnContinuations: 0, databaseWaits: 2 },
      });
      expect(await scrape()).toContain('paperclip_environment_provider_unavailable_total{outcome="requeued",reason="database_unavailable"} 2');
      const [agentAfterSecond] = await db.select().from(agents).where(eq(agents.id, h.agent.id));
      expect(agentAfterSecond).toMatchObject({ status: "idle", errorReason: null });

      // 8. Database recovers -> next attempt succeeds cleanly.
      currentTime = new Date(currentTime.getTime() + 60_000);
      await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, retryRun2!.id));
      await db.update(agents).set({ status: "running" }).where(eq(agents.id, h.agent.id));
      const [runningRetry2] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retryRun2!.id));
      const completeInput: CompleteHeartbeatRunInput = {
        run: runningRetry2!,
        agent: agentAfterSecond!,
        issueId: h.issue.id,
        issueRef: { workMode: "standard", identifier: "DBW-1", title: h.issue.title },
        signal: new AbortController().signal,
        output: {
          handle: { store: "local_file", logRef: "test-log" },
          outputProgressState: { pending: null },
          flushOutputProgress: vi.fn(async () => undefined),
          stdoutExcerpt: "done",
          stderrExcerpt: "",
        },
        session: {
          runtimeForAdapter: { sessionId: null, sessionDisplayId: null },
          previousSessionParams: null,
          taskKey: h.issue.id,
          configuredModel: "test-model",
          sessionConfigMetadata: await buildEffectiveRunSessionConfigMetadata({
            adapterType: agentAfterSecond!.adapterType,
            effectiveAdapterConfig: {},
            agentRuntimeConfig: {},
            issueOverrides: null,
            workspaceConfig: null,
            environment: null,
            environmentEnv: null,
            projectEnv: null,
            routineEnv: null,
            runtimeSkills: [],
          }),
        },
        readFailureReportSecrets: () => [],
        adapterResult: {
          exitCode: 0,
          signal: null,
          timedOut: false,
          sessionId: "session-1",
          sessionParams: { sessionId: "session-1" },
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5 },
          usageBasis: "per_run",
          costUsd: 0.001,
          provider: "test",
          model: "test-model",
          resultJson: { finalResponse: "Completed after DB recovered." },
        },
        sessionCodec: getAdapterSessionCodec(agentAfterSecond!.adapterType),
        taskSessionForRun: null,
        sessionCompaction: { rotate: false, reason: null },
        configFreshnessResultMetadata: { version: 1 },
        runLedgerScope: {},
        currentUserRedactionOptions: { enabled: false },
        providerTraceCapture: false,
        onProviderTraceFinalized: vi.fn(),
        issueContext: null,
        onLog: vi.fn(async () => undefined),
      };
      await h.completion.completeRun(completeInput);
      const [succeeded] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retryRun2!.id));
      expect(succeeded).toMatchObject({ status: "succeeded", errorCode: null });
      const [finalIssue] = await db.select().from(issues).where(eq(issues.id, h.issue.id));
      expect(finalIssue!.status).not.toBe("blocked");
    } finally {
      errorLogSpy.mockRestore();
      warnLogSpy.mockRestore();
      await new Promise<void>((resolve) => metricsServer.close(() => resolve()));
    }
  });

  it("leaves non-DB setup failures (workspace_validation_failed and non-DB ECONNREFUSED) on today's path unchanged", async () => {
    const h = await createHarness({ issueStatus: "todo" });
    const metricsServer = await startProcessMetricsServer({ config: { port: 0, host: "127.0.0.1" } });
    const { port } = metricsServer.address() as AddressInfo;
    const scrape = async () => (await fetch(`http://127.0.0.1:${port}/metrics`)).text();

    try {
      await h.completion.failRunSetup({
        run: h.run,
        runId: h.run.id,
        outerErr: new WorkspaceValidationFailure("Workspace path missing", {
          workspaceValidation: { reason: "workspace_missing", reasonCode: "missing_dir" },
        }),
        signal: new AbortController().signal,
        providerDispatchStarted: false,
        identityRedactor: createAgentIdentityRedactor("secret"),
        readFailureReportSecrets: () => [],
      });

      const [failed] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, h.run.id));
      expect(failed).toMatchObject({ status: "failed", errorCode: "workspace_validation_failed" });
      expect(h.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
      expect(h.finalizeAgentStatus).toHaveBeenCalledWith(h.agent.id, "failed", expect.any(String), expect.any(Object));
      const [agentAfter] = await db.select().from(agents).where(eq(agents.id, h.agent.id));
      expect(agentAfter).toMatchObject({ status: "error" });
      expect(await scrape()).not.toContain('reason="database_unavailable"');

      // Also confirm ECONNREFUSED to a non-DB host (:443) does not enter the DB wait lane.
      const h2 = await createHarness({ issueStatus: "todo", issuePrefix: "DBX" });
      const nonDbRefused = Object.assign(new Error("connect ECONNREFUSED 10.96.0.1:443"), {
        code: "ECONNREFUSED",
        address: "10.96.0.1",
        port: 443,
      });
      await h2.completion.failRunSetup({
        run: h2.run,
        runId: h2.run.id,
        outerErr: nonDbRefused,
        signal: new AbortController().signal,
        providerDispatchStarted: false,
        identityRedactor: createAgentIdentityRedactor("secret"),
        readFailureReportSecrets: () => [],
      });
      const [failedNonDb] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, h2.run.id));
      expect(failedNonDb).toMatchObject({ status: "failed", errorCode: "setup_failed" });
      expect(h2.scheduleBoundedRetryForRun).not.toHaveBeenCalled();
      expect(await scrape()).not.toContain('reason="database_unavailable"');
    } finally {
      await new Promise<void>((resolve) => metricsServer.close(() => resolve()));
    }
  });

  it("escalates with a DB-unavailable reason, increments exhaustion /metrics, and stops re-queuing once the ~1h wait budget is exhausted", async () => {
    const start = new Date("2026-12-01T09:22:00.000Z");
    const afterCeiling = new Date(start.getTime() + DATABASE_UNAVAILABLE_WAIT.ceilingMs + 1_000);
    const h = await createHarness({ issueStatus: "in_progress", now: () => afterCeiling });
    const warnLogSpy = vi.spyOn(logger, "warn");
    const metricsServer = await startProcessMetricsServer({ config: { port: 0, host: "127.0.0.1" } });
    const { port } = metricsServer.address() as AddressInfo;
    const scrape = async () => (await fetch(`http://127.0.0.1:${port}/metrics`)).text();

    try {
      // Simulate the final attempt arriving after the 1-hour wait ceiling has elapsed.
      const [exhaustingRun] = await db.update(heartbeatRuns).set({
        scheduledRetryReason: DATABASE_UNAVAILABLE_WAIT_RETRY_REASON,
        scheduledRetryAttempt: 10,
        contextSnapshot: {
          ...h.run.contextSnapshot,
          [DATABASE_UNAVAILABLE_WAIT_KEY]: { waitingSince: start.toISOString(), cause: "connection_limit" },
          executionRetryAccounting: { version: 1, failureRetries: 0, maxTurnContinuations: 0, databaseWaits: 10 },
        },
      }).where(eq(heartbeatRuns.id, h.run.id)).returning();

      const pg53300 = Object.assign(new Error('too many connections for role "paperclip"'), { code: "53300" });
      await h.completion.failRunSetup({
        run: exhaustingRun!,
        runId: exhaustingRun!.id,
        outerErr: pg53300,
        signal: new AbortController().signal,
        providerDispatchStarted: false,
        identityRedactor: createAgentIdentityRedactor("secret"),
        readFailureReportSecrets: () => [],
      });

      // No further retry run is scheduled.
      const retryChildren = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, exhaustingRun!.id));
      expect(retryChildren).toHaveLength(0);

      // Run timeline records the exhaustion naming the database.
      const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, exhaustingRun!.id));
      expect(events.some((ev) =>
        ev.eventType === "lifecycle"
        && ev.message?.toLowerCase().includes(DATABASE_UNAVAILABLE_EXHAUSTED_REASON)
        && (ev.payload as Record<string, unknown> | null)?.retryReason === DATABASE_UNAVAILABLE_WAIT_RETRY_REASON,
      )).toBe(true);

      // /metrics counts exhaustion under reason="database_unavailable" and logs a structured warning.
      expect(await scrape()).toContain('paperclip_environment_provider_unavailable_total{outcome="exhausted",reason="database_unavailable"} 1');
      expect(warnLogSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "database_unavailable_wait",
          outcome: "exhausted",
          reason: DATABASE_UNAVAILABLE_CODE,
          cause: "connection_limit",
          runId: exhaustingRun!.id,
        }),
        expect.stringContaining(DATABASE_UNAVAILABLE_EXHAUSTED_REASON),
      );

      // Execution lock is released without suppressing recovery, and agent finalizes as failed on exhaustion.
      expect(h.releaseIssueExecutionAndPromote).toHaveBeenCalledWith(
        expect.objectContaining({ id: exhaustingRun!.id }),
        expect.objectContaining({ suppressImmediateRecovery: false }),
      );
      expect(h.finalizeAgentStatus).toHaveBeenCalledWith(h.agent.id, "failed", expect.any(String), expect.any(Object));

      // Stranded recovery escalation notice names the database unavailability.
      const notice = buildStrandedRecoveryEscalationNotice({
        recoveryActionId: randomUUID(),
        recoveryOwner: null,
        sourceRun: {
          id: exhaustingRun!.id,
          agentId: h.agent.id,
          status: "failed",
          errorCode: DATABASE_UNAVAILABLE_CODE,
          errorSummary: 'too many connections for role "paperclip"',
        },
      });
      expect(notice.presentation.title).toContain("Database unavailable");
      expect(notice.body).toContain("database was unavailable for ~1h at run setup");
    } finally {
      warnLogSpy.mockRestore();
      await new Promise<void>((resolve) => metricsServer.close(() => resolve()));
    }
  });
});
