import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, authUsers, companies, createDb, issueAccessGrants, issueComments, issueRelations,
  issues, projects, type Db,
} from "@paperclipai/db";
import { ISSUE_BLOCKER_CANCELLED_WAKE_REASON } from "@paperclipai/shared";
import { attentionService } from "../services/attention.js";
import {
  ISSUE_BLOCKER_CANCELLED_NOTICE_ACTION,
  ISSUE_BLOCKER_REPLACED_ACTION,
  issueBlockerCancelledWakeKey,
  verifyBlockerCancelledWake,
} from "../services/issue-blocker-cancelled.js";
import { issueService } from "../services/issues.js";
import { notifyDependentsOfCancelledBlockers } from "../services/recovery/blocker-cancelled-wakeups.js";
import { verifyDependencyBlockedExceptionWake } from "../services/recovery/blocker-stall-wakeups.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

// APP-1133: on 2026-11-30 ten blocked issues waited on cancelled blockers and
// nobody noticed until the weekly review. A cancelled blocker still never
// resolves its dependents, but their owners now hear about it.
(support.supported ? describe : describe.skip)("cancelled blockers (issue_blocker_cancelled)", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("blocker-cancelled-");
    db = createDb(external ?? temporary!.connectionString);
    db.$client.options.onnotice = () => {};
  }, 30_000);
  afterEach(async () => { vi.restoreAllMocks(); await db.execute(sql`truncate companies cascade`); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  /** Records each wake the way the queue does (one row per key), so later sweeps see it. */
  function wakeRecorder(companyId: string) {
    const calls: Array<{ agentId: string; input: Record<string, any> }> = [];
    const enqueueWakeup = vi.fn(async (agentId: string, input: Record<string, any>) => {
      calls.push({ agentId, input });
      const [row] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source: input.source,
        triggerDetail: input.triggerDetail, reason: input.reason, payload: input.payload,
        idempotencyKey: input.idempotencyKey, requestedByActorType: input.requestedByActorType,
        requestedByActorId: input.requestedByActorId, status: "queued" }).returning();
      return { id: row.id };
    });
    return { calls, enqueueWakeup };
  }

  async function fixture() {
    const companyId = randomUUID(), owner = randomUUID(), other = randomUUID();
    const prefix = `C${companyId.slice(0, 5).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Cancelled blockers", issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values([
      { id: owner, companyId, name: "Dependent owner", role: "engineer", status: "idle", adapterType: "codex_local",
        adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      { id: other, companyId, name: "Blocker owner", role: "engineer", status: "idle", adapterType: "codex_local",
        adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    ]);
    let n = 0;
    const issue = async (values: Partial<typeof issues.$inferInsert> = {}) => {
      n += 1;
      const [row] = await db.insert(issues).values({ companyId, identifier: `${prefix}-${n}`, title: `Issue ${n}`,
        status: "todo", ...values }).returning();
      return row!;
    };
    const blocks = (blocker: { id: string }, dependent: { id: string }) =>
      db.insert(issueRelations).values({ companyId, issueId: blocker.id, relatedIssueId: dependent.id, type: "blocks" });
    return { companyId, prefix, owner, other, issue, blocks };
  }

  const svc = () => issueService(db);
  const cancel = (id: string, extra: Record<string, unknown> = {}) => svc().update(id, { status: "cancelled", ...extra } as never);
  const comments = (issueId: string) => db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
  const blockerIdsOf = async (issueId: string) => (await db.select({ id: issueRelations.issueId }).from(issueRelations)
    .where(and(eq(issueRelations.relatedIssueId, issueId), eq(issueRelations.type, "blocks")))).map(row => row.id).sort();

  it("wakes the agent owner of each open dependent exactly once, with one comment, and skips closed dependents", async () => {
    const f = await fixture();
    const blocker = await f.issue({ assigneeAgentId: f.other, status: "in_progress" });
    const second = await f.issue({ assigneeAgentId: f.other, status: "todo" });
    const dependent = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
    const done = await f.issue({ assigneeAgentId: f.owner, status: "done" });
    const cancelled = await f.issue({ assigneeAgentId: f.owner, status: "cancelled" });
    await f.blocks(blocker, dependent); await f.blocks(second, dependent);
    await f.blocks(blocker, done); await f.blocks(blocker, cancelled);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);

    // Not cancelled yet: nothing to say.
    expect(await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId }))
      .toMatchObject({ notices: 0, woken: 0 });

    const cancelledBlocker = await cancel(blocker.id);
    expect(cancelledBlocker?.status).toBe("cancelled");
    const first = await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(first).toMatchObject({ notices: 1, woken: 1, failed: 0 });
    // A repeated sweep, and a retried cancel (same status version), wake no one again.
    await cancel(blocker.id);
    await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(1);
    const key = issueBlockerCancelledWakeKey({ dependentIssueId: dependent.id, cancelledBlockerIssueId: blocker.id,
      cancelledBlockerStatusVersion: cancelledBlocker!.statusVersion });
    expect(calls[0]).toMatchObject({ agentId: f.owner, input: {
      reason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
      idempotencyKey: key,
      requestedByActorType: "system",
      payload: { issueId: dependent.id, cancelledBlockerIssueId: blocker.id, blockerIssueIds: [blocker.id, second.id].sort() },
      contextSnapshot: { issueId: dependent.id, wakeReason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
        blockerCancelled: { cancelledBlockerIssueId: blocker.id, cancelledBlockerIssueIdentifier: blocker.identifier,
          cancelledBlockerStatusVersion: cancelledBlocker!.statusVersion } },
      issueStateGuard: { assigneeAgentId: f.owner, oncePerIdempotencyKey: true },
    } });

    const dependentComments = await comments(dependent.id);
    expect(dependentComments).toHaveLength(1);
    expect(dependentComments[0]!.body).toContain(`Blocker [${blocker.identifier}](/${f.prefix}/issues/${blocker.identifier}) was cancelled`);
    expect(dependentComments[0]!.body).toMatch(/Re-point/);
    expect(dependentComments[0]!.body).toMatch(/Close/);
    expect(await comments(done.id)).toHaveLength(0);
    expect(await comments(cancelled.id)).toHaveLength(0);
    const notices = await db.select().from(activityLog).where(eq(activityLog.action, ISSUE_BLOCKER_CANCELLED_NOTICE_ACTION));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ entityId: dependent.id, actorType: "system", details: { key, wakeAgentId: f.owner } });

    // Cancelled is still not done: the dependent is not dependency-ready.
    const readiness = await svc().getDependencyReadiness(dependent.id);
    expect(readiness.isDependencyReady).toBe(false);
    expect(readiness.cancelledBlockerIssueIds).toEqual([blocker.id]);
    expect(calls.some(call => call.input.reason === "issue_blockers_resolved")).toBe(false);
  });

  it("wakes again after cancel → restore → cancel", async () => {
    const f = await fixture();
    const blocker = await f.issue({ status: "todo" });
    const dependent = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
    await f.blocks(blocker, dependent);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    await cancel(blocker.id);
    await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId });
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, blocker.id));
    await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(1);
    await cancel(blocker.id);
    await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.input.idempotencyKey).not.toBe(calls[1]!.input.idempotencyKey);
    expect(await comments(dependent.id)).toHaveLength(2);
  });

  it("gives a user-owned or unassigned dependent a comment and an Inbox card, and no wake", async () => {
    const f = await fixture();
    const userId = `user-${randomUUID()}`;
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@paperclip.test`,
      createdAt: new Date(), updatedAt: new Date() });
    const blocker = await f.issue({ status: "todo" });
    const userOwned = await f.issue({ assigneeUserId: userId, status: "blocked" });
    const unassigned = await f.issue({ status: "todo" });
    const agentOwned = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
    for (const dependent of [userOwned, unassigned, agentOwned]) await f.blocks(blocker, dependent);
    await cancel(blocker.id);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    const result = await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId });
    expect(result).toMatchObject({ notices: 3, woken: 1 });
    expect(calls.map(call => call.input.payload.issueId)).toEqual([agentOwned.id]);
    expect(await comments(userOwned.id)).toHaveLength(1);
    expect(await comments(unassigned.id)).toHaveLength(1);

    const feed = await attentionService(db).list(f.companyId, { userId });
    const cards = feed.items.filter(item => item.sourceKind === "blocker_attention");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      dedupKey: `cancelled-blocker:${blocker.id}`,
      sourceKind: "blocker_attention",
      severity: "high",
      subject: { id: blocker.id },
      detail: { kind: "blocker", blockingIssue: { id: blocker.id, identifier: blocker.identifier }, blockedTaskCount: 3 },
    });
    expect(cards[0]!.whyNow).toContain("Blocks 3 tasks");
    expect(cards[0]!.whyNow).toContain(`cancelled ${blocker.identifier}`);
    // Another user still sees the collapsed card while an unassigned dependent remains,
    // and sees nothing once only another user's dependent remains.
    const otherFeed = await attentionService(db).list(f.companyId, { userId: "someone-else" });
    expect(otherFeed.items.filter(item => item.dedupKey === `cancelled-blocker:${blocker.id}`)).toHaveLength(1);
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, unassigned.id));
    const otherAfterClose = await attentionService(db).list(f.companyId, { userId: "someone-else" });
    expect(otherAfterClose.items.filter(item => item.dedupKey === `cancelled-blocker:${blocker.id}`)).toEqual([]);
  });

  // APP-6399: on 2026-12-13 six blockers were cancelled while every agent was
  // paused; the notices recorded no agent to wake, the retry only looked an
  // hour back, and no dependent was woken after the agents resumed 9.5h later.
  it("wakes an agent owner paused at notice time exactly once after it resumes, hours later", async () => {
    const f = await fixture();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.owner));
    const blocker = await f.issue({ status: "todo" });
    const dependent = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
    await f.blocks(blocker, dependent);
    const cancelledBlocker = await cancel(blocker.id);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);

    // Paused: one notice, no wake, and the notice says why.
    expect(await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId }))
      .toMatchObject({ notices: 1, woken: 0, deferred: 0, failed: 0, more: false, retryAt: null });
    expect(await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId }))
      .toMatchObject({ notices: 0, woken: 0 });
    expect(calls).toHaveLength(0);
    const key = issueBlockerCancelledWakeKey({ dependentIssueId: dependent.id, cancelledBlockerIssueId: blocker.id,
      cancelledBlockerStatusVersion: cancelledBlocker!.statusVersion });
    const [notice] = await db.select().from(activityLog).where(eq(activityLog.action, ISSUE_BLOCKER_CANCELLED_NOTICE_ACTION));
    expect(notice).toMatchObject({ entityId: dependent.id, details: { key, wakeAgentId: null,
      wakeDeferredReason: "agent_not_invokable" } });

    // Ten hours later the agent is resumed.
    await db.update(activityLog).set({ createdAt: new Date(Date.now() - 10 * 60 * 60_000) })
      .where(eq(activityLog.id, notice!.id));
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.owner));
    expect(await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId }))
      .toMatchObject({ notices: 0, woken: 1, deferred: 0, failed: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ agentId: f.owner, input: { idempotencyKey: key,
      payload: { issueId: dependent.id, cancelledBlockerIssueId: blocker.id } } });

    // Once the wake row exists, a repeated sweep is a no-op.
    expect(await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId }))
      .toMatchObject({ notices: 0, woken: 0, deferred: 0 });
    expect(calls).toHaveLength(1);
    expect(await comments(dependent.id)).toHaveLength(1);
    expect(await db.select().from(activityLog).where(eq(activityLog.action, ISSUE_BLOCKER_CANCELLED_NOTICE_ACTION)))
      .toHaveLength(1);
  });

  it("never wakes or loops on a backlog, user-owned, unassigned or terminated-agent dependent", async () => {
    const f = await fixture();
    const userId = `user-${randomUUID()}`;
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@paperclip.test`,
      createdAt: new Date(), updatedAt: new Date() });
    const terminated = randomUUID();
    await db.insert(agents).values({ id: terminated, companyId: f.companyId, name: "Gone", role: "engineer",
      status: "terminated", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    const blocker = await f.issue({ status: "todo" });
    const dependents = [
      await f.issue({ assigneeAgentId: f.owner, status: "backlog" }),
      await f.issue({ assigneeUserId: userId, status: "blocked" }),
      await f.issue({ status: "todo" }),
      await f.issue({ assigneeAgentId: terminated, status: "blocked" }),
    ];
    for (const dependent of dependents) await f.blocks(blocker, dependent);
    await cancel(blocker.id);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    expect(await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId }))
      .toMatchObject({ notices: 4, woken: 0, deferred: 0, more: false, retryAt: null });
    await db.update(activityLog).set({ createdAt: new Date(Date.now() - 10 * 60 * 60_000) })
      .where(eq(activityLog.action, ISSUE_BLOCKER_CANCELLED_NOTICE_ACTION));
    expect(await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId, maxNotices: 1 }))
      .toMatchObject({ notices: 0, woken: 0, deferred: 0, more: false, retryAt: null });
    expect(calls).toHaveLength(0);
  });

  it("retries a wake the queue deferred, and asks to be checked again", async () => {
    const f = await fixture();
    const blocker = await f.issue({ status: "todo" });
    const dependent = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
    await f.blocks(blocker, dependent);
    await cancel(blocker.id);
    const deferring = vi.fn(async () => null);
    const before = Date.now();
    const first = await notifyDependentsOfCancelledBlockers(db, deferring as never, { companyId: f.companyId });
    expect(first).toMatchObject({ notices: 1, woken: 0, deferred: 1, failed: 0 });
    expect(first.retryAt).toBeGreaterThan(before);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    expect(await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId }))
      .toMatchObject({ notices: 0, woken: 1, deferred: 0, retryAt: null });
    expect(calls).toHaveLength(1);
    expect(await comments(dependent.id)).toHaveLength(1);
  });

  it("re-points every open dependent to replacementIssueId in the cancel's transaction", async () => {
    const f = await fixture();
    const blocker = await f.issue({ status: "todo" });
    const replacement = await f.issue({ status: "todo" });
    const keep = await f.issue({ status: "todo" });
    const a = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
    const b = await f.issue({ status: "blocked" });
    const closed = await f.issue({ status: "done" });
    await f.blocks(blocker, a); await f.blocks(keep, a); await f.blocks(blocker, b); await f.blocks(blocker, closed);
    const updated = await cancel(blocker.id, { replacementIssueId: replacement.id });
    expect(updated?.status).toBe("cancelled");
    expect(await blockerIdsOf(a.id)).toEqual([keep.id, replacement.id].sort());
    expect(await blockerIdsOf(b.id)).toEqual([replacement.id]);
    // A closed dependent keeps its history.
    expect(await blockerIdsOf(closed.id)).toEqual([blocker.id]);
    const [comment] = await comments(a.id);
    expect(comment!.body).toContain(`Blocker [${blocker.identifier}]`);
    expect(comment!.body).toContain(`replaced by [${replacement.identifier}]`);
    const replacedActivity = await db.select().from(activityLog).where(eq(activityLog.action, ISSUE_BLOCKER_REPLACED_ACTION));
    expect(replacedActivity.map(row => row.entityId).sort()).toEqual([a.id, b.id].sort());
    // Nothing is left pointing at the cancelled blocker, so the sweep has nothing to do.
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    expect(await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId }))
      .toMatchObject({ notices: 0 });
    expect(calls).toHaveLength(0);
  });

  it("a done replacement leaves the dependent dependency-ready", async () => {
    const f = await fixture();
    const blocker = await f.issue({ status: "todo" });
    const replacement = await f.issue({ status: "done" });
    const dependent = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
    await f.blocks(blocker, dependent);
    await cancel(blocker.id, { replacementIssueId: replacement.id });
    expect((await svc().getDependencyReadiness(dependent.id)).isDependencyReady).toBe(true);
    const [comment] = await comments(dependent.id);
    expect(comment!.body).toContain("No open blockers remain");
  });

  it("rejects a cycle, a self-block or a cross-company replacement and leaves the cancel undone", async () => {
    const f = await fixture();
    const g = await fixture();
    const blocker = await f.issue({ status: "todo" });
    const dependent = await f.issue({ status: "blocked" });
    const downstream = await f.issue({ status: "blocked" });
    const foreign = await g.issue({ status: "todo" });
    await f.blocks(blocker, dependent); await f.blocks(dependent, downstream);
    for (const replacementIssueId of [downstream.id, dependent.id, foreign.id, blocker.id]) {
      await expect(cancel(blocker.id, { replacementIssueId })).rejects.toMatchObject({ status: 422 });
      const [row] = await db.select().from(issues).where(eq(issues.id, blocker.id));
      expect(row!.status).toBe("todo");
      expect(await blockerIdsOf(dependent.id)).toEqual([blocker.id]);
    }
    expect(await comments(dependent.id)).toHaveLength(0);
    // Only with a move to cancelled.
    await expect(svc().update(blocker.id, { status: "done", replacementIssueId: downstream.id } as never))
      .rejects.toMatchObject({ status: 422 });
  });

  it("lets only a verified system wake for the current cancel past the dependency gate", async () => {
    const f = await fixture();
    const blocker = await f.issue({ status: "todo" });
    const dependent = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
    await f.blocks(blocker, dependent);
    const cancelledBlocker = await cancel(blocker.id);
    const context = (version: number, blockerId = blocker.id) => ({ issueId: dependent.id,
      wakeReason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
      blockerCancelled: { cancelledBlockerIssueId: blockerId, cancelledBlockerStatusVersion: version } });
    const verify = (contextSnapshot: Record<string, unknown>, requestedByActorType = "system") =>
      verifyDependencyBlockedExceptionWake(db, { companyId: f.companyId, issueId: dependent.id, contextSnapshot,
        requestedByActorType });
    expect(await verify(context(cancelledBlocker!.statusVersion))).toBe(true);
    expect(await verify(context(cancelledBlocker!.statusVersion), "agent")).toBe(false);
    expect(await verify(context(cancelledBlocker!.statusVersion - 1))).toBe(false);
    expect(await verify(context(cancelledBlocker!.statusVersion, dependent.id))).toBe(false);
    // Once the owner clears the blocker, the wake no longer excuses anything.
    await db.delete(issueRelations).where(eq(issueRelations.relatedIssueId, dependent.id));
    expect(await verifyBlockerCancelledWake(db, { companyId: f.companyId, issueId: dependent.id,
      contextSnapshot: context(cancelledBlocker!.statusVersion), requestedByActorType: "system" })).toBe(false);
  });
  /**
   * A private tree R with siblings that share its root. A grant or assignment
   * on one sibling does not open another, so a persistent comment on a
   * sibling dependent never names a private blocker or replacement.
   */
  async function privateTree(f: Awaited<ReturnType<typeof fixture>>) {
    const rootId = randomUUID();
    const root = await f.issue({ id: rootId, visibility: "private", privacyRootIssueId: rootId,
      createdByUserId: "someone-else", status: "todo" });
    const sibling = (values: Partial<typeof issues.$inferInsert> = {}) => f.issue({ visibility: "private",
      privacyParentIssueId: root.id, privacyRootIssueId: root.id, createdByUserId: "someone-else", ...values });
    return { root, sibling };
  }
  const user = async () => {
    const id = `user-${randomUUID()}`;
    await db.insert(authUsers).values({ id, name: id, email: `${id}@paperclip.test`, createdAt: new Date(), updatedAt: new Date() });
    return id;
  };
  const noticesFor = (issueId: string) => db.select().from(activityLog).where(and(
    eq(activityLog.entityId, issueId), eq(activityLog.action, ISSUE_BLOCKER_CANCELLED_NOTICE_ACTION)));

  it("does not name a private sibling blocker to a dependent's readers, and names it to a reader of the blocker", async () => {
    const f = await fixture();
    const { sibling } = await privateTree(f);
    const granted = await user();
    const assignedUser = await user();
    const blocker = await sibling({ assigneeAgentId: f.other, status: "in_progress", title: "Secret blocker title" });
    // The owner agent is assigned only the dependent; `granted` holds a grant on it only.
    const dependent = await sibling({ assigneeAgentId: f.owner, status: "blocked" });
    // The blocker's own assignee reads it, so its wake may name it.
    const readerDependent = await sibling({ assigneeAgentId: f.other, status: "blocked" });
    // A user-owned sibling dependent gets an Inbox card instead.
    const userDependent = await sibling({ assigneeUserId: assignedUser, status: "blocked" });
    await db.insert(issueAccessGrants).values({ issueId: dependent.id, subjectType: "user", subjectId: granted,
      source: "explicit" });
    for (const d of [dependent, readerDependent, userDependent]) await f.blocks(blocker, d);
    await cancel(blocker.id);
    const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
    expect(await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId }))
      .toMatchObject({ notices: 3, woken: 2, failed: 0 });

    // Persistent comments and activity rows: no identifier, link or title, whoever owns the dependent.
    for (const d of [dependent, readerDependent, userDependent]) {
      const [comment, ...more] = await comments(d.id);
      expect(more).toHaveLength(0);
      expect(comment!.body).toContain("Blocker a private issue was cancelled");
      expect(comment!.body).not.toContain(blocker.identifier!);
      expect(comment!.body).not.toContain("Secret blocker title");
      const [notice] = await noticesFor(d.id);
      expect(notice!.details).toMatchObject({ cancelledBlockerIssueId: blocker.id, cancelledBlockerIdentifier: null });
      expect(JSON.stringify(notice!.details)).not.toContain(blocker.identifier!);
    }

    // The wake for the agent that cannot read the blocker is redacted…
    const unauthorized = calls.find(call => call.agentId === f.owner)!;
    expect(unauthorized.input.contextSnapshot.blockerCancelled).toMatchObject({ cancelledBlockerIssueId: blocker.id,
      cancelledBlockerIssueIdentifier: null, cancelledBlockerIssueTitle: "A task you cannot read" });
    expect(JSON.stringify(unauthorized.input)).not.toContain(blocker.identifier!);
    expect(JSON.stringify(unauthorized.input)).not.toContain("Secret blocker title");
    // …and the wake for one that can read it still names it.
    const authorized = calls.find(call => call.agentId === f.other)!;
    expect(authorized.input.payload.issueId).toBe(readerDependent.id);
    expect(authorized.input.contextSnapshot.blockerCancelled).toMatchObject({
      cancelledBlockerIssueIdentifier: blocker.identifier, cancelledBlockerIssueTitle: "Secret blocker title" });

    // The Inbox card is built per reader: unnamed until the user may read the blocker.
    const cardFor = async (userId: string) => (await attentionService(db).list(f.companyId, { userId,
      actor: { type: "board", source: "session", userId, companyIds: [f.companyId], ignoreInstanceAdmin: true } })).items
      .find(item => item.dedupKey === `cancelled-blocker:${blocker.id}`);
    const hidden = await cardFor(assignedUser);
    expect(hidden!.whyNow).toContain("Blocks 1 task");
    expect(hidden!.whyNow).toContain("cancelled 1 private task");
    expect(hidden!.detail).toMatchObject({ blockingIssue: null, blockedTaskCount: 1 });
    expect(JSON.stringify(hidden)).not.toContain(blocker.identifier!);
    expect(JSON.stringify(hidden)).not.toContain("Secret blocker title");
    await db.insert(issueAccessGrants).values({ issueId: blocker.id, subjectType: "user", subjectId: assignedUser,
      source: "explicit" });
    const named = await cardFor(assignedUser);
    expect(named!.whyNow).toContain("Blocks 1 task");
    expect(named!.whyNow).toContain(`cancelled ${blocker.identifier}`);
    expect(named!.detail).toMatchObject({ blockingIssue: { id: blocker.id, identifier: blocker.identifier }, blockedTaskCount: 1 });
  });

  it("does not name an open-visibility blocker in a private project", async () => {
    const f = await fixture();
    const [project] = await db.insert(projects).values({ companyId: f.companyId, name: "Private project",
      visibility: "private" }).returning();
    const blocker = await f.issue({ projectId: project!.id, status: "todo" });
    const dependent = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
    await f.blocks(blocker, dependent);
    await cancel(blocker.id);
    const { enqueueWakeup } = wakeRecorder(f.companyId);
    await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId });
    const [comment] = await comments(dependent.id);
    expect(comment!.body).toContain("Blocker a private issue was cancelled");
    expect(comment!.body).not.toContain(blocker.identifier!);
  });

  it("does not name a private cancelled blocker or private replacement in re-point comments", async () => {
    const f = await fixture();
    const { sibling } = await privateTree(f);
    const blocker = await sibling({ status: "todo" });
    const replacement = await sibling({ status: "todo" });
    const dependent = await sibling({ assigneeAgentId: f.owner, status: "blocked" });
    const openDependent = await f.issue({ status: "blocked" });
    await f.blocks(blocker, dependent); await f.blocks(blocker, openDependent);
    await cancel(blocker.id, { replacementIssueId: replacement.id });
    expect(await blockerIdsOf(dependent.id)).toEqual([replacement.id]);
    expect(await blockerIdsOf(openDependent.id)).toEqual([replacement.id]);
    for (const d of [dependent, openDependent]) {
      const [comment] = await comments(d.id);
      expect(comment!.body).toContain("Blocker a private issue was cancelled and replaced by a private issue");
      expect(comment!.body).not.toContain(blocker.identifier!);
      expect(comment!.body).not.toContain(replacement.identifier!);
      const [activity] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, d.id),
        eq(activityLog.action, ISSUE_BLOCKER_REPLACED_ACTION)));
      expect(activity!.details).toMatchObject({ cancelledBlockerIdentifier: null, replacementIdentifier: null });
    }
  });

  it("names an open replacement while hiding a private cancelled blocker", async () => {
    const f = await fixture();
    const { sibling } = await privateTree(f);
    const blocker = await sibling({ status: "todo" });
    const replacement = await f.issue({ status: "todo" });
    const dependent = await sibling({ assigneeAgentId: f.owner, status: "blocked" });
    await f.blocks(blocker, dependent);
    await cancel(blocker.id, { replacementIssueId: replacement.id });
    const [comment] = await comments(dependent.id);
    expect(comment!.body).toContain(
      `Blocker a private issue was cancelled and replaced by [${replacement.identifier}](/${f.prefix}/issues/${replacement.identifier})`);
    expect(comment!.body).not.toContain(blocker.identifier!);
  });
});
