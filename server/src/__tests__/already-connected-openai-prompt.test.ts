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
import { connectionIntentDeliveryService } from "../services/connection-intent-delivery.js";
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
    return { id, issueId, account, card };
  }

  it("retires a stale OpenAI reconnect card on a blocked task once the agent's own account works again", async () => {
    const userId = "stale-openai-card";
    const { id, issueId, account, card } = await failedRunCard(userId, "Stale card");
    expect(card).toMatchObject({ state: "needs_user_action", service: "openai" });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, issueId));
    const cardRow = async () => (await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, card!.interactionId!)))[0]!;

    // The failed account is not usable: the card must stay for the board.
    await satisfiedConnectionIntentService(db).sweepPending();
    expect((await cardRow()).status).toBe("pending");

    // The same account is reverified outside the card (for example from Apps).
    await service.save(companyId, userId, { provider: "openai", method: "api_key", ownership: "personal", name: "Stale card account", connectionId: account.connectionId, apiKey: "fixture", agentIds: [id], allAgents: false }, `fixture-${userId}-key`);
    await satisfiedConnectionIntentService(db).sweepPending();
    expect(await cardRow()).toMatchObject({ status: "expired", resolvedByUserId: null, result: { outcome: "expired", connectionId: account.connectionId } });
    // Without its own configuration-incomplete recovery action the blocked task
    // stays blocked for a human, and the system retirement settles once.
    const wakeup = vi.fn();
    await connectionIntentDeliveryService(db, { wakeup } as never).deliver(card!.interactionId!);
    expect(wakeup).not.toHaveBeenCalled();
    const [delivery] = await db.select().from(connectionIntentDeliveries).where(eq(connectionIntentDeliveries.interactionId, card!.interactionId!));
    expect(delivery?.deliveredAt).not.toBeNull();
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]!.status).toBe("blocked");
  });

  it("does not leave an AI card pending on a closed task", async () => {
    const { issueId, card } = await failedRunCard("closed-openai-card", "Closed card");
    await issueThreadInteractionService(db).expirePendingInteractionsForTerminalIssue({ id: issueId, companyId, status: "done" });
    const [row] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, card!.interactionId!));
    expect(row).toMatchObject({ status: "expired", result: { outcome: "expired" } });
  });
});
