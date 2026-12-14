import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  heartbeatRuns,
  inboxDismissals,
  issueRecoveryActions,
  issueRelations,
  issues,
} from "@paperclipai/db";
import { ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { attentionRoutes } from "../routes/attention.js";
import { attentionService } from "../services/attention.js";
import { terminalBlockerAutoWakeFingerprint, terminalBlockerAutoWakeKey } from "../services/attention-source-eligibility.js";
import {
  createAttentionServiceHarness,
  describeAttentionEmbeddedPostgres,
} from "./helpers/attention-service-harness.js";

const MINUTE = 60_000;
const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE);

function createApp(db: ReturnType<typeof createAttentionServiceHarness>["db"], actor: express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", attentionRoutes(db));
  app.use(errorHandler);
  return app;
}

describeAttentionEmbeddedPostgres("attention blocker projection", () => {
  const h = createAttentionServiceHarness();

  it("suppresses an eligible idle-agent stranded terminal blocker while auto-wake is pending or active", async () => {
    const db = h.db;
    const { companyId, workerId, reviewerId, prefix } = await h.seedCompany("ABP");
    const terminalId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-1`,
      title: "Sensitive terminal title that must not leak",
      status: "in_review",
      assigneeAgentId: reviewerId,
      updatedAt: ago(6),
      createdAt: ago(6),
    });
    const blockedId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-2`,
      title: "Blocked dependent",
      status: "blocked",
      assigneeAgentId: workerId,
      updatedAt: ago(6),
      createdAt: ago(6),
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: terminalId,
      relatedIssueId: blockedId,
      type: "blocks",
    });

    const pendingProjection = await attentionService(db).blockerProjection(companyId);
    expect(pendingProjection.scope).toBe("canonical_without_personal_dismissals");
    expect(pendingProjection.counts).toMatchObject({
      surfacedTerminalBlockerCount: 0,
      surfacedIdleAgentNonExhaustedCount: 0,
      suppressedByAutoWakeCount: 1,
      suppressedByProviderLimitCount: 0,
      exhaustedCount: 0,
      humanNeededCount: 0,
    });
    expect(pendingProjection.items).toHaveLength(1);
    const pendingItem = pendingProjection.items[0]!;
    expect(pendingItem).toMatchObject({
      terminalIssue: {
        id: terminalId,
        identifier: `${prefix}-1`,
        status: "in_review",
        statusVersion: 0,
        assigneeAgentId: reviewerId,
        assigneeUserId: null,
      },
      state: "stalled",
      blockedTaskCount: 1,
      surfaced: false,
      suppressed: true,
      suppressionReason: "auto_wake_pending",
      whyNow: null,
      autoWake: {
        kind: "pending",
        attempt: 1,
        maxAttempts: 2,
        overdue: false,
        agentId: reviewerId,
        agentStatus: "idle",
      },
    });
    expect(typeof pendingItem.autoWake.dueAt).toBe("string");
    expect(Object.keys(pendingItem.terminalIssue).sort()).toEqual([
      "assigneeAgentId",
      "assigneeUserId",
      "id",
      "identifier",
      "status",
      "statusVersion",
    ]);
    expect(JSON.stringify(pendingProjection)).not.toContain("Sensitive terminal title");

    // When a run keyed to the terminal blocker is in flight (e.g. scheduled_retry
    // without an executionRunId lock), the blocker remains stranded in the graph
    // analyzer and auto-wake holds the card as auto_wake_active.
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId: reviewerId,
      status: "scheduled_retry",
      contextSnapshot: { issueId: terminalId },
      scheduledRetryAt: new Date(Date.now() + 5 * MINUTE),
      createdAt: ago(1),
      updatedAt: ago(1),
    });

    const activeProjection = await attentionService(db).blockerProjection(companyId);
    expect(activeProjection.counts.suppressedByAutoWakeCount).toBe(1);
    expect(activeProjection.counts.surfacedTerminalBlockerCount).toBe(0);
    expect(activeProjection.items[0]).toMatchObject({
      surfaced: false,
      suppressed: true,
      suppressionReason: "auto_wake_active",
      whyNow: null,
      autoWake: {
        kind: "active",
        maxAttempts: 2,
        agentId: reviewerId,
        agentStatus: "idle",
      },
    });
  });

  it("surfaces human-needed blockers (unassigned and paused agent) with exact Board Inbox whyNow parity", async () => {
    const db = h.db;
    const { companyId, workerId, prefix } = await h.seedCompany("ABH");
    const pausedAgentId = randomUUID();
    await db.insert(agents).values({
      id: pausedAgentId,
      companyId,
      name: "Paused Specialist",
      role: "engineer",
      status: "paused",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const unassignedTerminalId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-1`,
      title: "Unassigned blocker",
      status: "todo",
      assigneeAgentId: null,
      updatedAt: ago(10),
      createdAt: ago(10),
    });
    const blockedByUnassignedId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-2`,
      title: "Blocked by unassigned",
      status: "blocked",
      assigneeAgentId: workerId,
      updatedAt: ago(10),
      createdAt: ago(10),
    });
    const pausedTerminalId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-3`,
      title: "Paused agent blocker",
      status: "todo",
      assigneeAgentId: pausedAgentId,
      updatedAt: ago(10),
      createdAt: ago(10),
    });
    const blockedByPausedId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-4`,
      title: "Blocked by paused",
      status: "blocked",
      assigneeAgentId: workerId,
      updatedAt: ago(10),
      createdAt: ago(10),
    });
    await db.insert(issueRelations).values([
      { companyId, issueId: unassignedTerminalId, relatedIssueId: blockedByUnassignedId, type: "blocks" },
      { companyId, issueId: pausedTerminalId, relatedIssueId: blockedByPausedId, type: "blocks" },
    ]);

    const [feed, projection] = await Promise.all([
      attentionService(db).list(companyId, { userId: "board-user", includeDismissed: true }),
      attentionService(db).blockerProjection(companyId),
    ]);
    const feedTerminalWhyNow = new Map(
      feed.items
        .filter((item) => item.sourceKind === "blocker_attention" && item.dedupKey.startsWith("blocker:"))
        .map((item) => [item.subject.id, item.whyNow]),
    );

    expect(projection.counts).toMatchObject({
      surfacedTerminalBlockerCount: 2,
      surfacedIdleAgentNonExhaustedCount: 0,
      suppressedByAutoWakeCount: 0,
      suppressedByProviderLimitCount: 0,
      exhaustedCount: 0,
      humanNeededCount: 2,
    });
    expect(projection.counts.humanNeededByReason.unassigned).toBe(1);
    expect(projection.counts.humanNeededByReason.agent_unavailable).toBe(1);

    const byTerminal = new Map(projection.items.map((item) => [item.terminalIssue.id, item]));
    expect(byTerminal.get(unassignedTerminalId)).toMatchObject({
      surfaced: true,
      suppressed: false,
      suppressionReason: null,
      whyNow: feedTerminalWhyNow.get(unassignedTerminalId),
      autoWake: {
        kind: "human",
        reason: "unassigned",
        maxAttempts: 2,
      },
    });
    expect(byTerminal.get(pausedTerminalId)).toMatchObject({
      surfaced: true,
      suppressed: false,
      suppressionReason: null,
      whyNow: feedTerminalWhyNow.get(pausedTerminalId),
      autoWake: {
        kind: "human",
        reason: "agent_unavailable",
        maxAttempts: 2,
        agentId: pausedAgentId,
        agentStatus: "paused",
      },
    });
  });

  it("surfaces exhausted auto-wake blockers after 2 attempts with verbatim whyNow parity", async () => {
    const db = h.db;
    const { companyId, workerId, reviewerId, prefix } = await h.seedCompany("ABE");
    const terminalId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-1`,
      title: "Exhausted review blocker",
      status: "in_review",
      assigneeAgentId: reviewerId,
      updatedAt: ago(45),
      createdAt: ago(45),
    });
    const blockedId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-2`,
      title: "Waiting on exhausted review",
      status: "blocked",
      assigneeAgentId: workerId,
      updatedAt: ago(45),
      createdAt: ago(45),
    });
    await db.insert(issueRelations).values({
      companyId,
      issueId: terminalId,
      relatedIssueId: blockedId,
      type: "blocks",
    });

    const fingerprint = terminalBlockerAutoWakeFingerprint({
      status: "in_review",
      statusVersion: 0,
      assigneeAgentId: reviewerId,
    });
    await db.insert(agentWakeupRequests).values([1, 2].map((attempt) => ({
      companyId,
      agentId: reviewerId,
      source: "automation" as const,
      triggerDetail: "system" as const,
      reason: ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON,
      payload: { issueId: terminalId },
      idempotencyKey: terminalBlockerAutoWakeKey(terminalId, fingerprint, attempt),
      status: "completed" as const,
      requestedAt: ago(30 - attempt * 5),
      finishedAt: ago(29 - attempt * 5),
      updatedAt: ago(29 - attempt * 5),
    })));

    const [feed, projection] = await Promise.all([
      attentionService(db).list(companyId, { userId: "board-user", includeDismissed: true }),
      attentionService(db).blockerProjection(companyId),
    ]);
    const feedCard = feed.items.find(
      (item) => item.sourceKind === "blocker_attention" && item.dedupKey === `blocker:${terminalId}`,
    );
    expect(feedCard).toBeDefined();
    expect(feedCard?.whyNow).toContain("Auto-woke Reviewer 2×, no progress.");

    expect(projection.counts).toMatchObject({
      surfacedTerminalBlockerCount: 1,
      surfacedIdleAgentNonExhaustedCount: 0,
      suppressedByAutoWakeCount: 0,
      suppressedByProviderLimitCount: 0,
      exhaustedCount: 1,
      humanNeededCount: 0,
    });
    expect(projection.items).toHaveLength(1);
    expect(projection.items[0]).toMatchObject({
      terminalIssue: { id: terminalId, identifier: `${prefix}-1`, status: "in_review", statusVersion: 0 },
      surfaced: true,
      suppressed: false,
      suppressionReason: null,
      whyNow: feedCard?.whyNow,
      autoWake: {
        kind: "exhausted",
        attempts: 2,
        maxAttempts: 2,
        agentId: reviewerId,
        agentStatus: "idle",
      },
    });
  });

  it("matches attentionService.list(includeDismissed: true) counts with provider-limit holds and supports filters", async () => {
    const db = h.db;
    const { companyId, workerId, reviewerId, prefix } = await h.seedCompany("ABM");
    const boardActor: express.Request["actor"] = {
      type: "board",
      userId: "board-user",
      companyIds: [companyId],
      source: "session",
      isInstanceAdmin: true,
    };

    // 1) Idle agent auto-wake pending (suppressed by auto_wake_pending)
    const pendingTerminalId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-1`,
      title: "Pending auto-wake blocker",
      status: "todo",
      assigneeAgentId: reviewerId,
      updatedAt: ago(6),
      createdAt: ago(6),
    });
    const blockedByPendingId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-2`,
      title: "Blocked by pending",
      status: "blocked",
      assigneeAgentId: workerId,
      updatedAt: ago(6),
      createdAt: ago(6),
    });

    // 2) Unassigned blocker with active provider-limit hold (suppressed by provider_limit_hold)
    const heldTerminalId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-3`,
      title: "Provider-held blocker",
      status: "todo",
      assigneeAgentId: null,
      updatedAt: ago(15),
      createdAt: ago(15),
    });
    const blockedByHeldId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-4`,
      title: "Blocked by provider hold",
      status: "blocked",
      assigneeAgentId: workerId,
      updatedAt: ago(15),
      createdAt: ago(15),
    });
    const holdRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: holdRunId,
      companyId,
      agentId: workerId,
      issueId: heldTerminalId,
      status: "failed",
      errorCode: "native_provider_usage_limit",
      contextSnapshot: { issueId: heldTerminalId },
      createdAt: ago(12),
      updatedAt: ago(12),
      finishedAt: ago(12),
    });
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: heldTerminalId,
      kind: "provider_usage_limit",
      cause: "native_provider_usage_limit",
      status: "active",
      ownerType: "board",
      fingerprint: `limit:${holdRunId}`,
      nextAction: "Wait for provider limit reset.",
      evidence: { runId: holdRunId, providerLimitResetAt: new Date(Date.now() + 60 * MINUTE).toISOString() },
      createdAt: ago(12),
      updatedAt: ago(12),
    });

    // 3) Surfaced unassigned blocker (even if personally dismissed by board-user!)
    const surfacedTerminalId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-5`,
      title: "Surfaced human blocker",
      status: "todo",
      assigneeAgentId: null,
      updatedAt: ago(20),
      createdAt: ago(20),
    });
    const blockedBySurfacedId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-6`,
      title: "Blocked by surfaced",
      status: "blocked",
      assigneeAgentId: workerId,
      updatedAt: ago(20),
      createdAt: ago(20),
    });
    await db.insert(inboxDismissals).values({
      companyId,
      userId: "board-user",
      itemKey: `attention:blocker:${surfacedTerminalId}`,
      kind: "dismiss",
      dismissedAt: new Date(),
    });

    await db.insert(issueRelations).values([
      { companyId, issueId: pendingTerminalId, relatedIssueId: blockedByPendingId, type: "blocks" },
      { companyId, issueId: heldTerminalId, relatedIssueId: blockedByHeldId, type: "blocks" },
      { companyId, issueId: surfacedTerminalId, relatedIssueId: blockedBySurfacedId, type: "blocks" },
    ]);

    const [feed, projection, onlySurfaced, byTerminal, byBlocked] = await Promise.all([
      attentionService(db).list(companyId, { userId: "board-user", includeDismissed: true, actor: boardActor }),
      attentionService(db).blockerProjection(companyId, { actor: boardActor }),
      attentionService(db).blockerProjection(companyId, { actor: boardActor, includeSuppressed: false }),
      attentionService(db).blockerProjection(companyId, { actor: boardActor, terminalIssueId: heldTerminalId }),
      attentionService(db).blockerProjection(companyId, { actor: boardActor, blockedIssueId: blockedByPendingId }),
    ]);

    const feedTerminalBlockerCards = feed.items.filter(
      (item) => item.sourceKind === "blocker_attention" && item.dedupKey.startsWith("blocker:"),
    );
    expect(projection.counts.surfacedTerminalBlockerCount).toBe(feedTerminalBlockerCards.length);
    expect(projection.counts).toMatchObject({
      surfacedTerminalBlockerCount: 1,
      surfacedIdleAgentNonExhaustedCount: 0,
      suppressedByAutoWakeCount: 1,
      suppressedByProviderLimitCount: 1,
      exhaustedCount: 0,
      humanNeededCount: 1,
    });
    expect(projection.items).toHaveLength(3);

    // Filters narrow `items` while keeping `counts` across all readable company blockers.
    expect(onlySurfaced.counts).toEqual(projection.counts);
    expect(onlySurfaced.items.map((item) => item.terminalIssue.id)).toEqual([surfacedTerminalId]);

    expect(byTerminal.counts).toEqual(projection.counts);
    expect(byTerminal.items).toHaveLength(1);
    expect(byTerminal.items[0]).toMatchObject({
      terminalIssue: { id: heldTerminalId },
      surfaced: false,
      suppressed: true,
      suppressionReason: "provider_limit_hold",
      whyNow: null,
    });

    expect(byBlocked.counts).toEqual(projection.counts);
    expect(byBlocked.items.map((item) => item.terminalIssue.id)).toEqual([pendingTerminalId]);
  });

  it("enforces company authz, denies task bridge keys, hides unreadable private issues, and keeps /attention* board-only", async () => {
    const db = h.db;
    const { companyId, workerId, reviewerId, prefix } = await h.seedCompany("ABA");
    const { companyId: otherCompanyId, workerId: otherAgentId } = await h.seedCompany("ABO");

    // Readable terminal blocker blocking 1 readable + 1 private issue
    const publicTerminalId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-1`,
      title: "Public blocker",
      status: "todo",
      assigneeAgentId: null,
      updatedAt: ago(10),
      createdAt: ago(10),
    });
    const publicBlockedId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-2`,
      title: "Public blocked",
      status: "blocked",
      assigneeAgentId: workerId,
      updatedAt: ago(10),
      createdAt: ago(10),
    });
    const privateBlockedId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-3`,
      title: "Secret blocked issue",
      status: "blocked",
      visibility: "private",
      assigneeAgentId: reviewerId,
      updatedAt: ago(10),
      createdAt: ago(10),
    });

    // Private unassigned terminal blocker blocking a public issue (surfaced for
    // board, but completely hidden from workerId in both items and counts)
    const privateTerminalId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-4`,
      title: "Secret terminal blocker",
      status: "todo",
      visibility: "private",
      assigneeAgentId: null,
      updatedAt: ago(10),
      createdAt: ago(10),
    });
    const blockedByPrivateId = await h.insertIssue({
      companyId,
      identifier: `${prefix}-5`,
      title: "Blocked by private terminal",
      status: "blocked",
      assigneeAgentId: workerId,
      updatedAt: ago(10),
      createdAt: ago(10),
    });

    await db.insert(issueRelations).values([
      { companyId, issueId: publicTerminalId, relatedIssueId: publicBlockedId, type: "blocks" },
      { companyId, issueId: publicTerminalId, relatedIssueId: privateBlockedId, type: "blocks" },
      { companyId, issueId: privateTerminalId, relatedIssueId: blockedByPrivateId, type: "blocks" },
    ]);

    const sameCompanyAgentApp = createApp(db, {
      type: "agent",
      agentId: workerId,
      companyId,
      source: "agent_key",
      keyId: randomUUID(),
      runId: randomUUID(),
    });
    const foreignAgentApp = createApp(db, {
      type: "agent",
      agentId: otherAgentId,
      companyId: otherCompanyId,
      source: "agent_key",
      keyId: randomUUID(),
      runId: randomUUID(),
    });
    const taskBridgeAgentApp = createApp(db, {
      type: "agent",
      agentId: workerId,
      companyId,
      source: "agent_key",
      keyId: randomUUID(),
      keyScope: { kind: "task_bridge", parentIssueId: publicBlockedId },
      runId: randomUUID(),
    });
    const unauthApp = createApp(db, { type: "none" });
    const boardApp = createApp(db, {
      type: "board",
      userId: "board-user",
      companyIds: [companyId],
      source: "session",
      isInstanceAdmin: true,
    });

    // Same-company agent sees only readable terminal blockers and readable blockedTaskCount.
    const agentRes = await request(sameCompanyAgentApp)
      .get(`/api/companies/${companyId}/attention/blocker-projection`)
      .expect(200);
    expect(agentRes.body.scope).toBe("canonical_without_personal_dismissals");
    expect(agentRes.body.counts.surfacedTerminalBlockerCount).toBe(1);
    expect(agentRes.body.items).toHaveLength(1);
    expect(agentRes.body.items[0]).toMatchObject({
      terminalIssue: { id: publicTerminalId, identifier: `${prefix}-1` },
      blockedTaskCount: 1,
      surfaced: true,
    });
    expect(JSON.stringify(agentRes.body)).not.toContain(privateTerminalId);
    expect(JSON.stringify(agentRes.body)).not.toContain(`${prefix}-4`);

    // Filtering by an unreadable blockedIssueId returns empty items without leaking it.
    const privateFilterRes = await request(sameCompanyAgentApp)
      .get(`/api/companies/${companyId}/attention/blocker-projection?blockedIssueId=${privateBlockedId}`)
      .expect(200);
    expect(privateFilterRes.body.items).toEqual([]);
    expect(privateFilterRes.body.counts.surfacedTerminalBlockerCount).toBe(1);

    // Board user sees both public and private terminal blockers (and blockedTaskCount=2 on publicTerminalId).
    const boardRes = await request(boardApp)
      .get(`/api/companies/${companyId}/attention/blocker-projection`)
      .expect(200);
    expect(boardRes.body.counts.surfacedTerminalBlockerCount).toBe(2);
    expect(boardRes.body.items.find((item: { terminalIssue: { id: string } }) => item.terminalIssue.id === publicTerminalId)?.blockedTaskCount).toBe(2);

    // Foreign-company agent denied (403).
    await request(foreignAgentApp)
      .get(`/api/companies/${companyId}/attention/blocker-projection`)
      .expect(403);

    // Task bridge key denied (403).
    await request(taskBridgeAgentApp)
      .get(`/api/companies/${companyId}/attention/blocker-projection`)
      .expect(403);

    // Unauthenticated denied (401).
    await request(unauthApp)
      .get(`/api/companies/${companyId}/attention/blocker-projection`)
      .expect(401);

    // Invalid query params denied (400).
    await request(sameCompanyAgentApp)
      .get(`/api/companies/${companyId}/attention/blocker-projection?terminalIssueId=not-a-uuid`)
      .expect(400);
    await request(sameCompanyAgentApp)
      .get(`/api/companies/${companyId}/attention/blocker-projection?includeSuppressed=maybe`)
      .expect(400);
    await request(sameCompanyAgentApp)
      .get(`/api/companies/${companyId}/attention/blocker-projection?unknownParam=1`)
      .expect(400);

    // Existing board-only /attention* routes remain 403 for agents.
    for (const path of [
      `/api/companies/${companyId}/attention`,
      `/api/companies/${companyId}/attention/summary`,
      `/api/companies/${companyId}/attention/tasks`,
      `/api/companies/${companyId}/attention/history`,
      `/api/companies/${companyId}/attention/run-history`,
    ]) {
      await request(sameCompanyAgentApp).get(path).expect(403);
    }
    await request(sameCompanyAgentApp)
      .post(`/api/companies/${companyId}/attention/blocker_attention/${publicTerminalId}/claim`)
      .expect(403);
    await request(sameCompanyAgentApp)
      .post(`/api/companies/${companyId}/attention/blocker_attention/${publicTerminalId}/close`)
      .send({ mode: "archive" })
      .expect(403);
    await request(sameCompanyAgentApp)
      .post(`/api/companies/${companyId}/attention/blocker_attention/${publicTerminalId}/transfer`)
      .send({ userId: "board-user" })
      .expect(403);
  });
});
