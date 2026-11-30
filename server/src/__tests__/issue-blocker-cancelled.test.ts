import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, agentWakeupRequests, companies, createDb, issueComments, issueRelations, issues, type Db,
} from "@paperclipai/db";
import { ISSUE_BLOCKER_CANCELLED_WAKE_REASON } from "@paperclipai/shared";
import {
  issueBlockerCancelledRecoveryWakeKey,
  issueBlockerCancelledWakeKey,
  notifyDependentsOfCancelledBlocker,
} from "../services/issue-blocker-cancelled.js";
import { findCancelledBlockerEdge, wakeOwnerOfCancelledBlockerChain } from "../services/recovery/cancelled-blocker-auto-wake.js";
import { attentionService } from "../services/attention.js";
import { issueService } from "../services/issues.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const MINUTE = 60_000;
const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE);

// APP-1133: on 2026-11-30 ten issues stayed `blocked` behind cancelled
// blockers with nobody woken. Cancelled blockers never fire
// issue_blockers_resolved, so the cancel and the recovery sweep tell the owner.
(support.supported ? describe : describe.skip)("issue_blocker_cancelled", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("issue-blocker-cancelled-");
    db = createDb(external ?? temporary!.connectionString);
    db.$client.options.onnotice = () => {};
  }, 30_000);
  afterEach(async () => { vi.restoreAllMocks(); await db.execute(sql`truncate companies cascade`); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  /** Records each wake the way the queue does, honouring oncePerIdempotencyKey. */
  function wakeRecorder(companyId: string) {
    const calls: Array<{ agentId: string; input: Record<string, any> }> = [];
    const enqueueWakeup = vi.fn(async (agentId: string, input: Record<string, any>) => {
      if (input.issueStateGuard?.oncePerIdempotencyKey) {
        const [admitted] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.idempotencyKey, input.idempotencyKey),
          sql`${agentWakeupRequests.payload}->>'issueId' = ${input.payload.issueId}`)).limit(1);
        if (admitted) return null;
      }
      calls.push({ agentId, input });
      const [row] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source: input.source,
        triggerDetail: input.triggerDetail, reason: input.reason, payload: input.payload,
        idempotencyKey: input.idempotencyKey, status: "queued" }).returning();
      return { id: row.id };
    });
    return { calls, enqueueWakeup };
  }

  async function company() {
    const companyId = randomUUID();
    const prefix = `C${companyId.slice(0, 5).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Cancelled blockers", issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false });
    let next = 1;
    const agent = async (name: string) => {
      const id = randomUUID();
      await db.insert(agents).values({ id, companyId, name, role: "engineer", status: "idle", adapterType: "codex_local",
        adapterConfig: {}, runtimeConfig: {}, permissions: {} });
      return id;
    };
    const issue = async (values: Partial<typeof issues.$inferInsert> & { status: string }) => {
      const [row] = await db.insert(issues).values({ companyId, identifier: `${prefix}-${next}`, title: `Issue ${next++}`,
        createdAt: ago(60), updatedAt: ago(60), ...values } as typeof issues.$inferInsert).returning();
      return row!;
    };
    const blocks = (blockerId: string, dependentId: string) => db.insert(issueRelations).values({
      companyId, issueId: blockerId, relatedIssueId: dependentId, type: "blocks" });
    return { companyId, prefix, agent, issue, blocks };
  }

  const systemComments = (issueId: string) => db.select().from(issueComments)
    .where(and(eq(issueComments.issueId, issueId), eq(issueComments.authorType, "system")));

  it("wakes each direct dependent's agent once, comments on every open dependent, and leaves closed ones alone", async () => {
    const c = await company();
    const [leafOwner, ownerA, ownerB] = [await c.agent("Leaf owner"), await c.agent("Owner A"), await c.agent("Owner B")];
    const blocker = await c.issue({ status: "cancelled", assigneeAgentId: leafOwner, title: "Old approach" });
    const blockedA = await c.issue({ status: "blocked", assigneeAgentId: ownerA });
    const todoB = await c.issue({ status: "todo", assigneeAgentId: ownerB });
    const userOwned = await c.issue({ status: "blocked", assigneeUserId: "user-1" });
    const done = await c.issue({ status: "done", assigneeAgentId: ownerA });
    for (const dependent of [blockedA, todoB, userOwned, done]) await c.blocks(blocker.id, dependent.id);
    const [cancelComment] = await db.insert(issueComments).values({ companyId: c.companyId, issueId: blocker.id,
      authorType: "user", authorUserId: "user-1", body: "Superseded by the new design." }).returning();
    const { calls, enqueueWakeup } = wakeRecorder(c.companyId);

    const notify = () => notifyDependentsOfCancelledBlocker(db, enqueueWakeup as never, {
      companyId: c.companyId, blockerIssueId: blocker.id, cancelCommentId: cancelComment!.id,
      requestedByActorType: "user", requestedByActorId: "user-1" });
    const first = await notify();
    await notify();

    expect(first).toMatchObject({ dependents: 3, noticesPosted: 3, wakesRequested: 2, failed: 0 });
    expect(calls.map(call => [call.agentId, call.input.payload.issueId]).sort()).toEqual(
      [[ownerA, blockedA.id], [ownerB, todoB.id]].sort());
    expect(calls.some(call => call.agentId === leafOwner)).toBe(false);
    const wakeA = calls.find(call => call.agentId === ownerA)!.input;
    expect(wakeA).toMatchObject({
      reason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
      idempotencyKey: issueBlockerCancelledWakeKey(blockedA.id, blocker.id),
      issueStateGuard: { statuses: ["blocked"], assigneeAgentId: ownerA, oncePerIdempotencyKey: true },
      payload: { issueId: blockedA.id, cancelledBlockerIssueId: blocker.id, cancelCommentId: cancelComment!.id },
      contextSnapshot: { issueId: blockedA.id, wakeReason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
        blockerCancelled: { cancelledBlockerIssueId: blocker.id, cancelledBlockerIdentifier: blocker.identifier,
          cancelComment: { id: cancelComment!.id, body: "Superseded by the new design." }, source: "cancel" } },
    });

    for (const dependent of [blockedA, todoB, userOwned]) {
      const comments = await systemComments(dependent.id);
      expect(comments).toHaveLength(1);
      expect(comments[0]!.body).toContain(`Blocker cancelled: [${blocker.identifier}]`);
      expect(comments[0]!.body).toContain("will never resolve");
      expect(comments[0]!.body).toMatch(/Re-point[\s\S]*Remove[\s\S]*Cancel or close/);
    }
    expect(await systemComments(done.id)).toEqual([]);
  });

  it("does nothing for a blocker that is done, and done blockers still resolve readiness", async () => {
    const c = await company();
    const owner = await c.agent("Owner");
    const doneBlocker = await c.issue({ status: "done" });
    const cancelledBlocker = await c.issue({ status: "cancelled" });
    const dependent = await c.issue({ status: "blocked", assigneeAgentId: owner });
    const other = await c.issue({ status: "blocked", assigneeAgentId: owner });
    await c.blocks(doneBlocker.id, dependent.id);
    await c.blocks(doneBlocker.id, other.id);
    await c.blocks(cancelledBlocker.id, other.id);
    const { calls, enqueueWakeup } = wakeRecorder(c.companyId);

    expect(await notifyDependentsOfCancelledBlocker(db, enqueueWakeup as never, {
      companyId: c.companyId, blockerIssueId: doneBlocker.id, requestedByActorType: "system", requestedByActorId: null,
    })).toMatchObject({ dependents: 0, wakesRequested: 0 });
    expect(calls).toEqual([]);
    expect(await systemComments(dependent.id)).toEqual([]);
    expect(await findCancelledBlockerEdge(db, c.companyId, dependent.id)).toBeNull();

    const svc = issueService(db);
    expect(await svc.getDependencyReadiness(dependent.id)).toMatchObject({
      isDependencyReady: true, unresolvedBlockerIssueIds: [], cancelledBlockerIssueIds: [] });
    expect(await svc.getDependencyReadiness(other.id)).toMatchObject({
      isDependencyReady: false, unresolvedBlockerIssueIds: [cancelledBlocker.id], cancelledBlockerIssueIds: [cancelledBlocker.id] });
  });

  it("flags C in a chain A←B←C with A cancelled, and wakes B's owner, not A's, within bounded attempts", async () => {
    const c = await company();
    const [ownerA, ownerB, ownerC] = [await c.agent("A owner"), await c.agent("B owner"), await c.agent("C owner")];
    const a = await c.issue({ status: "cancelled", assigneeAgentId: ownerA });
    const b = await c.issue({ status: "blocked", assigneeAgentId: ownerB });
    const issueC = await c.issue({ status: "blocked", assigneeAgentId: ownerC });
    await c.blocks(a.id, b.id);
    await c.blocks(b.id, issueC.id);
    const { calls, enqueueWakeup } = wakeRecorder(c.companyId);
    const sweep = () => wakeOwnerOfCancelledBlockerChain(db, enqueueWakeup as never,
      { companyId: c.companyId, blockedIssueId: issueC.id });

    // The Inbox names the cancelled leaf as C's terminal blocker, and the
    // board card says the work is blocked by a cancelled issue.
    const attention = (await issueService(db).listBlockerAttention(c.companyId, [issueC])).get(issueC.id);
    expect(attention?.terminalBlockerIssueId).toBe(a.id);
    const cards = (await attentionService(db).list(c.companyId, { userId: "board-user" })).items
      .filter(item => item.sourceKind === "blocker_attention" && item.subject.id === a.id);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.whyNow).toMatch(new RegExp(`^Blocked by cancelled ${a.identifier}: \\d+ tasks? cannot unblock`));

    const first = await sweep();
    expect(first).toMatchObject({ cancelledBlockerIssueId: a.id, dependentIssueId: b.id, noticePosted: true, woken: true });
    expect(calls).toHaveLength(1);
    const fingerprint = `blocked.0.${ownerB}`;
    expect(calls[0]).toMatchObject({ agentId: ownerB, input: {
      reason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
      idempotencyKey: issueBlockerCancelledRecoveryWakeKey(b.id, a.id, fingerprint, 1),
      payload: { issueId: b.id, cancelledBlockerIssueId: a.id, dependentFingerprint: fingerprint },
      contextSnapshot: { blockerCancelled: { source: "recovery", attempt: 1, maxAttempts: 2,
        visitedBlockedIssue: { id: issueC.id, identifier: issueC.identifier } } },
    } });
    expect(await systemComments(b.id)).toHaveLength(1);
    expect(await systemComments(issueC.id)).toEqual([]);

    // The wake is in flight: look again later, no second wake.
    expect((await sweep()).retryAt).not.toBeNull();
    expect(calls).toHaveLength(1);

    // It ended with no progress: attempt 2 after the backoff, then exhausted.
    // Time passes with B unchanged (its notice comment is older than the wake).
    const endWakes = async (minutes: number) => {
      await db.update(agentWakeupRequests)
        .set({ status: "completed", requestedAt: ago(minutes + 1), finishedAt: ago(minutes), updatedAt: ago(minutes) })
        .where(eq(agentWakeupRequests.companyId, c.companyId));
      await db.update(issues).set({ updatedAt: ago(minutes + 1) }).where(eq(issues.id, b.id));
    };
    await endWakes(5);
    expect((await sweep()).woken).toBe(false);
    await endWakes(20);
    expect((await sweep()).woken).toBe(true);
    expect(calls.map(call => call.input.idempotencyKey)).toEqual([
      issueBlockerCancelledRecoveryWakeKey(b.id, a.id, fingerprint, 1),
      issueBlockerCancelledRecoveryWakeKey(b.id, a.id, fingerprint, 2),
    ]);
    await endWakes(20);
    expect(await sweep()).toMatchObject({ woken: false, exhausted: true });
    expect(calls).toHaveLength(2);
    expect(calls.every(call => call.agentId === ownerB)).toBe(true);
    expect(await systemComments(b.id)).toHaveLength(1);
  });

  it("counts the cancel-time wake as the first attempt", async () => {
    const c = await company();
    const owner = await c.agent("Owner");
    const blocker = await c.issue({ status: "cancelled" });
    const dependent = await c.issue({ status: "blocked", assigneeAgentId: owner });
    await c.blocks(blocker.id, dependent.id);
    const { calls, enqueueWakeup } = wakeRecorder(c.companyId);
    await notifyDependentsOfCancelledBlocker(db, enqueueWakeup as never, {
      companyId: c.companyId, blockerIssueId: blocker.id, requestedByActorType: "system", requestedByActorId: null });
    await db.update(agentWakeupRequests).set({ status: "completed", requestedAt: ago(21), finishedAt: ago(20), updatedAt: ago(20) })
      .where(eq(agentWakeupRequests.companyId, c.companyId));
    await db.update(issues).set({ updatedAt: ago(20) }).where(eq(issues.id, dependent.id));

    expect((await wakeOwnerOfCancelledBlockerChain(db, enqueueWakeup as never,
      { companyId: c.companyId, blockedIssueId: dependent.id })).woken).toBe(true);
    const fingerprint = `blocked.0.${owner}`;
    expect(calls.map(call => call.input.idempotencyKey)).toEqual([
      issueBlockerCancelledWakeKey(dependent.id, blocker.id),
      issueBlockerCancelledRecoveryWakeKey(dependent.id, blocker.id, fingerprint, 2),
    ]);
    // One notice for the edge, from the cancel.
    expect(await systemComments(dependent.id)).toHaveLength(1);
  });
});
