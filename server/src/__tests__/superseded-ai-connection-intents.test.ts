import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  connectionIntentDeliveries,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import { aiConnectionService } from "../services/ai-connections.js";
import { prepareManagedAiRuntime } from "../services/ai-connection-runtime.js";
import { connectionIntentService } from "../services/connection-intents.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { satisfiedConnectionIntentService } from "../services/satisfied-connection-intents.js";
import {
  retireSupersededAiConnectionIntentsAfterAgentUpdate,
  SUPERSEDED_AI_CONFIGURATION_REASON,
} from "../services/superseded-ai-connection-intents.js";

// Background plan observations must not send fixture credentials to a real provider.
vi.mock("../services/subscription-refresh.js", () => ({ refreshSubscriptionConnection: vi.fn().mockResolvedValue(undefined) }));

// APP-5696: after an agent switched AI provider, its pending reconnect card for
// the old provider failed with "The agent’s AI configuration changed" (HTTP 409)
// whenever the board opened it, and nothing ever retired it.
describe("AI reconnect cards superseded by an agent's AI configuration change", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db!: ReturnType<typeof createDb>;
  let service!: ReturnType<typeof aiConnectionService>;
  let home: string | undefined;
  const companyId = randomUUID();
  const openai = { provider: "openai", method: "api_key", mode: "responsible_user" } as const;
  const anthropic = { provider: "anthropic", method: "api_key", mode: "responsible_user" } as const;

  beforeAll(async () => {
    home = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-superseded-ai-")));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "superseded-ai-fixture");
    database = await startEmbeddedPostgresTestDatabase("paperclip-superseded-ai-db-");
    db = createDb(database.connectionString);
    service = aiConnectionService(db);
    await db.insert(companies).values({ id: companyId, name: "Superseded AI cards", issuePrefix: "SAI" });
  }, 90_000);
  afterAll(async () => { await database?.cleanup(); vi.unstubAllEnvs(); if (home) await rm(home, { recursive: true, force: true }); });

  /** An agent whose run failed on its OpenAI account, with the reconnect card that failure created. */
  async function failedRunCard(name: string) {
    const userId = `user-${randomUUID()}`;
    const id = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    await db.insert(authUsers).values({ id: userId, name, email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id, companyId, name: `${name} engineer`, adapterType: "codex_local", runtimeConfig: { aiConnection: openai } });
    await db.insert(issues).values({ id: issueId, companyId, title: `${name} task`, status: "in_progress", assigneeAgentId: id, responsibleUserId: userId });
    await service.save(companyId, userId, { provider: "openai", method: "api_key", ownership: "personal", name: `${name} OpenAI`, apiKey: "fixture", agentIds: [id], allAgents: false }, `fixture-${userId}-openai`);
    const runtime = await prepareManagedAiRuntime(db, { companyId, agentId: id, responsibleUserId: userId, adapterType: "codex_local", binding: openai, config: {} });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: id, status: "failed", errorCode: "acpx_auth_required", responsibleUserId: userId,
      contextSnapshot: { issueId, aiConnection: { ...runtime.attribution, identity: runtime.identity } } });
    await runtime.cleanup();
    const card = await connectionIntentService(db).requestForRunAuthFailure(runId);
    expect(card).toMatchObject({ state: "needs_user_action", service: "openai" });
    return { userId, agentId: id, issueId, runId, interactionId: card!.interactionId! };
  }

  const cardRow = async (id: string) => (await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, id)))[0]!;
  const agentRow = async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0]!;
  const switchToAnthropic = async (agentId: string) => {
    const before = await agentRow(agentId);
    const [after] = await db.update(agents).set({ adapterType: "claude_local", runtimeConfig: { ...before.runtimeConfig, aiConnection: anthropic } })
      .where(eq(agents.id, agentId)).returning();
    return { before, after: after! };
  };

  it("retires the old provider's card when the agent switches provider, and leaves same-provider cards alone", async () => {
    const switched = await failedRunCard("Switched");
    const unchanged = await failedRunCard("Unchanged");
    const { before, after } = await switchToAnthropic(switched.agentId);

    // Red: the card is now permanently un-completable.
    await expect(connectionIntentService(db).setupOptions(switched.interactionId))
      .rejects.toMatchObject({ status: 409, message: "The agent’s AI configuration changed. Start a new execution." });

    const wakeup = vi.fn();
    expect(await retireSupersededAiConnectionIntentsAfterAgentUpdate(db, before, after, { wakeup })).toMatchObject({ scanned: 1, retired: 1 });
    expect(await cardRow(switched.interactionId)).toMatchObject({
      status: "expired", resolvedByUserId: null, resolvedByAgentId: null,
      result: { outcome: "expired", reason: expect.stringContaining("AI configuration changed") },
    });
    // Never recorded as "already connected", so nothing queues a continuation.
    expect("connectionId" in ((await cardRow(switched.interactionId)).result as object)).toBe(false);
    expect(await db.select().from(connectionIntentDeliveries).where(eq(connectionIntentDeliveries.interactionId, switched.interactionId))).toHaveLength(0);
    const [logged] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, switched.issueId),
      eq(activityLog.action, "issue.thread_interaction_expired")));
    expect(logged).toMatchObject({ actorType: "system", actorId: "connection-reconciliation",
      details: expect.objectContaining({ interactionId: switched.interactionId, reason: SUPERSEDED_AI_CONFIGURATION_REASON }) });
    // An in-progress task is not restored or woken.
    expect(wakeup).not.toHaveBeenCalled();

    // The other agent's card for its current provider is untouched.
    expect((await cardRow(unchanged.interactionId)).status).toBe("pending");
    const same = await agentRow(unchanged.agentId);
    expect(await retireSupersededAiConnectionIntentsAfterAgentUpdate(db, same, { ...same, adapterConfig: { ...same.adapterConfig, model: "gpt-5" } }))
      .toMatchObject({ retired: 0 });
    expect((await cardRow(unchanged.interactionId)).status).toBe("pending");
  });

  it("does nothing when the update did not change what selects the AI provider", async () => {
    const card = await failedRunCard("Rename");
    const { after } = await switchToAnthropic(card.agentId);
    // Same before and after: the route seam skips the scan entirely.
    expect(await retireSupersededAiConnectionIntentsAfterAgentUpdate(db, after, { ...after, status: "idle" })).toEqual({ scanned: 0, retired: 0 });
    expect((await cardRow(card.interactionId)).status).toBe("pending");
  });

  it("backfills already-stranded cards on the reconciliation sweep", async () => {
    const stranded = await failedRunCard("Stranded");
    await switchToAnthropic(stranded.agentId);
    const result = await satisfiedConnectionIntentService(db).sweepPending();
    expect(result.superseded).toBeGreaterThanOrEqual(1);
    expect(await cardRow(stranded.interactionId)).toMatchObject({ status: "expired", result: { outcome: "expired" } });
    // A second sweep finds nothing more to do for it.
    await satisfiedConnectionIntentService(db).sweepPending();
    expect((await cardRow(stranded.interactionId)).status).toBe("expired");
  });

  it("leaves a card alone while its run is still live", async () => {
    const live = await failedRunCard("Live");
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, live.runId));
    const { before, after } = await switchToAnthropic(live.agentId);
    expect(await retireSupersededAiConnectionIntentsAfterAgentUpdate(db, before, after)).toMatchObject({ retired: 0 });
    expect((await cardRow(live.interactionId)).status).toBe("pending");
  });

  it("leaves agentSetup cards and same-provider unbound agents pending, while retiring unbound agents switched to another adapter", async () => {
    const setupCard = await failedRunCard("Setup");
    await db.update(issueThreadInteractions).set({
      payload: { version: 1, purpose: "ai", serviceSlug: "openai", serviceName: "OpenAI",
        requestingAgentId: setupCard.agentId, requestingAgentName: "Setup engineer", phase: "requested", agentSetup: true },
    }).where(eq(issueThreadInteractions.id, setupCard.interactionId));

    const unboundSame = await failedRunCard("Unbound same");
    await db.update(agents).set({ runtimeConfig: {} }).where(eq(agents.id, unboundSame.agentId));

    const unboundSwitched = await failedRunCard("Unbound switched");
    await db.update(agents).set({ adapterType: "claude_local", runtimeConfig: {} }).where(eq(agents.id, unboundSwitched.agentId));

    await satisfiedConnectionIntentService(db).sweepPending();

    expect((await cardRow(setupCard.interactionId)).status).toBe("pending");
    expect((await cardRow(unboundSame.interactionId)).status).toBe("pending");
    expect(await cardRow(unboundSwitched.interactionId)).toMatchObject({
      status: "expired",
      result: { outcome: "expired", reason: expect.stringContaining("AI configuration changed") },
    });
  });

  /** Block the task on the card's failed run, as heartbeat recovery does for an AI configuration failure. */
  async function blockOnObsoleteRepair(card: Awaited<ReturnType<typeof failedRunCard>>) {
    await db.update(heartbeatRuns).set({ errorCode: "configuration_incomplete",
      resultJson: { configurationIncomplete: { reason: "ai_connection_unavailable" } } }).where(eq(heartbeatRuns.id, card.runId));
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, card.issueId));
    await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId: card.issueId, kind: "configuration_validation", cause: "configuration_incomplete",
      fingerprint: `ai:${card.issueId}`, nextAction: "Reconnect", ownerType: "board", evidence: { latestRunId: card.runId },
    });
  }

  it("lifts a block that only waited on the superseded repair once the new account is ready, and wakes the agent once", async () => {
    const card = await failedRunCard("Restored");
    await blockOnObsoleteRepair(card);
    const { before, after } = await switchToAnthropic(card.agentId);
    await service.save(companyId, card.userId, { provider: "anthropic", method: "api_key", ownership: "personal", name: "Restored Anthropic",
      apiKey: "fixture", agentIds: [card.agentId], allAgents: false }, `fixture-${card.userId}-anthropic`);

    const wakeup = vi.fn(async () => null);
    expect(await retireSupersededAiConnectionIntentsAfterAgentUpdate(db, before, after, { wakeup: wakeup as never })).toMatchObject({ retired: 1 });
    expect((await db.select().from(issues).where(eq(issues.id, card.issueId)))[0]!.status).toBe("in_progress");
    const [recovery] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, card.issueId));
    expect(recovery).toMatchObject({ status: "resolved", outcome: "restored" });
    expect(wakeup).toHaveBeenCalledTimes(1);
    expect(wakeup).toHaveBeenCalledWith(card.agentId, expect.objectContaining({
      requestedByActorType: "system", requestedByActorId: "connection-reconciliation",
      idempotencyKey: `connection-intent:${card.interactionId}:superseded`,
    }));
  });

  it("keeps the block when the new account is not ready or a dependency is unfinished", async () => {
    const notReady = await failedRunCard("Not ready");
    await blockOnObsoleteRepair(notReady);
    const switched = await switchToAnthropic(notReady.agentId);
    expect(await retireSupersededAiConnectionIntentsAfterAgentUpdate(db, switched.before, switched.after)).toMatchObject({ retired: 1 });
    expect((await db.select().from(issues).where(eq(issues.id, notReady.issueId)))[0]!.status).toBe("blocked");

    const dependent = await failedRunCard("Dependent");
    await blockOnObsoleteRepair(dependent);
    const blockerId = randomUUID();
    await db.insert(issues).values({ id: blockerId, companyId, title: "Unfinished dependency", status: "todo" });
    await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: dependent.issueId, type: "blocks" });
    const moved = await switchToAnthropic(dependent.agentId);
    await service.save(companyId, dependent.userId, { provider: "anthropic", method: "api_key", ownership: "personal", name: "Dependent Anthropic",
      apiKey: "fixture", agentIds: [dependent.agentId], allAgents: false }, `fixture-${dependent.userId}-anthropic`);
    const wakeup = vi.fn();
    expect(await retireSupersededAiConnectionIntentsAfterAgentUpdate(db, moved.before, moved.after, { wakeup })).toMatchObject({ retired: 1 });
    expect((await db.select().from(issues).where(eq(issues.id, dependent.issueId)))[0]!.status).toBe("blocked");
    expect(wakeup).not.toHaveBeenCalled();
  });
});
