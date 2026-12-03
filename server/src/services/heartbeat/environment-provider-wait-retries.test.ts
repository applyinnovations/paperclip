// Regression coverage for the environment provider wait lane: the bounded
// retry scheduler's wiring of `services/environment-provider-wait.ts`, against a real
// database.
import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { agents, agentWakeupRequests, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRunEvents, heartbeatRuns, issues } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { createRunDispatch, isResolvedInteractionContinuationWakeContext, type PostCommitEffect } from "../../modules/run-dispatch/index.js";
import { evaluateAgentInvokabilityFromDb } from "../agent-invokability.js";
import { ENVIRONMENT_PROVIDER_UNAVAILABLE_RETRY } from "../environment-provider-wait.js";
import { createHeartbeatRunState } from "./run-state.js";
import { pendingCaseHandoffForRun } from "./case-handoff-lifecycle.js";
import { createHeartbeatRetries, failedRunRetryBudgetSpent, type HeartbeatRetryDependencies } from "./retries.js";

type Run = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_HEARTBEAT_RETRIES_TEST_DATABASE_URL");
const support = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping provider wait PostgreSQL tests: ${support.reason ?? "unsupported host"}`);

const MAX = ENVIRONMENT_PROVIDER_UNAVAILABLE_RETRY.maxAttempts;

describePostgres("environment provider wait lane: bounded retry wiring", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  const now = new Date("2026-12-01T12:40:15.000Z");

  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("heartbeat-provider-wait-");
    db = createDb(external ?? database.connectionString, { maxConnections: 6 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await database?.cleanup(); });

  afterEach(async () => {
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agents);
    await db.delete(companies);
  });

  function boundRetries() {
    const state = createHeartbeatRunState(db);
    const deps = {
      hasCaseHandoffForRun: async (run: Pick<Run, "id" | "companyId">) => Boolean(await pendingCaseHandoffForRun(db, run.id, run.companyId)),
      getRun: state.getRun,
      getAgent: state.getAgent,
      resolveSessionBeforeForWakeup: state.resolveSessionBeforeForWakeup,
      resolveResponsibleUserIdForRunContext: vi.fn(async () => "retry-user"),
      getAgentInvokability: (agent: Agent | null | undefined) => evaluateAgentInvokabilityFromDb(db, agent),
      appendRunEvent: vi.fn<HeartbeatRetryDependencies["appendRunEvent"]>(async () => undefined),
      escalatePlanApprovalResumeFailureNeedsAttention: vi.fn(async () => null),
      recordPlanApprovalResumeFailureRetry: vi.fn(async () => null),
      setRunStatusIfRunning: vi.fn<HeartbeatRetryDependencies["setRunStatusIfRunning"]>(async () => ({ updated: false, run: null })),
      setWakeupStatus: vi.fn(async () => undefined),
      releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
      finalizeAgentStatus: vi.fn(async () => undefined),
      getWorktreeExecutionCutoff: vi.fn(async (): Promise<Date | null> => null),
      applyRunDispatchPostCommitEffects: vi.fn<(effects: PostCommitEffect[]) => void>(),
      runDispatch: createRunDispatch(db),
    } satisfies HeartbeatRetryDependencies;
    return { retries: createHeartbeatRetries(db, deps), deps };
  }

  // A sandbox run refused by the environment provider before any agent work,
  // as on 2026-12-01 when the cluster's only API server restarted.
  async function refusedRun(input: { laneAttempt: number; failureRetries: number; interaction?: boolean }) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Provider wait", issuePrefix: `W${companyId.slice(0, 8)}` });
    const [agent] = await db.insert(agents).values({ companyId, name: "Verifier", adapterType: "codex_local", status: "idle" }).returning();
    const [issue] = await db.insert(issues).values({ companyId, title: "Verify", status: "in_progress", assigneeAgentId: agent.id }).returning();
    const interaction = input.interaction
      ? { interactionId: "interaction-1", interactionStatus: "answered", interactionKind: "ask_user_questions", mutation: "interaction",
        wakeReason: input.laneAttempt > 0 ? "environment_provider_retry" : "issue_commented",
        ...(input.laneAttempt > 0 ? { retryReason: "environment_provider_wait" } : {}) }
      : { wakeReason: "timer" };
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent.id, scopeKind: "issue", issueId: issue.id,
      status: "failed", errorCode: "environment_provider_unavailable", finishedAt: now,
      error: "Failed to acquire lease for environment \"Kubernetes Sandbox\" (sandbox): connect ECONNREFUSED 10.96.0.1:443",
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      ...(input.laneAttempt > 0 ? { scheduledRetryReason: "environment_provider_wait", scheduledRetryAttempt: input.laneAttempt } : {}),
      contextSnapshot: { issueId: issue.id, ...interaction,
        executionRetryAccounting: { version: 1, failureRetries: input.failureRetries, maxTurnContinuations: 0 } },
    }).returning();
    await db.update(issues).set({ executionRunId: run.id, checkoutRunId: run.id }).where(eq(issues.id, issue.id));
    return { agent, run };
  }

  it.each([
    { laneAttempt: 0, outcome: "scheduled" },
    { laneAttempt: MAX - 1, outcome: "scheduled" },
    { laneAttempt: MAX, outcome: "retry_exhausted" },
  ] as const)("waits in its own lane after the failure budget is spent (after $laneAttempt waits)", async ({ laneAttempt, outcome }) => {
    // Both failure retries were already spent earlier in the chain.
    const { run, agent } = await refusedRun({ laneAttempt, failureRetries: 2 });
    expect(failedRunRetryBudgetSpent(run)).toBe(outcome === "retry_exhausted");
    const { retries, deps } = boundRetries();
    const result = await retries.scheduleBoundedRetryForRun(run, agent, { now, random: () => 0.5 });
    expect(result.outcome).toBe(outcome);
    expect(deps.escalatePlanApprovalResumeFailureNeedsAttention).not.toHaveBeenCalled();
    if (result.outcome !== "scheduled") {
      expect(result).toMatchObject({ maxAttempts: MAX });
      return;
    }
    expect(result).toMatchObject({ attempt: laneAttempt + 1, maxAttempts: MAX });
    expect(result.dueAt.toISOString()).toBe(new Date(now.getTime() + 30_000).toISOString());
    const [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
    expect(successor).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: "environment_provider_wait",
      scheduledRetryAttempt: laneAttempt + 1 });
    // The wait never spends (or refunds) failure retries.
    expect(successor!.contextSnapshot).toMatchObject({ wakeReason: "environment_provider_retry",
      executionRetryAccounting: { failureRetries: 2 } });
  });

  it.each([0, 2, MAX])("bounds an answered interaction's provider wait and escalates when it runs out (after %i waits)", async (spent) => {
    const { run, agent } = await refusedRun({ laneAttempt: spent, failureRetries: 1, interaction: true });
    expect(isResolvedInteractionContinuationWakeContext(run.contextSnapshot)).toBe(true);
    const { retries, deps } = boundRetries();
    const result = await retries.scheduleBoundedRetryForRun(run, agent, { now });
    if (spent < MAX) {
      expect(result).toMatchObject({ outcome: "scheduled", attempt: spent + 1, maxAttempts: MAX });
      const [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
      // The successor is still the accepted interaction's continuation.
      expect(successor!.contextSnapshot).toMatchObject({ mutation: "interaction", interactionId: "interaction-1",
        retryReason: "environment_provider_wait", executionRetryAccounting: { failureRetries: 1 } });
      expect(isResolvedInteractionContinuationWakeContext(successor!.contextSnapshot)).toBe(true);
      const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, successor!.wakeupRequestId!));
      expect(wake!.payload).toMatchObject({ mutation: "interaction", interactionId: "interaction-1",
        interactionStatus: "answered", retryReason: "environment_provider_wait" });
      expect(deps.escalatePlanApprovalResumeFailureNeedsAttention).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ outcome: "retry_exhausted", maxAttempts: MAX });
      expect(deps.escalatePlanApprovalResumeFailureNeedsAttention)
        .toHaveBeenCalledWith(expect.objectContaining({ run, attempt: MAX, maxAttempts: MAX }));
    }
  });
});
