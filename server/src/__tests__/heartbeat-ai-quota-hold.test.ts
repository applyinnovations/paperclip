import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activityLog, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { PROVIDER_RATE_LIMITS_SCHEMA, type ProviderRateLimitSnapshot } from "@paperclipai/shared";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { attentionService } from "../services/attention.js";
import { aiUsageStore, normalizeCompanySlug } from "../services/ai-usage-store.js";
import { quotaHoldNoticeDeduplicator } from "../services/ai-quota-policy.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping AI quota hold tests: ${recoveryPostgresSupport.reason}`);

describePostgres("AI quota run context and pre-emptive holds (APP-6362 / APP-1003)", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const adapterType = "codex_local";
  const dispatchedContexts = new Map<string, Record<string, unknown>>();
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-ai-quota-hold-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-ai-quota-hold-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType,
      supportsLocalAgentJwt: false,
      execute: async (input) => {
        dispatchedContexts.set(input.runId, { ...input.context });
        if (input.context.issueId) {
          await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, String(input.context.issueId)));
        }
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 60_000);

  beforeEach(() => {
    aiUsageStore.clear();
    quotaHoldNoticeDeduplicator.clear();
    dispatchedContexts.clear();
  });

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function seedCompany() {
    const companyId = randomUUID();
    const userId = `quota-user-${companyId}`;
    const issuePrefix = `Q${companyId.slice(0, 6)}`;
    await db.insert(authUsers).values({ id: userId, name: "Quota user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "AI quota fixture", issuePrefix });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "owner" });
    const companySlug = normalizeCompanySlug({ issuePrefix, name: "AI quota fixture", id: companyId });
    let issueNumber = 0;

    const connection = async (name: string) => {
      const credential = `fixture-${name}-${companyId}`;
      const account = await aiConnectionService(db).save(companyId, userId, {
        provider: "openai", method: "api_key", ownership: "shared", name, apiKey: credential, agentIds: [], allAgents: true,
      }, credential);
      return { ...account, name };
    };

    const agent = async (name: string, account: { connectionId: string; grantId: string }, priority: "low" | "medium" | "high" | "critical" = "medium") => {
      const agentId = randomUUID();
      const issueId = randomUUID();
      await db.insert(agents).values({
        id: agentId, companyId, name, adapterType, status: "idle", adapterConfig: {},
        runtimeConfig: { aiConnection: { mode: "shared", provider: "openai", method: "api_key", connectionId: account.connectionId, grantId: account.grantId } },
      });
      await db.insert(issues).values({
        id: issueId, companyId, title: `${name} task`, status: "todo", priority,
        assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: ++issueNumber,
      });
      return { agentId, issueId };
    };

    return { companyId, companySlug, userId, connection, agent };
  }

  async function wake(f: { agentId: string; issueId: string }) {
    const run = await heartbeat.wakeup(f.agentId, {
      source: "automation", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId },
    });
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    return finished;
  }

  it("includes one concise quota line in run context for known windows and omits unknown windows", async () => {
    const c = await seedCompany();
    const primary = await c.connection("Primary OpenAI");
    const worker = await c.agent("Engineer", primary, "medium");

    const reset5h = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
    const snapshot: ProviderRateLimitSnapshot = {
      schema: PROVIDER_RATE_LIMITS_SCHEMA,
      provider: "openai",
      observedAt: new Date().toISOString(),
      credits: null,
      limitReached: null,
      windows: [
        { id: "5h", label: "5h", shortLabel: "5h", windowMinutes: 300, usedPercent: 38, resetsAt: reset5h, status: "allowed" },
        { id: "unknown_win", label: "unknown_win", shortLabel: "unknown", windowMinutes: 10080, usedPercent: null, resetsAt: null, status: "allowed" },
      ],
    };
    aiUsageStore.recordRunObservation({
      provider: "openai",
      accountId: primary.connectionId,
      companySlug: c.companySlug,
      snapshot,
    });

    const run = await wake(worker);
    expect(run.status).toBe("succeeded");
    const delivered = dispatchedContexts.get(run.id);
    expect(delivered).toBeDefined();
    expect(typeof delivered!.aiQuotaSummary).toBe("string");
    expect(delivered!.aiQuotaSummary).toContain("AI quota (openai): 5h 62% remaining");
    expect(delivered!.aiQuotaSummary).not.toContain("unknown_win");
    expect(String(delivered!.paperclipTaskMarkdown)).toContain(String(delivered!.aiQuotaSummary));
  }, 60_000);

  it("pre-emptively holds low-priority runs at >=90% used, lets high/critical proceed, emits one notice, and releases at reset", async () => {
    const c = await seedCompany();
    const primary = await c.connection("Primary OpenAI");
    const low1 = await c.agent("Low Worker 1", primary, "low");
    const low2 = await c.agent("Low Worker 2", primary, "low");
    const highWorker = await c.agent("High Worker", primary, "high");
    const criticalWorker = await c.agent("Critical Worker", primary, "critical");

    const resetAt = new Date(Date.now() + 3 * 60 * 60_000);
    aiUsageStore.recordRunObservation({
      provider: "openai",
      accountId: primary.connectionId,
      companySlug: c.companySlug,
      snapshot: {
        schema: PROVIDER_RATE_LIMITS_SCHEMA,
        provider: "openai",
        observedAt: new Date().toISOString(),
        credits: null,
        limitReached: null,
        windows: [
          { id: "5h", label: "5h", shortLabel: "5h", windowMinutes: 300, usedPercent: 92, resetsAt: resetAt.toISOString(), status: "allowed" },
        ],
      },
    });

    // Low-priority runs across multiple agents are held pre-emptively.
    const held1 = await wake(low1);
    const held2 = await wake(low2);
    for (const run of [held1, held2]) {
      expect(dispatchedContexts.has(run.id)).toBe(false);
      expect(run).toMatchObject({
        status: "cancelled",
        errorCode: "provider_limit_wait",
        resultJson: {
          providerLimitWait: {
            preemptive: true,
            connectionId: primary.connectionId,
            windowId: "5h",
            usedPercent: 92,
          },
        },
      });
    }

    // High and critical priority runs proceed on the same connection.
    const highRun = await wake(highWorker);
    const criticalRun = await wake(criticalWorker);
    expect(highRun.status).toBe("succeeded");
    expect(criticalRun.status).toBe("succeeded");
    expect(dispatchedContexts.has(highRun.id)).toBe(true);
    expect(dispatchedContexts.has(criticalRun.id)).toBe(true);

    // Exactly ONE board notice in the attention feed AND exactly ONE activity notice (APP-1003).
    const feed = await attentionService(db).list(c.companyId, { userId: c.userId });
    const notices = feed.items.filter((item) => item.sourceKind === "ai_connection_limit");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      dedupKey: `ai_connection_limit:${primary.connectionId}:5h:${resetAt.toISOString()}`,
      subject: {
        metadata: {
          connectionId: primary.connectionId,
          windowId: "5h",
          preemptive: true,
        },
      },
    });
    const activityNotices = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.companyId, c.companyId), eq(activityLog.action, "ai_connection.quota_hold")));
    expect(activityNotices).toHaveLength(1);

    // Simulate reset passing: usage drops and scheduled retries become due.
    aiUsageStore.clear();
    const retries = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, c.companyId), eq(heartbeatRuns.status, "scheduled_retry")));
    expect(retries.map((r) => r.agentId)).toEqual(expect.arrayContaining([low1.agentId, low2.agentId]));
    const latestRetryAt = Math.max(...retries.map((r) => r.scheduledRetryAt!.getTime()));
    await heartbeat.promoteDueScheduledRetries(new Date(latestRetryAt + 1));
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    const afterRuns = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, c.companyId));
    for (const agentId of [low1.agentId, low2.agentId]) {
      const succeeded = afterRuns.filter((r) => r.agentId === agentId && r.status === "succeeded");
      expect(succeeded.length).toBeGreaterThan(0);
    }
  }, 120_000);
});
