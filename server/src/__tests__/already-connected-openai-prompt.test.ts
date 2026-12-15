import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  connectionIntentDeliveries,
  createDb,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import { aiConnectionService } from "../services/ai-connections.js";
import { prepareManagedAiRuntime } from "../services/ai-connection-runtime.js";
import { connectionIntentService } from "../services/connection-intents.js";
import { issueRecoveryActionService } from "../services/issue-recovery-actions.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { satisfiedConnectionIntentService } from "../services/satisfied-connection-intents.js";

// Background plan observations must not send fixture credentials to a real provider.
vi.mock("../services/subscription-refresh.js", () => ({ refreshSubscriptionConnection: vi.fn().mockResolvedValue(undefined) }));

// APP-2074: an OpenAI reconnect card stayed pending after the account worked
// again, because the existing-access sweep ignored AI purpose and blocked tasks.
describe("OpenAI reconnect cards for an account that works again", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db!: ReturnType<typeof createDb>;
  let service!: ReturnType<typeof aiConnectionService>;
  let home: string | undefined;
  const companyId = randomUUID();
  const selectedBinding = { provider: "openai", method: "api_key", mode: "responsible_user" } as const;

  beforeAll(async () => {
    home = await realpath(await mkdtemp(path.join(os.tmpdir(), "paperclip-openai-prompt-")));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "openai-prompt-fixture");
    database = await startEmbeddedPostgresTestDatabase("paperclip-openai-prompt-db-");
    db = createDb(database.connectionString);
    service = aiConnectionService(db);
    await db.insert(companies).values({ id: companyId, name: "OpenAI prompt tests", issuePrefix: "AOP" });
  }, 90_000);
  afterAll(async () => { await database?.cleanup(); vi.unstubAllEnvs(); if (home) await rm(home, { recursive: true, force: true }); });

  /** An agent whose run failed on its own OpenAI account, with the reconnect card that failure created. */
  async function failedRunCard(userId: string, name: string) {
    const id = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id, companyId, name: `${name} verifier`, adapterType: "codex_local", runtimeConfig: { aiConnection: selectedBinding } });
    await db.insert(issues).values({ id: issueId, companyId, title: `${name} with OpenAI`, status: "in_progress", assigneeAgentId: id });
    const account = await service.save(companyId, userId, { provider: "openai", method: "api_key", ownership: "personal", name: `${name} account`, apiKey: "fixture", agentIds: [id], allAgents: false }, `fixture-${userId}-key`);
    const runtime = await prepareManagedAiRuntime(db, { companyId, agentId: id, responsibleUserId: userId, adapterType: "codex_local", binding: selectedBinding, config: {} });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: id, status: "failed", errorCode: "acpx_auth_required", responsibleUserId: userId,
      contextSnapshot: { issueId, aiConnection: { ...runtime.attribution, identity: runtime.identity } } });
    await runtime.cleanup();
    const card = await connectionIntentService(db).requestForRunAuthFailure(runId);
    return { id, issueId, runId, account, card };
  }

  it("retires the reconnect card only for the current configuration recovery", async () => {
    const userId = "stale-openai-card";
    const { id, issueId, runId, account, card } = await failedRunCard(userId, "Stale card");
    expect(card).toMatchObject({ state: "needs_user_action", service: "openai" });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, issueId));
    const cardRow = async () => (await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, card!.interactionId!)))[0]!;

    await db.update(heartbeatRuns).set({
      errorCode: "configuration_incomplete",
      resultJson: { configurationIncomplete: { reason: "ai_connection_unavailable" } },
    }).where(eq(heartbeatRuns.id, runId));

    // The failed account is not usable: the card must stay for the board.
    await satisfiedConnectionIntentService(db).sweepPending();
    expect((await cardRow()).status).toBe("pending");

    // The same account is reverified outside the card (for example from Apps).
    await service.save(companyId, userId, { provider: "openai", method: "api_key", ownership: "personal", name: "Stale card account", connectionId: account.connectionId, apiKey: "fixture", agentIds: [id], allAgents: false }, `fixture-${userId}-key`);
    await satisfiedConnectionIntentService(db).sweepPending();
    // Account availability alone cannot resolve a block owned by a person.
    expect(await cardRow()).toMatchObject({ status: "pending", resolvedByUserId: null, result: null });
    expect(await db.select().from(connectionIntentDeliveries)
      .where(eq(connectionIntentDeliveries.interactionId, card!.interactionId!))).toHaveLength(0);
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]!.status).toBe("blocked");

    await issueRecoveryActionService(db).upsertSourceScoped({
      companyId, sourceIssueId: issueId, kind: "configuration_validation",
      cause: "configuration_incomplete", fingerprint: `ai:${issueId}`,
      nextAction: "Reconnect", ownerType: "board", evidence: { latestRunId: runId },
    });
    await satisfiedConnectionIntentService(db).sweepPending();
    expect(await cardRow()).toMatchObject({
      status: "expired", resolvedByUserId: null,
      result: { outcome: "expired", connectionId: account.connectionId },
    });
    expect(await db.select().from(connectionIntentDeliveries)
      .where(eq(connectionIntentDeliveries.interactionId, card!.interactionId!))).toHaveLength(1);
  });

  // APP-7112 (APP-780): the agent ran successfully on the task after the card's
  // failed run, and the task is now blocked on a dependency, not on this card.
  it("retires a blocked task's card that a later successful run superseded, without continuing the task", async () => {
    const userId = "superseded-openai-card";
    const { id, issueId, runId, account, card } = await failedRunCard(userId, "Superseded card");
    await db.update(issues).set({ status: "blocked", responsibleUserId: userId }).where(eq(issues.id, issueId));
    await db.update(heartbeatRuns).set({
      errorCode: "configuration_incomplete",
      resultJson: { configurationIncomplete: { reason: "ai_connection_unavailable" } },
    }).where(eq(heartbeatRuns.id, runId));
    const cardRow = async () => (await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, card!.interactionId!)))[0]!;
    const laterRun = (status: "failed" | "succeeded", offsetMs: number) => db.insert(heartbeatRuns).values({ companyId, agentId: id, status,
      responsibleUserId: userId, contextSnapshot: { issueId }, createdAt: new Date(Date.now() + offsetMs) });

    // A later run that also failed is no evidence that the account works.
    await laterRun("failed", 1_000);
    await satisfiedConnectionIntentService(db).sweepPending();
    expect((await cardRow()).status).toBe("pending");

    // A later success alone is not enough: the account must be usable now.
    await laterRun("succeeded", 2_000);
    await satisfiedConnectionIntentService(db).sweepPending();
    expect((await cardRow()).status).toBe("pending");

    await service.save(companyId, userId, { provider: "openai", method: "api_key", ownership: "personal", name: "Superseded card account", connectionId: account.connectionId, apiKey: "fixture", agentIds: [id], allAgents: false }, `fixture-${userId}-key`);
    await satisfiedConnectionIntentService(db).sweepPending();
    expect(await cardRow()).toMatchObject({
      status: "expired", resolvedByUserId: null,
      result: { outcome: "expired", connectionId: account.connectionId },
    });
    // The card never owned the current block: nothing continues or unblocks the task.
    expect(await db.select().from(connectionIntentDeliveries)
      .where(eq(connectionIntentDeliveries.interactionId, card!.interactionId!))).toHaveLength(0);
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]!.status).toBe("blocked");
  });

  it("does not leave an AI card pending on a closed task", async () => {
    const { issueId, card } = await failedRunCard("closed-openai-card", "Closed card");
    await issueThreadInteractionService(db).expirePendingInteractionsForTerminalIssue({ id: issueId, companyId, status: "done" });
    const [row] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, card!.interactionId!));
    expect(row).toMatchObject({ status: "expired", result: { outcome: "expired" } });
  });
});
