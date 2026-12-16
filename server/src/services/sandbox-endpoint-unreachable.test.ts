import { sandboxEndpointWaitFailure } from "@paperclipai/adapter-utils/sandbox-endpoint-readiness";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
  type Db,
} from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeTestDatabase,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { logger } from "../middleware/logger.js";
import { createProcessMetricsRegistry } from "../process-metrics.js";
import * as usageReceipts from "./usage-receipts.js";
import { createHeartbeatLifecycle, type HeartbeatLifecycleDependencies } from "./heartbeat/run-lifecycle.js";
import { createHeartbeatRunCompletion, type CompleteHeartbeatRunInput, type HeartbeatRunCompletionDependencies } from "./heartbeat/run-completion.js";
import { createHeartbeatRunPreparation } from "./heartbeat/run-preparation.js";
import { createHeartbeatRunState, getAdapterSessionCodec } from "./heartbeat/run-state.js";
import { buildEffectiveRunSessionConfigMetadata } from "./heartbeat/workspaces.js";
import {
  extractUnreachableEndpoints,
  normalizeEndpointCheck,
  recordSandboxEndpointUnreachableFailure,
  recordSandboxEndpointUnreachableIfApplicable,
  resetSandboxEndpointUnreachableCountsForTest,
  SANDBOX_ENDPOINT_UNREACHABLE_LOG_MESSAGE,
} from "./sandbox-endpoint-unreachable.js";

vi.mock("./live-events.js", () => ({ publishLiveEvent: vi.fn() }));

afterEach(() => {
  resetSandboxEndpointUnreachableCountsForTest();
  vi.restoreAllMocks();
});

