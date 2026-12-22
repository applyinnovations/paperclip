import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, authUsers, companies, createDb, heartbeatRuns, issueAccessGrants, issueComments,
  issueRecoveryActions, issueRelations, issues, issueTreeHolds, projects, type Db,
} from "@paperclipai/db";
import { ISSUE_BLOCKER_CANCELLED_WAKE_REASON } from "@paperclipai/shared";
import { attentionService } from "../services/attention.js";
import {
  ISSUE_BLOCKER_CANCELLED_NOTICE_ACTION,
  ISSUE_BLOCKER_REPLACED_ACTION,
  issueBlockerCancelledWakeKey,
  verifyBlockerCancelledWake,
} from "../services/issue-blocker-cancelled.js";
import { lockCompanyBlockingGraphForRepair } from "../services/issue-blocking-cycles.js";
import { issueService } from "../services/issues.js";
import {
  cancelChainDependents,
  ISSUE_BLOCKER_CLEARED_ACTION,
  planCancelDependentDisposition,
  validateCancelDependentDispositionRequest,
} from "../services/issue-cancel-dependent-disposition.js";
import { notifyDependentsOfCancelledBlockers } from "../services/recovery/blocker-cancelled-wakeups.js";
import {
  BLOCKER_CANCELLED_ESCALATION_AFTER_MS,
  blockerCancelledEscalationWakeKey,
  ISSUE_BLOCKER_CANCELLED_ESCALATED_ACTION,
} from "../services/recovery/blocker-cancelled-escalations.js";
import { RESOLVED_DEPENDENCY_AUTO_HEAL_REASON_CODE } from "../services/recovery/resolved-dependency-auto-heal.js";
import { recoveryService } from "../services/recovery/service.js";
import { buildIssueBlockersResolvedWakeStateKey } from "../services/issue-dependency-wakeups.js";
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

  // APP-1402 / APP-5688: the re-point removes and adds `blocks` edges, so it
  // must not interleave with cycle repair, which plans against the locked graph.
  it("re-pointing waits for a running blocking-cycle repair", async () => {
    const f = await fixture();
    const blocker = await f.issue({ status: "todo" });
    const replacement = await f.issue({ status: "todo" });
    const dependent = await f.issue({ status: "blocked" });
    await f.blocks(blocker, dependent);
    const waitingAdvisoryLocks = async () => {
      const rows = await db.execute(sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`);
      return Number((rows as unknown as Array<{ n: number }>)[0]?.n ?? 0);
    };
    let releaseRepair!: () => void;
    let repairLocked!: () => void;
    const repairReleased = new Promise<void>((resolve) => { releaseRepair = resolve; });
    const repairHoldsLock = new Promise<void>((resolve) => { repairLocked = resolve; });
    const repair = db.transaction(async (tx) => {
      await lockCompanyBlockingGraphForRepair(tx, f.companyId);
      repairLocked();
      await repairReleased;
    });
    await repairHoldsLock;
    let cancelSettled = false;
    const cancelled = cancel(blocker.id, { replacementIssueId: replacement.id }).finally(() => { cancelSettled = true; });
    await vi.waitFor(async () => expect(await waitingAdvisoryLocks()).toBe(1));
    expect(cancelSettled).toBe(false);
    expect(await blockerIdsOf(dependent.id)).toEqual([blocker.id]);
    releaseRepair();
    await repair;
    expect((await cancelled)?.status).toBe("cancelled");
    expect(await blockerIdsOf(dependent.id)).toEqual([replacement.id]);
  });

  // APP-1402 / APP-2156 / APP-5688: the re-point must read dependents under
  // the graph lock. A repair that deletes `cancelled blocks dependent` while
  // the cancel waits has unblocked that dependent; the cancel must not block
  // it again.
  it("does not re-point a dependent whose edge a concurrent repair removed", async () => {
    const f = await fixture();
    const blocker = await f.issue({ status: "todo" });
    const replacement = await f.issue({ status: "todo" });
    const dependent = await f.issue({ status: "blocked" });
    await f.blocks(blocker, dependent);
    const [edge] = await db.select({ id: issueRelations.id }).from(issueRelations)
      .where(and(eq(issueRelations.issueId, blocker.id), eq(issueRelations.relatedIssueId, dependent.id)));
    const waitingAdvisoryLocks = async () => {
      const rows = await db.execute(sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`);
      return Number((rows as unknown as Array<{ n: number }>)[0]?.n ?? 0);
    };
    let releaseRepair!: () => void;
    let repairLocked!: () => void;
    const repairReleased = new Promise<void>((resolve) => { releaseRepair = resolve; });
    const repairHoldsLock = new Promise<void>((resolve) => { repairLocked = resolve; });
    const repair = db.transaction(async (tx) => {
      await lockCompanyBlockingGraphForRepair(tx, f.companyId);
      repairLocked();
      await repairReleased;
      // What repair does to the newest edge of a cycle, after the cancel queued.
      await tx.delete(issueRelations).where(eq(issueRelations.id, edge!.id));
    });
    await repairHoldsLock;
    const cancelled = cancel(blocker.id, { replacementIssueId: replacement.id });
    await vi.waitFor(async () => expect(await waitingAdvisoryLocks()).toBe(1));
    releaseRepair();
    await repair;
    expect((await cancelled)?.status).toBe("cancelled");
    expect(await blockerIdsOf(dependent.id)).toEqual([]);
    expect(await comments(dependent.id)).toHaveLength(0);
  });

  // APP-5688 / APP-7449: `dependentDisposition: "clear"` must also read
  // dependents under the shared graph lock so a dependent unblocked by a
  // concurrent cycle repair is not treated as cleared by the cancel.
  it("clear disposition does not comment on a dependent whose edge a concurrent repair removed", async () => {
    const f = await fixture();
    const blocker = await f.issue({ status: "todo" });
    const dependent = await f.issue({ status: "blocked" });
    await f.blocks(blocker, dependent);
    const [edge] = await db.select({ id: issueRelations.id }).from(issueRelations)
      .where(and(eq(issueRelations.issueId, blocker.id), eq(issueRelations.relatedIssueId, dependent.id)));
    const clearPlan = await planCancelDependentDisposition(db, {
      existing: blocker,
      disposition: "clear",
      repointBlockerIssueId: null,
      canMutate: async () => true,
    });
    const waitingAdvisoryLocks = async () => {
      const rows = await db.execute(sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`);
      return Number((rows as unknown as Array<{ n: number }>)[0]?.n ?? 0);
    };
    let releaseRepair!: () => void;
    let repairLocked!: () => void;
    const repairReleased = new Promise<void>((resolve) => { releaseRepair = resolve; });
    const repairHoldsLock = new Promise<void>((resolve) => { repairLocked = resolve; });
    const repair = db.transaction(async (tx) => {
      await lockCompanyBlockingGraphForRepair(tx, f.companyId);
      repairLocked();
      await repairReleased;
      await tx.delete(issueRelations).where(eq(issueRelations.id, edge!.id));
    });
    await repairHoldsLock;
    const cancelled = cancel(blocker.id, { cancelDependentDisposition: clearPlan });
    await vi.waitFor(async () => expect(await waitingAdvisoryLocks()).toBe(1));
    releaseRepair();
    await repair;
    expect((await cancelled)?.status).toBe("cancelled");
    expect(await blockerIdsOf(dependent.id)).toEqual([]);
    expect(await comments(dependent.id)).toHaveLength(0);
    expect(clearPlan.summary.affected).toEqual([]);
    expect(clearPlan.summary.skipped).toEqual([{ issueId: dependent.id, identifier: null, reason: "no_longer_dependent" }]);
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
  // APP-7449: a canceller who knows what the dependents should do says so.
  describe("dependentDisposition on cancel", () => {
    const plan = (cancelled: { id: string; companyId: string }, disposition: "keep_blocked" | "repoint" | "clear" | "cancel_chain",
      options: { deny?: string[]; repointBlockerIssueId?: string } = {}) =>
      planCancelDependentDisposition(db, { existing: cancelled, disposition,
        repointBlockerIssueId: options.repointBlockerIssueId ?? null,
        canMutate: async dependent => !(options.deny ?? []).includes(dependent.id) });
    const actor = { agentId: null, userId: null, runId: null };

    it("rejects a disposition without a cancel, repoint without its target, and a target without repoint", () => {
      const open = { status: "in_progress" };
      const reject = (body: Record<string, unknown>, existing = open) => {
        try { validateCancelDependentDispositionRequest(body as never, existing); }
        catch (err) { return err as { status: number; details?: { code?: string } }; }
        throw new Error(`accepted ${JSON.stringify(body)}`);
      };
      expect(reject({ status: "done", dependentDisposition: "clear" })).toMatchObject({ status: 422,
        details: { code: "dependent_disposition_requires_cancel" } });
      expect(reject({ status: "cancelled", dependentDisposition: "clear" }, { status: "cancelled" })).toMatchObject({ status: 422 });
      expect(reject({ status: "cancelled", dependentDisposition: "repoint" })).toMatchObject({ status: 422,
        details: { code: "repoint_blocker_required" } });
      expect(reject({ status: "cancelled", dependentDisposition: "clear", repointBlockerIssueId: randomUUID() }))
        .toMatchObject({ status: 422, details: { code: "repoint_blocker_requires_repoint" } });
      expect(reject({ status: "cancelled", dependentDisposition: "clear", replacementIssueId: randomUUID() }))
        .toMatchObject({ status: 422, details: { code: "dependent_disposition_conflicts_with_replacement" } });
      expect(validateCancelDependentDispositionRequest({ status: "cancelled" }, open)).toBeNull();
      expect(validateCancelDependentDispositionRequest({ status: "cancelled", dependentDisposition: "keep_blocked" }, open))
        .toBe("keep_blocked");
    });

    it("keep_blocked changes nothing, so the owner is still told", async () => {
      const f = await fixture();
      const blocker = await f.issue({ status: "todo" });
      const dependent = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
      await f.blocks(blocker, dependent);
      const keep = await plan(blocker, "keep_blocked");
      await cancel(blocker.id, { cancelDependentDisposition: keep });
      expect(await blockerIdsOf(dependent.id)).toEqual([blocker.id]);
      expect(keep.summary).toEqual({ disposition: "keep_blocked", repointBlockerIssueId: null, affected: [], skipped: [] });
      const { enqueueWakeup } = wakeRecorder(f.companyId);
      expect(await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId }))
        .toMatchObject({ notices: 1, woken: 1 });
    });

    it("clear drops the cancelled blocker from the dependents the caller may change, and only those", async () => {
      const f = await fixture();
      const blocker = await f.issue({ status: "todo" });
      const doneBlocker = await f.issue({ status: "done" });
      const openBlocker = await f.issue({ status: "todo" });
      const ready = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
      const waiting = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
      const denied = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
      const closed = await f.issue({ status: "done" });
      for (const d of [ready, waiting, denied, closed]) await f.blocks(blocker, d);
      await f.blocks(doneBlocker, ready); await f.blocks(openBlocker, waiting);
      const clear = await plan(blocker, "clear", { deny: [denied.id] });
      const updated = await cancel(blocker.id, { cancelDependentDisposition: clear });
      expect(updated?.status).toBe("cancelled");

      expect(await blockerIdsOf(ready.id)).toEqual([doneBlocker.id]);
      expect(await blockerIdsOf(waiting.id)).toEqual([openBlocker.id]);
      expect(await blockerIdsOf(denied.id)).toEqual([blocker.id]);
      expect(await blockerIdsOf(closed.id)).toEqual([blocker.id]);
      expect((await svc().getDependencyReadiness(ready.id)).isDependencyReady).toBe(true);
      expect(clear.summary.affected.map(row => row.issueId).sort()).toEqual([ready.id, waiting.id].sort());
      expect(clear.summary.affected.every(row => row.action === "cleared")).toBe(true);
      expect(clear.summary.skipped).toEqual([{ issueId: denied.id, identifier: denied.identifier, reason: "not_authorized" }]);
      expect((await comments(ready.id))[0]!.body).toContain("No open blockers remain");
      expect((await comments(waiting.id))[0]!.body).toContain("still waits on its other blockers");
      const cleared = await db.select().from(activityLog).where(eq(activityLog.action, ISSUE_BLOCKER_CLEARED_ACTION));
      expect(cleared.map(row => row.entityId).sort()).toEqual([ready.id, waiting.id].sort());

      // The dependent the caller could not change still hears about the cancel.
      const { calls, enqueueWakeup } = wakeRecorder(f.companyId);
      await notifyDependentsOfCancelledBlockers(db, enqueueWakeup as never, { companyId: f.companyId });
      expect(calls.map(call => call.input.payload.issueId)).toEqual([denied.id]);
    });

    it("repoint swaps the blocker on the dependents the caller may change, and rejects a cycle with the cancel undone", async () => {
      const f = await fixture();
      const blocker = await f.issue({ status: "todo" });
      const replacement = await f.issue({ status: "todo" });
      const a = await f.issue({ status: "blocked" });
      const denied = await f.issue({ status: "blocked" });
      await f.blocks(blocker, a); await f.blocks(blocker, denied);
      // denied → replacement: re-pointing denied would close a cycle, but denied is not touched.
      await f.blocks(denied, replacement);
      const repoint = await plan(blocker, "repoint", { deny: [denied.id], repointBlockerIssueId: replacement.id });
      await cancel(blocker.id, { cancelDependentDisposition: repoint });
      expect(await blockerIdsOf(a.id)).toEqual([replacement.id]);
      expect(await blockerIdsOf(denied.id)).toEqual([blocker.id]);
      expect(repoint.summary.affected).toEqual([{ issueId: a.id, identifier: a.identifier, action: "repointed" }]);
      expect(repoint.summary.skipped).toMatchObject([{ issueId: denied.id, reason: "not_authorized" }]);

      // Authorized, the same swap is a cycle: 422 and the cancel rolls back.
      const g = await fixture();
      const b2 = await g.issue({ status: "todo" });
      const r2 = await g.issue({ status: "todo" });
      const d2 = await g.issue({ status: "blocked" });
      await g.blocks(b2, d2); await g.blocks(d2, r2);
      await expect(cancel(b2.id, { cancelDependentDisposition: await plan(b2, "repoint", { repointBlockerIssueId: r2.id }) }))
        .rejects.toMatchObject({ status: 422 });
      expect((await db.select().from(issues).where(eq(issues.id, b2.id)))[0]!.status).toBe("todo");
      expect(await blockerIdsOf(d2.id)).toEqual([b2.id]);
      // A disposition never rides on anything but a cancel.
      await expect(svc().update(b2.id, { status: "done", cancelDependentDisposition: await plan(b2, "clear") } as never))
        .rejects.toMatchObject({ status: 422 });
    });

    it("cancel_chain cancels only dependents whose sole open blocker was the cancelled one", async () => {
      const f = await fixture();
      const blocker = await f.issue({ status: "todo" });
      const other = await f.issue({ status: "todo" });
      const sole = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
      const stillNeeded = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
      const reviewing = await f.issue({ assigneeAgentId: f.owner, status: "in_review" });
      const denied = await f.issue({ assigneeAgentId: f.owner, status: "blocked" });
      const done = await f.issue({ status: "done" });
      for (const d of [sole, stillNeeded, reviewing, denied, done]) await f.blocks(blocker, d);
      await f.blocks(other, stillNeeded);
      const chain = await plan(blocker, "cancel_chain", { deny: [denied.id] });
      const cancelled = await cancel(blocker.id, { cancelDependentDisposition: chain });
      await cancelChainDependents(db, { cancelled: cancelled!, plan: chain, actor,
        cancelIssue: id => svc().update(id, { status: "cancelled" }), addComment: svc().addComment as never });

      const status = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!.status;
      expect(await status(sole.id)).toBe("cancelled");
      expect(await status(stillNeeded.id)).toBe("blocked");
      expect(await status(reviewing.id)).toBe("in_review");
      expect(await status(denied.id)).toBe("blocked");
      expect(await status(done.id)).toBe("done");
      expect(chain.summary.affected).toEqual([{ issueId: sole.id, identifier: sole.identifier, action: "cancelled" }]);
      expect(Object.fromEntries(chain.summary.skipped.map(row => [row.issueId, row.reason]))).toEqual({
        [denied.id]: "not_authorized", [stillNeeded.id]: "other_open_blockers", [reviewing.id]: "in_review" });
      expect((await comments(sole.id))[0]!.body).toContain("Cancelled together with its blocker");
      const [audit] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, sole.id),
        eq(activityLog.action, "issue.updated")));
      expect(audit!.details).toMatchObject({ status: "cancelled", dependentDisposition: "cancel_chain",
        cancelledBlockerIssueId: blocker.id });
    });
  });

  // APP-7449: a cancelled blocker nobody acted on for a day goes up the chain once.
  describe("escalation of an unresolved cancelled blocker", () => {
    async function escalationFixture(options: { manager?: boolean; cto?: boolean; userOwned?: boolean } = {}) {
      const f = await fixture();
      const manager = randomUUID(), cto = randomUUID();
      if (options.cto) await db.insert(agents).values({ id: cto, companyId: f.companyId, name: "Chief Technology",
        role: "cto", status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
      if (options.manager) {
        await db.insert(agents).values({ id: manager, companyId: f.companyId, name: "Team Lead", role: "engineer",
          status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
        await db.update(agents).set({ reportsTo: manager }).where(eq(agents.id, f.owner));
      }
      let userId: string | null = null;
      if (options.userOwned) {
        userId = await user();
      }
      const blocker = await f.issue({ status: "todo" });
      const dependent = await f.issue(userId ? { assigneeUserId: userId, status: "blocked" }
        : { assigneeAgentId: f.owner, status: "blocked" });
      await f.blocks(blocker, dependent);
      const cancelledBlocker = await cancel(blocker.id);
      const recorder = wakeRecorder(f.companyId);
      await notifyDependentsOfCancelledBlockers(db, recorder.enqueueWakeup as never, { companyId: f.companyId });
      const backdate = () => db.update(activityLog).set({ createdAt: new Date(Date.now() - BLOCKER_CANCELLED_ESCALATION_AFTER_MS - 60_000) })
        .where(eq(activityLog.action, ISSUE_BLOCKER_CANCELLED_NOTICE_ACTION));
      const sweep = () => notifyDependentsOfCancelledBlockers(db, recorder.enqueueWakeup as never, { companyId: f.companyId });
      const escalations = () => db.select().from(activityLog).where(eq(activityLog.action, ISSUE_BLOCKER_CANCELLED_ESCALATED_ACTION));
      return { ...f, manager, cto, blocker, dependent, cancelledBlocker: cancelledBlocker!, ...recorder, backdate, sweep, escalations };
    }

    it("wakes the owner's manager exactly once after a day, and never again on later sweeps", async () => {
      const f = await escalationFixture({ manager: true, cto: true });
      // Within the day: nothing.
      expect(await f.sweep()).toMatchObject({ escalated: 0 });
      expect(f.calls).toHaveLength(1);
      await f.backdate();
      expect(await f.sweep()).toMatchObject({ escalated: 1, failed: 0 });
      for (let i = 0; i < 3; i++) expect(await f.sweep()).toMatchObject({ escalated: 0 });
      const escalationWakes = f.calls.filter(call => call.agentId !== f.owner);
      expect(escalationWakes).toHaveLength(1);
      const key = issueBlockerCancelledWakeKey({ dependentIssueId: f.dependent.id, cancelledBlockerIssueId: f.blocker.id,
        cancelledBlockerStatusVersion: f.cancelledBlocker.statusVersion });
      expect(escalationWakes[0]).toMatchObject({ agentId: f.manager, input: {
        reason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
        idempotencyKey: blockerCancelledEscalationWakeKey(key),
        payload: { issueId: f.dependent.id, cancelledBlockerIssueId: f.blocker.id },
        contextSnapshot: { blockerCancelled: { cancelledBlockerIssueId: f.blocker.id,
          escalation: { ownerAgentId: f.owner, ownerAgentName: "Dependent owner", target: "manager" } } },
        issueStateGuard: { assigneeAgentId: f.owner, oncePerIdempotencyKey: true },
      } });
      const rows = await f.escalations();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ entityId: f.dependent.id, agentId: f.manager,
        details: { key, target: "manager", targetAgentId: f.manager, wakeQueued: true } });
      expect((await comments(f.dependent.id)).at(-1)!.body).toContain("the owner's manager Team Lead");
      // The escalation wake runs past the cancelled blocker like the owner's.
      expect(await verifyDependencyBlockedExceptionWake(db, { companyId: f.companyId, issueId: f.dependent.id,
        contextSnapshot: escalationWakes[0]!.input.contextSnapshot, requestedByActorType: "system" })).toBe(true);
    });

    it("falls back to the CTO, then to the board, and stops once the owner acts", async () => {
      const toCto = await escalationFixture({ cto: true, userOwned: true });
      await toCto.backdate();
      await toCto.sweep();
      expect(toCto.calls.map(call => call.agentId)).toEqual([toCto.cto]);
      expect((await toCto.escalations())[0]!.details).toMatchObject({ target: "cto", ownerKind: "user" });
      await db.execute(sql`truncate companies cascade`);

      const toBoard = await escalationFixture();
      await toBoard.backdate();
      expect(await toBoard.sweep()).toMatchObject({ escalated: 1 });
      expect(toBoard.calls.filter(call => call.agentId !== toBoard.owner)).toHaveLength(0);
      expect((await toBoard.escalations())[0]!.details).toMatchObject({ target: "board", targetAgentId: null });
      expect((await comments(toBoard.dependent.id)).at(-1)!.body).toContain("left to the board");
      await toBoard.sweep();
      expect(await toBoard.escalations()).toHaveLength(1);
      await db.execute(sql`truncate companies cascade`);

      // Cleared by its owner within the day: nothing to escalate.
      const acted = await escalationFixture({ manager: true });
      await db.delete(issueRelations).where(eq(issueRelations.relatedIssueId, acted.dependent.id));
      await acted.backdate();
      expect(await acted.sweep()).toMatchObject({ escalated: 0 });
      expect(await acted.escalations()).toHaveLength(0);
    });
  });

  // APP-7449: the backstop moves a stranded blocked issue whose blockers are all done back to todo.
  describe("resolved-dependency backstop auto-heal", () => {
    async function stranded(values: Partial<typeof issues.$inferInsert> = {}) {
      const f = await fixture();
      const blocker = await f.issue({ status: "done" });
      const dependent = await f.issue({ assigneeAgentId: f.owner, status: "blocked",
        blockedTransitionAt: new Date(Date.now() - 60 * 60_000), ...values });
      await f.blocks(blocker, dependent);
      // The backstop records the woken run on its activity row, so hand back a real run.
      const calls: Array<{ agentId: string; input: Record<string, any> }> = [];
      const recorder = { calls, enqueueWakeup: vi.fn(async (agentId: string, input: Record<string, any>) => {
        calls.push({ agentId, input });
        await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId, source: input.source,
          triggerDetail: input.triggerDetail, reason: input.reason, payload: input.payload,
          idempotencyKey: input.idempotencyKey, status: "queued" });
        const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId, status: "queued",
          contextSnapshot: input.contextSnapshot }).returning();
        return run;
      }) };
      const backstop = () => recoveryService(db, { enqueueWakeup: recorder.enqueueWakeup as never })
        .reconcileResolvedDependencyWakeBackstop({ companyId: f.companyId, issueId: dependent.id });
      const row = async () => (await db.select().from(issues).where(eq(issues.id, dependent.id)))[0]!;
      return { ...f, blocker, dependent, ...recorder, backstop, row };
    }
    const healRows = (issueId: string) => db.select().from(activityLog).where(and(eq(activityLog.entityId, issueId),
      eq(activityLog.action, "issue.updated"), sql`${activityLog.details}->>'reasonCode' = ${RESOLVED_DEPENDENCY_AUTO_HEAL_REASON_CODE}`));

    it("moves it to todo, keeps the done blocker edge, wakes the owner once, and logs the heal", async () => {
      const f = await stranded();
      expect(await f.backstop()).toMatchObject({ healed: 1, autoHealed: 1, enqueueFailed: 0 });
      expect((await f.row()).status).toBe("todo");
      expect(await blockerIdsOf(f.dependent.id)).toEqual([f.blocker.id]);
      expect(f.calls).toHaveLength(1);
      expect(f.calls[0]).toMatchObject({ agentId: f.owner, input: { reason: "issue_blockers_resolved",
        payload: { issueId: f.dependent.id, autoHealed: true } } });
      const [heal, ...more] = await healRows(f.dependent.id);
      expect(more).toHaveLength(0);
      expect(heal).toMatchObject({ actorType: "system", details: { status: "todo", _previous: { status: "blocked" },
        blockerIssueIds: [f.blocker.id] } });
      expect(await f.backstop()).toMatchObject({ checked: 0, autoHealed: 0 });
      expect(f.calls).toHaveLength(1);
    });

    it("heals an issue whose wake already went out without waking it again", async () => {
      const f = await stranded();
      // The wake for this ready state ran and ended, leaving the issue blocked in the same cycle.
      await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.owner, source: "automation",
        triggerDetail: "system", reason: "issue_blockers_resolved", status: "completed", finishedAt: new Date(),
        payload: { issueId: f.dependent.id, resolvedBlockerIssueId: f.blocker.id, blockerIssueIds: [f.blocker.id] },
        idempotencyKey: buildIssueBlockersResolvedWakeStateKey({ dependentIssueId: f.dependent.id,
          blockerIssueIds: [f.blocker.id], blockedTransitionAt: f.dependent.blockedTransitionAt }) });
      expect(await f.backstop()).toMatchObject({ existingWakeSkipped: 1, healed: 0, autoHealed: 1 });
      expect((await f.row()).status).toBe("todo");
      expect(f.calls).toHaveLength(0);
      expect(await healRows(f.dependent.id)).toHaveLength(1);
    });

    it("leaves self-blocked, externally waiting, recovery-held and pause-held issues blocked", async () => {
      const descriptor = await stranded({ unblockDescriptor: { owner: "board", action: "Wait for the vendor" } as never });
      await descriptor.backstop();
      expect((await descriptor.row()).status).toBe("blocked");
      expect(await healRows(descriptor.dependent.id)).toHaveLength(0);
      await db.execute(sql`truncate companies cascade`);

      const held = await stranded();
      await db.insert(issueRecoveryActions).values({ companyId: held.companyId, sourceIssueId: held.dependent.id,
        kind: "active_run_watchdog", ownerType: "board", returnOwnerAgentId: held.owner,
        cause: "legacy_execution_requires_reconciliation", status: "active", evidence: {},
        fingerprint: randomUUID(), nextAction: "Check the stopped execution before resuming." });
      await held.backstop();
      expect((await held.row()).status).toBe("blocked");
      expect(await healRows(held.dependent.id)).toHaveLength(0);
      await db.execute(sql`truncate companies cascade`);

      const paused = await stranded();
      await db.insert(issueTreeHolds).values({ companyId: paused.companyId, rootIssueId: paused.dependent.id,
        mode: "pause", status: "active", reason: "Paused by test" });
      expect(await paused.backstop()).toMatchObject({ pauseHoldSkipped: 1, autoHealed: 0 });
      expect((await paused.row()).status).toBe("blocked");
      await db.execute(sql`truncate companies cascade`);

      // The owner agent opened this blocked cycle itself after its blocker was done.
      const self = await stranded();
      const blockedAt = new Date();
      await db.update(issues).set({ blockedTransitionAt: blockedAt }).where(eq(issues.id, self.dependent.id));
      await db.insert(activityLog).values({ companyId: self.companyId, actorType: "agent", actorId: self.owner,
        agentId: self.owner, action: "issue.updated", entityType: "issue", entityId: self.dependent.id,
        details: { status: "blocked", _previous: { status: "in_progress" } }, createdAt: blockedAt });
      const result = await self.backstop();
      expect(result.autoHealed).toBe(0);
      expect((await self.row()).status).toBe("blocked");
      expect(self.calls).toHaveLength(0);
    });
  });
});
