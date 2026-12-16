import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, environments, heartbeatRuns, issueRecoveryActions, issueRelations, issues } from "@paperclipai/db";
import { environmentRunOrchestrator } from "../services/environment-run-orchestrator.js";
import { normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { PROVIDER_BATCH_MS } from "../services/recovery/provider-lease-signal.js";
import { recoveryService } from "../services/recovery/service.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("environment lease recovery", () => {
  let postgres: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    postgres = await startEmbeddedPostgresTestDatabase("provider-recovery-");
    db = createDb(postgres.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end(); await postgres?.cleanup(); });

  it("drains only retryable work by priority and stops across a second outage", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Provider", issuePrefix: "ENV" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", adapterType: "process", status: "idle" });
    const [environment] = await db.insert(environments).values({ name: "sandbox", driver: "sandbox" }).returning();
    const cause = "environment_provider_unavailable";
    async function seed(priority: string, opts: { review?: boolean; environmentId?: string; reconciliation?: boolean; code?: string } = {}) {
      const id = randomUUID(), runId = randomUUID();
      const policy = opts.review ? normalizeIssueExecutionPolicy({
        stages: [{ type: "review", participants: [{ type: "agent", agentId }] }],
      }) : null;
      await db.insert(issues).values({ id, companyId, title: "Resume me", status: "blocked", assigneeAgentId: agentId,
        priority, blockedTransitionAt: new Date(), executionPolicy: policy as Record<string, unknown> | null, executionState: policy ? {
          status: "pending", currentStageId: policy.stages[0].id, currentStageIndex: 0, currentStageType: "review",
          currentParticipant: { type: "agent", agentId, userId: null },
          returnAssignee: { type: "agent", agentId: randomUUID(), userId: null }, reviewRequest: null,
          completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
        } : null });
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId: id, runtimeMode: "legacy",
        status: "failed", errorCode: opts.code ?? cause, error: "Timeout", executionStage: "preparing",
        createdAt: new Date(Date.now() - 5000), finishedAt: new Date(Date.now() - 1000),
        scheduledRetryReason: "environment_provider_wait", contextSnapshot: { issueId: id },
        resultJson: { failureCause: "provider_timeout", executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
          environmentProvider: { environmentId: opts.environmentId ?? environment.id } } });
      await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: id, kind: "stranded_assigned_issue",
        ownerType: "system", cause, fingerprint: runId, nextAction: "Retry", wakePolicy: { type: "manual_retry" },
        evidence: { latestRunId: runId, ...(opts.reconciliation ? { executionReconciliation: {} } : {}) } });
      return id;
    }
    const low = await seed("low"), medium = await seed("medium"), high = await seed("high");
    const dependency = await seed("critical");
    await db.insert(issueRelations).values({ companyId, type: "blocks", issueId: low, relatedIssueId: dependency });
    const other = await seed("critical", { environmentId: randomUUID() });
    const held = await seed("critical", { reconciliation: true });
    const unrelated = await seed("critical", { code: "setup_failed" });
    const review = await seed("critical", { review: true });
    const wakes: unknown[] = [];
    const recovery = recoveryService(db, { enqueueWakeup: async (_, opts) => {
      wakes.push(opts?.payload?.issueId);
      return { id: randomUUID() } as never;
    } });
    const sweep = () => recovery.reconcileActiveRecoveryActions({ companyId });
    const runtime = { acquireRunLease: vi.fn().mockResolvedValue({}) };
    const acquire = () => environmentRunOrchestrator(db, { environmentRuntime: runtime as never }).acquireLease({
      companyId, environment: environment as never, agentId, heartbeatRunId: randomUUID(), issueId: null,
      persistedExecutionWorkspace: null, executionWorkspaceSettings: null, adapterType: null,
    });
    const status = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0].status;
    const time = vi.spyOn(Date, "now");
    let now = new Date().getTime();
    time.mockImplementation(() => now);
    try {
      await sweep();
      await acquire();
      await sweep();
      expect(wakes).toEqual([]);
      now += PROVIDER_BATCH_MS;
      await sweep();
      expect(wakes).toEqual([review, high, medium]);
      expect(await status(review)).toBe("in_review");
      expect(await status(high)).toBe("todo");
      await acquire();
      await sweep();
      expect(await status(low)).toBe("blocked");
      runtime.acquireRunLease.mockRejectedValueOnce(Object.assign(new Error("provider timeout"), { status: 504 }));
      await expect(acquire()).rejects.toThrow();
      now += PROVIDER_BATCH_MS * 3;
      await sweep();
      expect(await status(low)).toBe("blocked");
      await acquire();
      await sweep();
      expect(await status(low)).toBe("blocked");
      now += PROVIDER_BATCH_MS;
      await sweep();
      expect(wakes).toEqual([review, high, medium, low]);
      const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, companyId));
      expect(actions.filter(a => a.resolutionNote === "provider_recovered")).toHaveLength(4);
      for (const id of [dependency, other, held, unrelated]) expect(await status(id)).toBe("blocked");
    } finally { time.mockRestore(); }
  }, 60_000);
});