describe("sandbox endpoint unreachable logging and metrics", () => {
  it("logs safe host:port endpoints and counts by endpoint_check on process metrics", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    const registry = createProcessMetricsRegistry();
    expect(await registry.metrics()).not.toMatch(/^paperclip_run_sandbox_endpoint_unreachable_total\{/m);

    recordSandboxEndpointUnreachableFailure({
      runId: "run-1",
      agentId: "agent-1",
      companyId: "company-1",
      resultJson: {
        stopReason: "runtime_endpoint_unreachable",
        endpointCheck: "unreachable",
        unreachableEndpoints: ["Paperclip.Default.Svc.Cluster.Local:3100", "10.96.0.1:8080"],
      },
    });
    recordSandboxEndpointUnreachableFailure({
      runId: "run-2",
      agentId: "agent-2",
      companyId: "company-1",
      issueId: "issue-42",
      resultJson: {
        stopReason: "runtime_endpoint_unreachable",
        endpointCheck: "probe_failed",
        probeFailure: "exec_error",
      },
    });
    recordSandboxEndpointUnreachableFailure({
      runId: "run-3",
      agentId: "agent-1",
      companyId: "company-1",
      resultJson: {
        endpointCheck: "unreachable",
        unreachableEndpoints: ["paperclip:3100"],
      },
    });

    expect(warn).toHaveBeenNthCalledWith(
      1,
      {
        runId: "run-1",
        agentId: "agent-1",
        companyId: "company-1",
        errorCode: "runtime_endpoint_unreachable",
        endpointCheck: "unreachable",
        unreachableEndpoints: ["paperclip.default.svc.cluster.local:3100", "10.96.0.1:8080"],
      },
      SANDBOX_ENDPOINT_UNREACHABLE_LOG_MESSAGE,
    );
    expect(warn).toHaveBeenNthCalledWith(
      2,
      {
        runId: "run-2",
        agentId: "agent-2",
        companyId: "company-1",
        issueId: "issue-42",
        errorCode: "runtime_endpoint_unreachable",
        endpointCheck: "probe_failed",
        unreachableEndpoints: [],
        probeFailure: "exec_error",
      },
      SANDBOX_ENDPOINT_UNREACHABLE_LOG_MESSAGE,
    );

    const first = await registry.metrics();
    expect(first).toContain('paperclip_run_sandbox_endpoint_unreachable_total{endpoint_check="unreachable"} 2');
    expect(first).toContain('paperclip_run_sandbox_endpoint_unreachable_total{endpoint_check="probe_failed"} 1');
    expect(first).not.toContain("run-1");
    expect(first).not.toContain("company-1");
    expect(first).not.toContain("paperclip.default.svc.cluster.local");

    // Repeated scrapes keep the cumulative running total.
    const second = await registry.metrics();
    expect(second).toContain('paperclip_run_sandbox_endpoint_unreachable_total{endpoint_check="unreachable"} 2');
    expect(second).toContain('paperclip_run_sandbox_endpoint_unreachable_total{endpoint_check="probe_failed"} 1');
  });

  it("strips credentials, URLs, paths, invalid ports, and duplicates from unreachableEndpoints", () => {
    expect(
      extractUnreachableEndpoints({
        unreachableEndpoints: [
          "https://user:secret-token@paperclip:3100/api/run-mcp?token=abc",
          "user:password@paperclip:3100",
          "paperclip:3100",
          "PAPERCLIP:3100",
          "broker.internal:443",
          "bad host:80",
          "paperclip:0",
          "paperclip:70000",
          "paperclip:notaport",
          42,
          null,
        ],
      }),
    ).toEqual(["paperclip:3100", "broker.internal:443"]);
    expect(extractUnreachableEndpoints(null)).toEqual([]);
    expect(normalizeEndpointCheck("unreachable")).toBe("unreachable");
    expect(normalizeEndpointCheck("probe_failed")).toBe("probe_failed");
    expect(normalizeEndpointCheck("anything_else")).toBe("unknown");
  });

  it("ignores non-failed outcomes and other error codes", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    const registry = createProcessMetricsRegistry();

    recordSandboxEndpointUnreachableIfApplicable({
      runId: "run-1",
      agentId: "agent-1",
      companyId: "company-1",
      outcome: "cancelled",
      errorCode: "runtime_endpoint_unreachable",
      resultJson: { endpointCheck: "unreachable", unreachableEndpoints: ["paperclip:3100"] },
    });
    recordSandboxEndpointUnreachableIfApplicable({
      runId: "run-2",
      agentId: "agent-1",
      companyId: "company-1",
      outcome: "failed",
      errorCode: "adapter_failed",
      resultJson: { endpointCheck: "unreachable", unreachableEndpoints: ["paperclip:3100"] },
    });

    expect(warn).not.toHaveBeenCalled();
    expect(await registry.metrics()).not.toMatch(/^paperclip_run_sandbox_endpoint_unreachable_total\{/m);
  });

  it("never throws if the logger fails", () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {
      throw new Error("logger broken");
    });
    expect(() =>
      recordSandboxEndpointUnreachableFailure({
        runId: "run-1",
        agentId: "agent-1",
        companyId: "company-1",
        resultJson: { endpointCheck: "unreachable", unreachableEndpoints: ["paperclip:3100"] },
      }),
    ).not.toThrow();
  });
});

