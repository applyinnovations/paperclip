import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentLeases,
  environments,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  environmentAcquireErrorData,
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  PluginEnvironmentAcquisitionError,
} from "@paperclipai/plugin-sdk";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeTestDatabase,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import { logger } from "../../middleware/logger.js";
import { createRunDispatch, type PostCommitEffect } from "../../modules/run-dispatch/index.js";
import { parkEnvironmentProviderWaitInTx } from "../../modules/run-dispatch/adapters/environment-provider-wait.js";
import { createAgentIdentityRedactor } from "../agent-identity-redaction.js";
import { AUTO_WAKE_NON_INVOKABLE_AGENT_STATUSES } from "../attention-source-eligibility.js";
import {
  EnvironmentProviderUnavailableError,
  readTransientLeaseAcquisitionFailure,
} from "../environment-provider-unavailable-error.js";
import {
  ENVIRONMENT_PROVIDER_WAIT,
  ENVIRONMENT_PROVIDER_WAIT_KEY,
  ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
} from "../environment-provider-wait.js";
import {
  environmentProviderWaitCounts,
  resetEnvironmentProviderWaitCounts,
} from "../environment-provider-wait-metrics.js";
import { EnvironmentRunError } from "../environment-run-orchestrator.js";
import {
  executionFailureRetryCount,
  executionRetryAccounting,
} from "../execution-recovery-attempt.js";
import { classifyAutomaticRunOutcome } from "../recovery/automatic-run-brake.js";
import { buildStrandedRecoveryEscalationNotice } from "../recovery/stranded-notice.js";
import { loadLatestInterruptionRuns } from "../task-interruption-loaders.js";
import { projectTaskInterruption } from "../task-interruption-presentation.js";
import { createHeartbeatAgentStatus } from "./agent-status.js";
import { createHeartbeatRetries, type HeartbeatRetryDependencies } from "./retries.js";
import {
  createHeartbeatRunCompletion,
  type HeartbeatRunCompletionDependencies,
} from "./run-completion.js";
import { createHeartbeatRunControl } from "./run-control.js";
import { createHeartbeatLifecycle, type HeartbeatLifecycleDependencies } from "./run-lifecycle.js";
import { createHeartbeatRunPreparation } from "./run-preparation.js";
import { createHeartbeatRunState } from "./run-state.js";
import { callbacks as controlCallbacks } from "./__tests__/run-control-fixtures.js";

vi.mock("../live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../run-failure-report.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../run-failure-report.js")>();
  return { ...actual, reportRunFailure: vi.fn(async () => undefined) };
});

const embeddedSupport = await getEmbeddedPostgresTestSupport();
const describeDb = embeddedSupport.supported ? describe : describe.skip;

