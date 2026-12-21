import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRunEvents, heartbeatRuns, issues } from "@paperclipai/db";
import { extractClaudeRetryNotBefore, isClaudeProviderQuotaError } from "@paperclipai/adapter-claude-local/server";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { aiUsageStore } from "../services/ai-usage-store.js";
import { heartbeatService } from "../services/heartbeat.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { aiConnectionLimit, listActiveAiConnectionLimits } from "../services/ai-connection-limits.js";
import { attentionService } from "../services/attention.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping AI connection limit tests: ${recoveryPostgresSupport.reason}`);

/** The provider response from the 2026-11-25 incident, verbatim. */
const SUBSCRIPTION_LIMIT = "You've hit your 5-hour limit · resets 3:50pm (UTC)";

/**
 * A subscription window belongs to the AI connection. One limit response must
 * produce one limited connection and one board notice, hold every agent on the
 * connection without failed runs or `error` status, fail over to another
 * company connection for the provider when one is usable, and dispatch the
 * held work once the window resets.
 */
describePostgres("AI connection usage limit, end to end", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const adapterType = "codex_local";
  /** Agents whose next provider call answers with the subscription limit. */
  const limitedAgents = new Set<string>();
  const googleFailures = new Map<string, string | undefined>();
  const dispatched = new Map<string, string>();
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-ai-connection-limit-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-ai-connection-limit-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: "gemini_local", supportsLocalAgentJwt: false,
      execute: async input => {
        dispatched.set(input.runId, input.agent.id);
        const retryAt = googleFailures.get(input.agent.id);
        const message = "Your AI credits balance is too low to continue.";
        return {
          exitCode: 1, signal: null, timedOut: false, errorMessage: message, errorCode: "native_provider_usage_limit",
          resultJson: { providerFailure: {
            schema: "paperclip.provider-failure.v1", provider: "antigravity", phase: "turn",
            category: "quota_exhausted", retryability: "requires_action", message, ...(retryAt ? { retryAt } : {}),
          } },
        };
      },
      testEnvironment: async () => ({ adapterType: "gemini_local", status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
    // A fake provider behind real dispatch and real AI connection selection.
    // Its limit answer goes through the Claude adapter's own classifiers.
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        dispatched.set(input.runId, input.agent.id);
        if (limitedAgents.delete(input.agent.id)) {
          const errorMessage = `Claude run failed: subtype=success: ${SUBSCRIPTION_LIMIT}`;
          const providerQuota = isClaudeProviderQuotaError({ errorMessage });
          const retryNotBefore = providerQuota ? extractClaudeRetryNotBefore({ errorMessage })?.toISOString() ?? null : null;
          return {
            exitCode: 1, signal: null, timedOut: false, errorMessage,
            errorCode: providerQuota ? "provider_quota" : "claude_transient_upstream",
            errorFamily: providerQuota ? "provider_quota" : "transient_upstream",
            retryNotBefore,
            resultJson: { errorFamily: providerQuota ? "provider_quota" : "transient_upstream", retryNotBefore },
          };
        }
        await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, String(input.context.issueId)));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 60_000);

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    unregisterServerAdapter("gemini_local");
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function seedCompany(provider: "openai" | "google" = "openai") {
    const companyId = randomUUID();
    const userId = `limit-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Limit user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "AI connection limit fixture", issuePrefix: `A${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "owner" });
    let issueNumber = 0;
    const connection = async (name: string, agentIds: string[] = []) => {
      const credential = `fixture-${name}-${companyId}`;
      const account = await aiConnectionService(db).save(companyId, userId, {
        provider, method: "api_key", ownership: "shared", name, apiKey: credential, agentIds, allAgents: agentIds.length === 0,
      }, credential);
      return { ...account, name };
    };
    const agent = async (name: string, account: { connectionId: string; grantId: string }) => {
      const agentId = randomUUID(), issueId = randomUUID();
      await db.insert(agents).values({ id: agentId, companyId, name, adapterType: provider === "google" ? "gemini_local" : adapterType, status: "idle", adapterConfig: {},
        runtimeConfig: { aiConnection: { mode: "shared", provider, method: "api_key", connectionId: account.connectionId, grantId: account.grantId } } });
      await db.insert(issues).values({ id: issueId, companyId, title: `${name} task`, status: "todo", assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: ++issueNumber });
      return { agentId, issueId };
    };
    return { companyId, userId, connection, agent, companySlug: ("A" + companyId.slice(0, 6)).toLowerCase() };
  }

  async function wake(f: { agentId: string; issueId: string }) {
    const run = await heartbeat.wakeup(f.agentId, { source: "automation", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId } });
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    return finished;
  }

  const runsOf = (companyId: string) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));

  it("turns one limit response into one limited connection and one notice, holds the connection, and resumes after the reset", async () => {
    const c = await seedCompany();
    const primary = await c.connection("Primary Claude");
    const first = await c.agent("Engineer", primary);
    const peers = [await c.agent("CTO", primary), await c.agent("Cycle Time Engineer", primary), await c.agent("Platform Reliability", primary)];

    // 1. The provider answers with the subscription limit: classified as a quota, not transient.
    limitedAgents.add(first.agentId);
    const limitRun = await wake(first);
    expect(dispatched.get(limitRun.id)).toBe(first.agentId);
    const expectedReset = extractClaudeRetryNotBefore({ errorMessage: SUBSCRIPTION_LIMIT }, limitRun.finishedAt ?? new Date())!;
    expect(limitRun).toMatchObject({ status: "failed", errorCode: "provider_quota" });
    expect(limitRun.resultJson).toMatchObject({ errorFamily: "provider_quota" });
    expect((limitRun.contextSnapshot as { aiConnection?: { connectionId?: string } }).aiConnection?.connectionId).toBe(primary.connectionId);

    // 2. The connection is limited until the reset: one state, one board notice.
    const limits = await listActiveAiConnectionLimits(db, c.companyId, new Date());
    expect(limits).toHaveLength(1);
    expect(limits[0]).toMatchObject({ connectionId: primary.connectionId, connectionName: "Primary Claude", sourceRunId: limitRun.id, resetReported: true });
    expect(Math.abs(limits[0]!.resetAt.getTime() - expectedReset.getTime())).toBeLessThan(60 * 60_000);

    // 3. Every other wake on the connection waits: no dispatch, no new failed run, no `error`.
    const held = [];
    for (const peer of peers) held.push(await wake(peer));
    for (const run of held) {
      expect(dispatched.has(run.id)).toBe(false);
      expect(run).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait",
        resultJson: { providerLimitWait: { connectionId: primary.connectionId, sourceRunId: limitRun.id } } });
    }
    const failed = (await runsOf(c.companyId)).filter(run => run.status === "failed");
    expect(failed.map(run => run.id)).toEqual([limitRun.id]);
    for (const agentId of [first.agentId, ...peers.map(peer => peer.agentId)]) {
      const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
      expect(agent.status).not.toBe("error");
    }

    // Still one notice per connection and window, however many runs were held.
    const feed = await attentionService(db).list(c.companyId, { userId: c.userId });
    const notices = feed.items.filter(item => item.sourceKind === "ai_connection_limit");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      dedupKey: `ai_connection_limit:${primary.connectionId}:${limits[0]!.resetAt.toISOString()}`,
      subject: { kind: "run", id: limitRun.id, metadata: { connectionId: primary.connectionId } },
    });

    // 4. The reset passes. Model it by moving the limit evidence back past its reset.
    await db.update(heartbeatRuns).set({
      startedAt: new Date(Date.now() - 25 * 60 * 60_000), finishedAt: new Date(Date.now() - 25 * 60 * 60_000),
    }).where(eq(heartbeatRuns.id, limitRun.id));
    expect(await aiConnectionLimit(db, { companyId: c.companyId, connectionId: primary.connectionId, now: new Date() })).toBeNull();
    const queued = (await runsOf(c.companyId)).filter(run => run.status === "scheduled_retry");
    expect(queued.map(run => run.agentId)).toEqual(expect.arrayContaining(peers.map(peer => peer.agentId)));
    const latestRetryAt = Math.max(...queued.map(run => run.scheduledRetryAt!.getTime()));
    await heartbeat.promoteDueScheduledRetries(new Date(latestRetryAt + 1));
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    // The held work dispatches and succeeds on the connection; the notice is gone.
    const after = await runsOf(c.companyId);
    for (const agentId of peers.map(peer => peer.agentId)) {
      const succeeded = after.filter(run => run.agentId === agentId && run.status === "succeeded");
      expect(succeeded.length).toBeGreaterThan(0);
      expect(succeeded.every(run => dispatched.has(run.id))).toBe(true);
    }
    expect(after.filter(run => run.status === "failed").map(run => run.id)).toEqual([limitRun.id]);
    const cleared = await attentionService(db).list(c.companyId, { userId: c.userId });
    expect(cleared.items.some(item => item.sourceKind === "ai_connection_limit")).toBe(false);
  }, 120_000);

  it("fails over to another permitted company connection for the provider, and waits when none is permitted", async () => {
    const c = await seedCompany();
    const primary = await c.connection("Primary Claude");
    const first = await c.agent("Engineer", primary);
    const peer = await c.agent("CTO", primary);
    const stranger = await c.agent("Unrelated agent", primary);
    // Installed only for `peer`: the only other agent may not use it.
    const backup = await c.connection("Backup Claude", [peer.agentId]);

    limitedAgents.add(first.agentId);
    const limitRun = await wake(first);
    expect(limitRun).toMatchObject({ status: "failed", errorCode: "provider_quota" });

    // The peer's wake runs on the backup connection instead of waiting.
    const failedOver = await wake(peer);
    expect(dispatched.get(failedOver.id)).toBe(peer.agentId);
    expect(failedOver.status).toBe("succeeded");
    expect((failedOver.contextSnapshot as { aiConnection?: { connectionId?: string } }).aiConnection?.connectionId).toBe(backup.connectionId);
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, failedOver.id));
    expect(events.some(event => event.message?.includes("using Backup Claude for this run"))).toBe(true);
    // The agent stays bound to its own connection.
    const [peerAgent] = await db.select().from(agents).where(eq(agents.id, peer.agentId));
    expect((peerAgent.runtimeConfig as { aiConnection: { connectionId: string } }).aiConnection.connectionId).toBe(primary.connectionId);
    // A success on the backup does not clear the primary's limit.
    expect(await aiConnectionLimit(db, { companyId: c.companyId, connectionId: primary.connectionId, now: new Date() }))
      .toMatchObject({ sourceRunId: limitRun.id });

    // An agent the backup is not installed for waits for the reset instead.
    const waited = await wake(stranger);
    expect(dispatched.has(waited.id)).toBe(false);
    expect(waited).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait",
      resultJson: { providerLimitWait: { connectionId: primary.connectionId } } });
    const retry = (await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.agentId, stranger.agentId), eq(heartbeatRuns.status, "scheduled_retry"))));
    expect(retry).toHaveLength(1);
    expect((await runsOf(c.companyId)).filter(run => run.status === "failed").map(run => run.id)).toEqual([limitRun.id]);
  }, 120_000);

  it.each(["runner", "store", "late", "unknown"])("holds Google siblings before dispatch (reset source %s)", async source => {
    const c = await seedCompany("google");
    const primary = await c.connection("Company Antigravity");
    const first = await c.agent("First", primary);
    const now = new Date();
    const resetAt = new Date(now.getTime() + 60 * 3600_000).toISOString();
    function observeExhaustion() {
      aiUsageStore.recordRunObservation({
        companySlug: c.companySlug, provider: "google", accountId: primary.connectionId,
        snapshot: {
          schema: "paperclip.provider.rate_limits.v1", provider: "google", observedAt: now.toISOString(), credits: null, limitReached: null,
          windows: [{ id: "google.gemini-weekly", label: "Weekly", shortLabel: "Weekly", windowMinutes: 10080,
            usedPercent: 99, resetsAt: resetAt, status: null }],
        },
      });
    }
    if (source === "store") observeExhaustion();
    if (source === "runner") googleFailures.set(first.agentId, resetAt);
    const failed = await wake(first);
    const id = failed.id;
    expect(dispatched.get(id)).toBe(first.agentId);
    expect(failed.status).toBe("failed");
    if (source === "store" || source === "runner") {
      expect(failed.resultJson).toMatchObject({ providerFailure: { retryAt: resetAt } });
      aiUsageStore.clear();
      const nextDay = new Date(now.getTime() + 25 * 3600_000);
      expect(await aiConnectionLimit(db, { companyId: c.companyId, connectionId: primary.connectionId, now: nextDay }))
        .toMatchObject({ resetAt: new Date(resetAt) });
    } else {
      expect(failed.resultJson).not.toHaveProperty("providerFailure.retryAt");
    }
    if (source === "late") observeExhaustion();
    const expected = source === "unknown" ? new Date(failed.finishedAt!.getTime() + 3600_000).toISOString() : resetAt;
    for (const name of ["Engineer", "Reviewer"]) {
      const held = await wake(await c.agent(name, primary));
      expect(dispatched.has(held.id)).toBe(false);
      expect(held).toMatchObject({ status: "cancelled", errorCode: "provider_limit_wait", resultJson: {
        providerLimitWait: { sourceRunId: id, resetReported: source !== "unknown", resetAt: expected },
      } });
    }
    expect(await listActiveAiConnectionLimits(db, c.companyId, now)).toMatchObject([
      { connectionId: primary.connectionId, resetAt: new Date(expected), sourceRunId: id },
    ]);
    const feed = await attentionService(db).list(c.companyId, { userId: c.userId });
    expect(feed.items.filter(item => item.sourceKind === "ai_connection_limit")).toHaveLength(1);
    expect(await aiConnectionLimit(db, { companyId: c.companyId, connectionId: primary.connectionId, now: new Date(expected) })).toBeNull();
  });
});