function completionDeps(db: Db): HeartbeatRunCompletionDependencies {
  const state = createHeartbeatRunState(db);
  const lifecycleDeps = {
    ...state,
    ...createHeartbeatRunPreparation(db),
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
  return {
    ...state,
    ...lifecycle,
    setRunStatusIfRunning: vi.fn(lifecycle.setRunStatusIfRunning),
    setWakeupStatus: vi.fn(lifecycle.setWakeupStatus),
    upsertTaskSession: vi.fn(state.upsertTaskSession),
    clearTaskSessions: vi.fn(state.clearTaskSessions),
    classifyAndPersistRunLiveness: vi.fn<HeartbeatRunCompletionDependencies["classifyAndPersistRunLiveness"]>(
      async (run) => run,
    ),
    completeSkillTestRunForHeartbeatOutcome: vi.fn(async () => null),
    refreshContinuationSummaryForRun: vi.fn(async () => null),
    findRunIssueComment: vi.fn(async () => null),
    findLatestCompletedFinalAgentMessage: vi.fn(async () => null),
    finalizeIssueCommentPolicy: vi.fn<HeartbeatRunCompletionDependencies["finalizeIssueCommentPolicy"]>(
      async () => ({ outcome: "not_applicable", queuedRun: null }),
    ),
    handleIssueReviewPathDisposition: vi.fn(async () => undefined),
    handleRunLivenessContinuation: vi.fn(),
    handleSuccessfulRunHandoff: vi.fn(),
    updateRuntimeState: vi.fn(),
    scheduleBoundedRetryForRun: vi.fn(),
    scheduleInteractionContinuationInfrastructureRetryIfEligible: vi.fn(async () => null),
    timerClaimWasFirstHeartbeat: vi.fn(() => undefined),
    releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
    finalizeAgentStatus: vi.fn(async () => undefined),
    enqueueWakeup: vi.fn(),
    issuesSvc: { addComment: vi.fn() },
    recovery: {
      repairProviderWaitHold: vi.fn(),
      reconcileLegacyContinuation: vi.fn(),
      reconcileResolvedDependencyWakeBackstop: vi.fn(),
    },
    getCurrentUserRedactionOptions: lifecycleDeps.getCurrentUserRedactionOptions,
    budgetHooks: {},
    runLogStore: { finalize: vi.fn(async () => ({ bytes: 64, sha256: "log-hash", compressed: false })) },
    traceStore: { finalize: vi.fn() },
    processRunCancellationSettlements: new Map(),
    failedProcessRunCancellations: new Map(),
  };
}

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported && !process.env.PAPERCLIP_TEST_DATABASE_URL)(
  "completeRun sandbox endpoint unreachable integration",
  () => {
    let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
    let db: Db;

    beforeAll(async () => {
      vi.spyOn(usageReceipts, "indexPendingUsageReceipts").mockResolvedValue(new Map());
      vi.spyOn(usageReceipts, "recoverPendingRunUsageReceipts").mockResolvedValue([]);
      const external = process.env.PAPERCLIP_TEST_DATABASE_URL;
      if (external) db = createDb(external);
      else {
        database = await startEmbeddedPostgresTestDatabase("paperclip-endpoint-unreachable");
        db = createDb(database.connectionString);
      }
      await db.execute(sql`set client_min_messages = warning`);
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

    afterAll(async () => {
      await closeTestDatabase(db, database);
      vi.restoreAllMocks();
    });

    beforeEach(async () => {
      resetSandboxEndpointUnreachableCountsForTest();
      await db.execute(sql`truncate table companies restart identity cascade`);
    });

    async function runComplete(options: {
      withIssue: boolean;
      issuePrefix?: string;
      initialStatus?: "running" | "cancelled";
      adapterResult: NonNullable<ReturnType<typeof sandboxEndpointWaitFailure>>;
    }) {
      const [company] = await db
        .insert(companies)
        .values({ name: "Endpoint Test", issuePrefix: options.issuePrefix ?? "EPT" })
        .returning();
      const [agent] = await db
        .insert(agents)
        .values({ companyId: company.id, name: "Sandbox Agent", adapterType: "process" })
        .returning();
      const [wake] = await db
        .insert(agentWakeupRequests)
        .values({ companyId: company.id, agentId: agent.id, source: "on_demand", status: "claimed" })
        .returning();
      const issue = options.withIssue
        ? (
            await db
              .insert(issues)
              .values({
                companyId: company.id,
                title: "Test issue",
                status: "in_progress",
                priority: "medium",
              })
              .returning()
          )[0]
        : null;
      const [run] = await db
        .insert(heartbeatRuns)
        .values({
          companyId: company.id,
          agentId: agent.id,
          wakeupRequestId: wake.id,
          status: options.initialStatus ?? "running",
          runtimeMode: "legacy",
          contextSnapshot: issue ? { issueId: issue.id } : {},
        })
        .returning();

      const deps = completionDeps(db);
      const completion = createHeartbeatRunCompletion(db, deps);
      const controller = new AbortController();
      const input: CompleteHeartbeatRunInput = {
        run,
        agent,
        issueId: issue?.id ?? null,
        issueRef: issue ? { identifier: issue.identifier, title: issue.title, workMode: issue.workMode } : null,
        signal: controller.signal,
        output: {
          handle: { store: "local_file", logRef: "test-log" },
          outputProgressState: { pending: { bytes: 7 } },
          flushOutputProgress: vi.fn(async () => {}),
          stdoutExcerpt: "",
          stderrExcerpt: "",
        },
        session: {
          runtimeForAdapter: { sessionId: null, sessionDisplayId: null },
          previousSessionParams: null,
          taskKey: issue ? `issue:${issue.id}` : null,
          configuredModel: "test-model",
          sessionConfigMetadata: await buildEffectiveRunSessionConfigMetadata({
            adapterType: agent.adapterType,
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
        adapterResult: options.adapterResult,
        sessionCodec: getAdapterSessionCodec(agent.adapterType),
        taskSessionForRun: null,
        sessionCompaction: { rotate: false, reason: null },
        configFreshnessResultMetadata: { version: 1 },
        runLedgerScope: {},
        currentUserRedactionOptions: { enabled: false },
        providerTraceCapture: false,
        onProviderTraceFinalized: vi.fn(),
        issueContext: null,
        onLog: vi.fn(async () => {}),
      };
      await completion.completeRun(input);
      return { company, agent, issue, run };
    }

    it("logs and counts runtime_endpoint_unreachable for runs with and without an issue", async () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
      const registry = createProcessMetricsRegistry();

      const noIssue = await runComplete({
        withIssue: false,
        issuePrefix: "EPN",
        adapterResult: sandboxEndpointWaitFailure({
          status: "unreachable",
          unreachable: ["paperclip.default.svc.cluster.local:3100"],
          waitedSec: 300,
        })!,
      });
      const withIssue = await runComplete({
        withIssue: true,
        issuePrefix: "EPI",
        adapterResult: sandboxEndpointWaitFailure({
          status: "probe_failed",
          reason: "no_probe_tool",
          detail: "the sandbox has none of curl, node, bash or nc",
          attempts: 1,
        })!,
      });

      expect(warn).toHaveBeenCalledWith(
        {
          runId: noIssue.run.id,
          agentId: noIssue.agent.id,
          companyId: noIssue.company.id,
          errorCode: "runtime_endpoint_unreachable",
          endpointCheck: "unreachable",
          unreachableEndpoints: ["paperclip.default.svc.cluster.local:3100"],
        },
        SANDBOX_ENDPOINT_UNREACHABLE_LOG_MESSAGE,
      );
      expect(warn).toHaveBeenCalledWith(
        {
          runId: withIssue.run.id,
          agentId: withIssue.agent.id,
          companyId: withIssue.company.id,
          issueId: withIssue.issue!.id,
          errorCode: "runtime_endpoint_unreachable",
          endpointCheck: "probe_failed",
          unreachableEndpoints: [],
          probeFailure: "no_probe_tool",
        },
        SANDBOX_ENDPOINT_UNREACHABLE_LOG_MESSAGE,
      );

      const metrics = await registry.metrics();
      expect(metrics).toContain('paperclip_run_sandbox_endpoint_unreachable_total{endpoint_check="unreachable"} 1');
      expect(metrics).toContain('paperclip_run_sandbox_endpoint_unreachable_total{endpoint_check="probe_failed"} 1');
    });

    it("does not log or count when the run was already cancelled before settlement", async () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
      const registry = createProcessMetricsRegistry();

      await runComplete({
        withIssue: false,
        initialStatus: "cancelled",
        adapterResult: sandboxEndpointWaitFailure({
          status: "unreachable",
          unreachable: ["paperclip:3100"],
          waitedSec: 300,
        })!,
      });

      expect(warn).not.toHaveBeenCalledWith(expect.anything(), SANDBOX_ENDPOINT_UNREACHABLE_LOG_MESSAGE);
      expect(await registry.metrics()).not.toMatch(/^paperclip_run_sandbox_endpoint_unreachable_total\{/m);
    });
  },
);