describeDb("capacity-wait environment_provider_wait lane (embedded Postgres)", () => {
  let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let companyId: string;
  let agentId: string;
  let environmentId: string;
  const environmentName = "Mac (mac-lanes)";

  beforeAll(async () => {
    embedded = await startEmbeddedPostgresTestDatabase("paperclip-capacity-wait-lane-");
    db = createDb(embedded.connectionString);
    const [env] = await db.insert(environments).values({
      name: environmentName,
      driver: "mac-lanes",
      status: "active",
      config: {},
    }).returning();
    environmentId = env!.id;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await closeTestDatabase(db, embedded);
  });

  beforeEach(async () => {
    resetEnvironmentProviderWaitCounts();
    const suffix = randomUUID().slice(0, 8);
    const [company] = await db.insert(companies).values({
      name: `Capacity Wait Co ${suffix}`,
      issuePrefix: `CW${suffix.slice(0, 4).toUpperCase()}`,
    }).returning();
    companyId = company!.id;

    const [agent] = await db.insert(agents).values({
      companyId,
      name: `Mac Engineer ${suffix}`,
      role: "engineer",
      adapterType: "claude_local",
      adapterConfig: {},
      status: "idle",
      lifecycleState: "ready",
    }).returning();
    agentId = agent!.id;
  });

  function buildHarness(clock: { now: Date }) {
    const state = createHeartbeatRunState(db);
    const preparation = createHeartbeatRunPreparation(db);
    const agentStatus = createHeartbeatAgentStatus(db);
    const runDispatch = createRunDispatch(db);

    const lifecycleDeps = {
      ...state,
      ...preparation,
      issuesSvc: { addComment: vi.fn(), listReviewAttention: vi.fn() },
      recovery: { escalateStrandedAssignedIssue: vi.fn() },
      companySkills: { completeTestRunForIssue: vi.fn() },
      budgets: { getInvocationBlock: vi.fn(async () => null) },
      treeControlSvc: { getActivePauseHoldGate: vi.fn(async () => null) },
      enqueueWakeup: vi.fn(),
      getCurrentUserRedactionOptions: vi.fn<HeartbeatLifecycleDependencies["getCurrentUserRedactionOptions"]>(
        async () => ({ enabled: false }),
      ),
      getAgentInvokability: vi.fn<HeartbeatLifecycleDependencies["getAgentInvokability"]>(
        async () => ({ invokable: true }),
      ),
      emitTerminalAgentTaskRun: vi.fn(),
      budgetHooks: {},
    } satisfies HeartbeatLifecycleDependencies;
    const lifecycle = createHeartbeatLifecycle(db, lifecycleDeps);

    const releaseIssueExecutionAndPromote = vi.fn(async (run: { id: string; companyId: string }) => {
      await db.update(issues)
        .set({ executionRunId: null, updatedAt: clock.now })
        .where(and(eq(issues.companyId, run.companyId), eq(issues.executionRunId, run.id)));
    });

    const retryDeps = {
      getRun: state.getRun,
      getAgent: state.getAgent,
      resolveSessionBeforeForWakeup: vi.fn(async () => null),
      resolveResponsibleUserIdForRunContext: vi.fn(async () => "user-1"),
      getAgentInvokability: lifecycleDeps.getAgentInvokability,
      appendRunEvent: lifecycle.appendRunEvent,
      escalatePlanApprovalResumeFailureNeedsAttention: vi.fn(async () => null),
      recordPlanApprovalResumeFailureRetry: vi.fn(async () => null),
      setRunStatusIfRunning: lifecycle.setRunStatusIfRunning,
      setWakeupStatus: lifecycle.setWakeupStatus,
      releaseIssueExecutionAndPromote,
      finalizeAgentStatus: agentStatus.finalizeAgentStatus,
      getWorktreeExecutionCutoff: vi.fn(async (): Promise<Date | null> => null),
      applyRunDispatchPostCommitEffects: vi.fn<(effects: PostCommitEffect[]) => void>(),
      runDispatch,
    } satisfies HeartbeatRetryDependencies;
    const retries = createHeartbeatRetries(db, retryDeps);

    const completionDeps = {
      ...state,
      ...lifecycle,
      classifyAndPersistRunLiveness: vi.fn(async (run) => run),
      completeSkillTestRunForHeartbeatOutcome: vi.fn(async () => null),
      refreshContinuationSummaryForRun: vi.fn(async () => null),
      findRunIssueComment: vi.fn(async () => null),
      findLatestCompletedFinalAgentMessage: vi.fn(async () => null),
      finalizeIssueCommentPolicy: vi.fn(async () => ({ outcome: "not_applicable" as const, queuedRun: null })),
      handleIssueReviewPathDisposition: vi.fn(async () => undefined),
      handleRunLivenessContinuation: vi.fn(async () => undefined),
      handleSuccessfulRunHandoff: vi.fn(async () => undefined),
      updateRuntimeState: vi.fn(async () => undefined),
      scheduleBoundedRetryForRun: (run, agent, opts) =>
        retries.scheduleBoundedRetryForRun(run, agent, { ...opts, now: clock.now }),
      scheduleInteractionContinuationInfrastructureRetryIfEligible: vi.fn(async () => null),
      timerClaimWasFirstHeartbeat: vi.fn(() => undefined),
      releaseIssueExecutionAndPromote,
      finalizeAgentStatus: agentStatus.finalizeAgentStatus,
      enqueueWakeup: vi.fn(async () => null),
      issuesSvc: { addComment: vi.fn() },
      recovery: {
        reconcileLegacyContinuation: vi.fn<HeartbeatRunCompletionDependencies["recovery"]["reconcileLegacyContinuation"]>(),
        reconcileResolvedDependencyWakeBackstop: vi.fn<HeartbeatRunCompletionDependencies["recovery"]["reconcileResolvedDependencyWakeBackstop"]>(),
      },
      getCurrentUserRedactionOptions: lifecycleDeps.getCurrentUserRedactionOptions,
      budgetHooks: {},
      runLogStore: { finalize: vi.fn(async () => ({ bytes: 0, sha256: "empty", compressed: false })) },
      traceStore: { finalize: vi.fn<HeartbeatRunCompletionDependencies["traceStore"]["finalize"]>() },
      processRunCancellationSettlements: new Map(),
      failedProcessRunCancellations: new Map(),
    } satisfies HeartbeatRunCompletionDependencies;
    const completion = createHeartbeatRunCompletion(db, completionDeps);

    const ctrlDeps = controlCallbacks(db);
    ctrlDeps.finalizeAgentStatus = vi.fn(agentStatus.finalizeAgentStatus);
    const runControl = createHeartbeatRunControl(db, ctrlDeps);

    return { state, retries, completion, runControl, runDispatch, agentStatus, releaseIssueExecutionAndPromote };
  }

  async function createIssueAndRunningRun(issueTitle: string, now: Date) {
    const [issue] = await db.insert(issues).values({
      companyId,
      title: issueTitle,
      status: "in_progress",
      assigneeAgentId: agentId,
    }).returning();
    const [wakeup] = await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      status: "claimed",
      claimedAt: now,
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      issueId: issue!.id,
      scopeKind: "issue",
      invocationSource: "assignment",
      status: "running",
      startedAt: now,
      wakeupRequestId: wakeup!.id,
      contextSnapshot: { issueId: issue!.id, wakeReason: "issue_assigned" },
      runtimeMode: "legacy",
    }).returning();
    await db.update(issues).set({ executionRunId: run!.id }).where(eq(issues.id, issue!.id));
    await db.update(agents).set({ status: "running" }).where(eq(agents.id, agentId));
    return { issue: issue!, run: run!, wakeup: wakeup! };
  }

  function buildCapacityWaitAcquireError(runId: string, waitReason = "cold_start_limit") {
    const pluginErr = new PluginEnvironmentAcquisitionError(
      `timed out after 900000 ms waiting for a lane (QUEUED, waiting: ${waitReason})`,
      {
        phase: "create",
        elapsedMs: 900_000,
        budgetMs: 900_000,
        providerState: "queued",
        waitReason,
      },
    );
    const rpcErr = new JsonRpcCallError({
      code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR,
      message: pluginErr.message,
      data: environmentAcquireErrorData(pluginErr),
    });
    const evidence = readTransientLeaseAcquisitionFailure(rpcErr, { id: runId, companyId });
    expect(evidence).toEqual({ capacityWait: true, waitReason });
    return new EnvironmentRunError(
      "lease_acquire_failed",
      `Failed to acquire lease for environment "${environmentName}" (mac-lanes): ${rpcErr.message}`,
      {
        environmentId,
        driver: "mac-lanes",
        cause: new EnvironmentProviderUnavailableError({
          environmentId,
          environmentName,
          driver: "mac-lanes",
          evidence: evidence!,
          cause: rpcErr,
        }),
      },
    );
  }

  it("re-queues 3 capacity waits past the 30 min ceiling without charging budget, blocking, or erroring agent, then succeeds", async () => {
    const t0 = new Date("2026-12-16T10:00:00.000Z");
    const clock = { now: t0 };
    const harness = buildHarness(clock);
    const warnSpy = vi.spyOn(logger, "warn");
    try {
      const { issue, run: run1 } = await createIssueAndRunningRun("Build iOS app on Mac lane", t0);
      const redactor = createAgentIdentityRedactor();

      // Simulate 3 consecutive capacity waits spanning 45 minutes (past the 30 min default ceiling).
      const attemptTimes = [
        t0,
        new Date(t0.getTime() + 20 * 60_000),
        new Date(t0.getTime() + 45 * 60_000),
      ];
      const expectedDelaysMs = [15_000, 30_000, 60_000];
      let currentRun = run1;

      for (let i = 0; i < attemptTimes.length; i++) {
        clock.now = attemptTimes[i]!;
        const outerErr = buildCapacityWaitAcquireError(currentRun.id, "cold_start_limit");
        await harness.completion.failRunSetup({
          runId: currentRun.id,
          run: currentRun,
          outerErr,
          providerDispatchStarted: false,
          signal: new AbortController().signal,
          identityRedactor: redactor,
          readFailureReportSecrets: () => [],
        });

        // Failed run persisted structured capacity-wait evidence and visible providerFailure.
        const [failedRow] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, currentRun.id));
        expect(failedRow).toMatchObject({
          status: "failed",
          errorCode: "environment_provider_unavailable",
          resultJson: {
            environmentProvider: {
              environmentId,
              environmentName,
              waitCause: "capacity_wait",
              waitReason: "cold_start_limit",
            },
            providerFailure: {
              message: `Waiting for "${environmentName}" (cold_start_limit). Paperclip continues this task automatically.`,
            },
          },
        });

        // Automatic run brake treats capacity_wait as neutral (never trips company-wide pause).
        expect(classifyAutomaticRunOutcome({
          status: failedRow!.status,
          errorCode: failedRow!.errorCode,
          runtimeMode: failedRow!.runtimeMode,
          executionStage: failedRow!.executionStage,
          startedAt: failedRow!.startedAt,
          hasOutput: false,
          providerWorkStarted: "false",
          environmentProviderWaitCause: "capacity_wait",
        }, {
          isTransientSetupCode: () => true,
          hasNativePreDispatchFailureRecord: () => false,
          listPersonOriginSourceRunIds: async () => [],
        })).toBe("neutral");

        // Agent stays idle (never error) and invokable.
        const [agentRow] = await db.select().from(agents).where(eq(agents.id, agentId));
        expect(agentRow!.status).toBe("idle");
        expect((AUTO_WAKE_NON_INVOKABLE_AGENT_STATUSES as readonly string[]).includes(agentRow!.status)).toBe(false);

        // Issue stays in_progress (never blocked).
        const [issueRow] = await db.select().from(issues).where(eq(issues.id, issue.id));
        expect(issueRow!.status).toBe("in_progress");

        // Zero active leases held between attempts.
        const leases = await db.select().from(environmentLeases).where(eq(environmentLeases.companyId, companyId));
        expect(leases).toHaveLength(0);

        // Next scheduled_retry run exists in environment_provider_wait with <= 1 min backoff and 0 failure retries charged.
        const [retryRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, currentRun.id));
        expect(retryRun).toBeDefined();
        expect(retryRun!.status).toBe("scheduled_retry");
        expect(retryRun!.scheduledRetryReason).toBe(ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON);
        expect(retryRun!.scheduledRetryAttempt).toBe(i + 1);
        expect(retryRun!.scheduledRetryAt!.getTime() - clock.now.getTime()).toBe(expectedDelaysMs[i]);
        expect(executionFailureRetryCount(retryRun!)).toBe(0);
        expect(executionRetryAccounting(retryRun!).maxTurnContinuations).toBe(0);
        expect(retryRun!.contextSnapshot).toMatchObject({
          [ENVIRONMENT_PROVIDER_WAIT_KEY]: {
            environmentId,
            environmentName,
            waitingSince: t0.toISOString(),
            cause: "capacity_wait",
            waitReason: "cold_start_limit",
          },
        });

        // Visible task interruption state shows environment name + structured waitReason.
        const latestRuns = await loadLatestInterruptionRuns(db, companyId, [issue.id]);
        const loaded = latestRuns.find((row) => row.issueId === issue.id);
        expect(loaded).toBeDefined();
        const interruption = projectTaskInterruption(issueRow!, {
          run: loaded!,
          agent: agentRow!,
          paused: false,
          question: false,
          approval: false,
        }, clock.now.getTime());
        expect(interruption).toMatchObject({
          state: "working",
          canRetry: false,
          retryWait: {
            reason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
            message: `Waiting for "${environmentName}" (cold_start_limit). Paperclip continues this task automatically.`,
          },
        });

        // Promote retryRun to running for the next attempt.
        const [nextRunning] = await db.update(heartbeatRuns)
          .set({ status: "running", startedAt: new Date(clock.now.getTime() + expectedDelaysMs[i]!) })
          .where(eq(heartbeatRuns.id, retryRun!.id))
          .returning();
        await db.update(issues).set({ executionRunId: nextRunning!.id }).where(eq(issues.id, issue.id));
        await db.update(agents).set({ status: "running" }).where(eq(agents.id, agentId));
        currentRun = nextRunning!;
      }

      // Metric counted all 3 capacity waits under cold_start_limit, and logger recorded cause + reason.
      expect(environmentProviderWaitCounts()).toEqual([
        { outcome: "requeued", reason: "cold_start_limit", count: 3 },
      ]);
      const waitLogs = warnSpy.mock.calls.filter(
        ([obj]) => typeof obj === "object" && obj !== null && (obj as Record<string, unknown>).event === ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      );
      expect(waitLogs).toHaveLength(3);
      for (const [obj] of waitLogs) {
        expect(obj).toMatchObject({
          event: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
          outcome: "requeued",
          cause: "capacity_wait",
          reason: "cold_start_limit",
        });
      }

      // Stranded notice builder formats capacity wait clearly if ever rendered.
      const notice = buildStrandedRecoveryEscalationNotice({
        recoveryCause: "environment_provider_unavailable",
        recoveryActionId: "act-1",
        recoveryOwner: null,
        sourceRun: {
          id: run1.id,
          status: "failed",
          errorCode: "environment_provider_unavailable",
          environmentProviderWait: {
            environmentName,
            cause: "capacity_wait",
            waitReason: "cold_start_limit",
          },
        },
      });
      expect(notice.body).toContain(`Waiting for "${environmentName}" (cold_start_limit). Paperclip continues this task automatically.`);

      // Attempt 4 succeeds.
      await db.update(heartbeatRuns)
        .set({ status: "succeeded", finishedAt: new Date(t0.getTime() + 47 * 60_000) })
        .where(eq(heartbeatRuns.id, currentRun.id));
      await harness.agentStatus.finalizeAgentStatus(agentId, "succeeded");

      const [finalRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, currentRun.id));
      const [finalAgent] = await db.select().from(agents).where(eq(agents.id, agentId));
      const [finalIssue] = await db.select().from(issues).where(eq(issues.id, issue.id));
      expect(finalRun!.status).toBe("succeeded");
      expect(finalAgent!.status).toBe("idle");
      expect(finalIssue!.status).toBe("in_progress");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("fails normally when a capacity wait is followed by a non-capacity refusal", async () => {
    const t0 = new Date("2026-12-16T11:00:00.000Z");
    const clock = { now: t0 };
    const harness = buildHarness(clock);
    const { issue, run: run1 } = await createIssueAndRunningRun("Capacity then refusal", t0);
    const redactor = createAgentIdentityRedactor();

    // Attempt 1: capacity wait -> re-queued.
    await harness.completion.failRunSetup({
      runId: run1.id,
      run: run1,
      outerErr: buildCapacityWaitAcquireError(run1.id, "cold_start_limit"),
      providerDispatchStarted: false,
      signal: new AbortController().signal,
      identityRedactor: redactor,
      readFailureReportSecrets: () => [],
    });
    const [retryRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run1.id));
    expect(retryRun!.scheduledRetryReason).toBe(ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON);

    // Attempt 2: broker refuses lease (non-capacity, non-transient plain error).
    const [run2] = await db.update(heartbeatRuns)
      .set({ status: "running", startedAt: new Date(t0.getTime() + 15_000) })
      .where(eq(heartbeatRuns.id, retryRun!.id))
      .returning();
    await db.update(issues).set({ executionRunId: run2!.id }).where(eq(issues.id, issue.id));

    const plainRefusal = new Error("mac-lanes refused the lease: no_host");
    expect(readTransientLeaseAcquisitionFailure(plainRefusal, { id: run2!.id, companyId })).toBeNull();
    const wrappedRefusal = new EnvironmentRunError(
      "lease_acquire_failed",
      `Failed to acquire lease for environment "${environmentName}" (mac-lanes): ${plainRefusal.message}`,
      { environmentId, driver: "mac-lanes", cause: plainRefusal },
    );

    clock.now = new Date(t0.getTime() + 20_000);
    await harness.completion.failRunSetup({
      runId: run2!.id,
      run: run2!,
      outerErr: wrappedRefusal,
      providerDispatchStarted: false,
      signal: new AbortController().signal,
      identityRedactor: redactor,
      readFailureReportSecrets: () => [],
    });

    const [failedRun2] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run2!.id));
    expect(failedRun2!.status).toBe("failed");
    expect(failedRun2!.errorCode).toBe("setup_failed");
    // No retry scheduled after the non-capacity refusal.
    const followups = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run2!.id));
    expect(followups).toHaveLength(0);
    // Agent remains idle per APP-2439 (pre-dispatch lease_acquire_failed).
    const [agentRow] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(agentRow!.status).toBe("idle");
  });

  it("cancels pending retry and leaves no lease when cancelled during the capacity wait", async () => {
    const t0 = new Date("2026-12-16T12:00:00.000Z");
    const clock = { now: t0 };
    const harness = buildHarness(clock);
    const { run: run1 } = await createIssueAndRunningRun("Cancel while waiting", t0);
    const redactor = createAgentIdentityRedactor();

    await harness.completion.failRunSetup({
      runId: run1.id,
      run: run1,
      outerErr: buildCapacityWaitAcquireError(run1.id, "cold_start_limit"),
      providerDispatchStarted: false,
      signal: new AbortController().signal,
      identityRedactor: redactor,
      readFailureReportSecrets: () => [],
    });

    const [retryRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run1.id));
    expect(retryRun!.status).toBe("scheduled_retry");

    // Cancel while sitting in environment_provider_wait.
    const cancelled = await harness.runControl.cancelRunInternal(retryRun!.id, "Cancelled by user during capacity wait", {
      suppressImmediateRecovery: true,
    });
    expect(cancelled?.status).toBe("cancelled");

    // Wakeup is cancelled too.
    const [wakeup] = await db.select().from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, retryRun!.wakeupRequestId!));
    expect(wakeup!.status).toBe("cancelled");

    // Advancing past scheduledRetryAt does NOT promote or fire the cancelled retry.
    const promoted = await harness.runDispatch.promoteDueScheduledRetries({
      now: new Date(t0.getTime() + 5 * 60_000),
      cutoff: null,
    });
    expect(promoted.promoted).toBe(0);
    expect(promoted.runIds).toEqual([]);

    // Zero leases exist.
    const leases = await db.select().from(environmentLeases).where(eq(environmentLeases.companyId, companyId));
    expect(leases).toHaveLength(0);
  });

  it("preserves the 30 min ceiling for existing provider_unavailable waits and per-cause follower parking", async () => {
    const t0 = new Date("2026-12-16T13:00:00.000Z");
    const clock = { now: t0 };
    const harness = buildHarness(clock);
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const { issue, run: leaderRun } = await createIssueAndRunningRun("Provider outage 30m ceiling", t0);

    // Exhausted provider_unavailable run at the 30-minute ceiling fails to re-queue.
    const [outageRun] = await db.update(heartbeatRuns).set({
      status: "failed",
      errorCode: "environment_provider_unavailable",
      scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      scheduledRetryAttempt: 7,
      contextSnapshot: {
        issueId: issue.id,
        [ENVIRONMENT_PROVIDER_WAIT_KEY]: {
          environmentId,
          environmentName,
          waitingSince: new Date(t0.getTime() - ENVIRONMENT_PROVIDER_WAIT.ceilingMs).toISOString(),
        },
      },
      resultJson: {
        environmentProvider: { environmentId, environmentName },
      },
    }).where(eq(heartbeatRuns.id, leaderRun.id)).returning();

    const exhausted = await harness.retries.scheduleBoundedRetryForRun(outageRun!, agent!, { now: t0 });
    expect(exhausted).toMatchObject({ outcome: "retry_exhausted", maxAttempts: 7 });

    // Leader/follower parking respects per-cause ceilings: a capacity_wait follower past 30 min still parks behind an earlier leader,
    // while a provider_unavailable follower past 30 min does not park.
    const [leader] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      issueId: issue.id,
      scopeKind: "issue",
      invocationSource: "assignment",
      status: "scheduled_retry",
      scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      scheduledRetryAttempt: 1,
      scheduledRetryAt: t0,
      contextSnapshot: {
        issueId: issue.id,
        [ENVIRONMENT_PROVIDER_WAIT_KEY]: {
          environmentId,
          environmentName,
          waitingSince: new Date(t0.getTime() - 50 * 60_000).toISOString(),
          cause: "capacity_wait",
          waitReason: "cold_start_limit",
        },
      },
    }).returning();
    const [capacityFollower] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      issueId: issue.id,
      scopeKind: "issue",
      invocationSource: "assignment",
      status: "scheduled_retry",
      scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      scheduledRetryAttempt: 1,
      scheduledRetryAt: t0,
      contextSnapshot: {
        issueId: issue.id,
        [ENVIRONMENT_PROVIDER_WAIT_KEY]: {
          environmentId,
          environmentName,
          waitingSince: new Date(t0.getTime() - 45 * 60_000).toISOString(),
          cause: "capacity_wait",
          waitReason: "cold_start_limit",
        },
      },
    }).returning();
    const [outageFollower] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      issueId: issue.id,
      scopeKind: "issue",
      invocationSource: "assignment",
      status: "scheduled_retry",
      scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      scheduledRetryAttempt: 1,
      scheduledRetryAt: t0,
      contextSnapshot: {
        issueId: issue.id,
        [ENVIRONMENT_PROVIDER_WAIT_KEY]: {
          environmentId,
          environmentName,
          waitingSince: new Date(t0.getTime() - 35 * 60_000).toISOString(),
        },
      },
    }).returning();
    expect(leader).toBeDefined();

    const capacityParked = await db.transaction((tx) =>
      parkEnvironmentProviderWaitInTx(tx as unknown as Db, capacityFollower!, t0),
    );
    const outageParked = await db.transaction((tx) =>
      parkEnvironmentProviderWaitInTx(tx as unknown as Db, outageFollower!, t0),
    );
    expect(capacityParked).toBe(true);
    expect(outageParked).toBe(false);

    // Run events recorded the capacity-wait timeline entries.
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.companyId, companyId));
    expect(events.length).toBeGreaterThan(0);
  });
});
