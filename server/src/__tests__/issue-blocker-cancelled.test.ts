import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, authUsers, companies, createDb, issueComments, issueRelations, issues, type Db,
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
    const cards = feed.items.filter(item => item.dedupKey.startsWith("blocker-cancelled:"));
    expect(cards.map(card => card.subject.id).sort()).toEqual([userOwned.id, unassigned.id].sort());
    expect(cards[0]).toMatchObject({ sourceKind: "blocker_attention", severity: "high",
      detail: { kind: "blocker", blockingIssue: { id: blocker.id, identifier: blocker.identifier } } });
    expect(cards[0]!.whyNow).toContain(`Blocked by cancelled ${blocker.identifier}`);
    // Another user sees only the unassigned one.
    const otherFeed = await attentionService(db).list(f.companyId, { userId: "someone-else" });
    expect(otherFeed.items.filter(item => item.dedupKey.startsWith("blocker-cancelled:")).map(card => card.subject.id))
      .toEqual([unassigned.id]);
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
});
