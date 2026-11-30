/**
 * Catch a blocked chain that ends in a cancelled issue (APP-1133).
 *
 * The cancel path (issue-blocker-cancelled.ts) tells the direct dependents of
 * an issue when it is cancelled. A cancel that bypassed it (a native run, an
 * older release, a failed wake), or a chain A←B←C where only B heard, leaves
 * work `blocked` forever. The per-blocked-issue dependency sweep calls this for
 * each blocked issue it visits. It walks the unresolved blocker chain to an
 * edge whose blocker is cancelled, and acts on that edge's dependent: the only
 * issue whose owner can re-point or remove the cancelled blocker.
 *
 * The terminal-blocker auto-wake (APP-761) would wake the cancelled leaf's
 * assignee, which cannot help. This wakes the dependent's assignee instead,
 * bounded like that auto-wake: at most TERMINAL_BLOCKER_AUTO_WAKE.maxAttempts
 * wakes per edge and dependent fingerprint (status, status version, assignee),
 * counting the cancel-time wake, after quietMs and then backoffMs of no
 * activity. The "blocker cancelled" system comment is posted once per edge, also
 * for a user-owned dependent. State lives in wake and activity rows, so a
 * restart rebuilds it.
 */
import { and, eq, gt, inArray, notInArray, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, heartbeatRuns, issueRelations, issues, type Db } from "@paperclipai/db";
import type { IssueBlockerCancelledWakeContext } from "@paperclipai/shared";
import { logActivity } from "../activity-log.js";
import {
  AUTO_WAKE_NON_INVOKABLE_AGENT_STATUSES,
  TERMINAL_BLOCKER_AUTO_WAKE,
} from "../attention-source-eligibility.js";
import { isHeartbeatWakeOnDemandEnabled } from "../heartbeat-policy.js";
import {
  buildIssueBlockerCancelledWake,
  dependentTakesBlockerCancelledWake,
  ensureIssueBlockerCancelledNotice,
  ISSUE_BLOCKER_CANCELLED_MAX_ATTEMPTS,
  ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
  issueBlockerCancelledFingerprint,
  issueBlockerCancelledRecoveryWakeKey,
  issueBlockerCancelledWakeKey,
  type IssueBlockerCancelledWakeup,
} from "../issue-blocker-cancelled.js";
import { logger } from "../../middleware/logger.js";

const ACTOR_ID = "issue-cancelled-blocker-auto-wake";
/** Chain walk bounds. A deeper or wider graph is left to the board card. */
const MAX_DEPTH = 8;
const MAX_NODES = 64;
const ACTIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"];
const PENDING_WAKE_STATUSES = ["queued", "deferred_issue_execution", "claimed"];

export type CancelledBlockerAutoWakeResult = {
  /** The cancelled issue at the end of the chain, if one was found. */
  cancelledBlockerIssueId: string | null;
  /** The issue whose owner must act (holds the edge to the cancelled issue). */
  dependentIssueId: string | null;
  noticePosted: boolean;
  woken: boolean;
  exhausted: boolean;
  failed: boolean;
  /** When the sweep must look at this blocked issue again; null when nothing is pending. */
  retryAt: number | null;
};

type ChainEdge = { dependentIssueId: string; cancelledBlockerIssueId: string };

/**
 * Breadth-first over unresolved blockers (not `done`), from the blocked issue.
 * Returns the nearest edge whose blocker is cancelled; ties break by id.
 */
export async function findCancelledBlockerEdge(db: Db, companyId: string, blockedIssueId: string): Promise<ChainEdge | null> {
  const seen = new Set([blockedIssueId]);
  let frontier = [blockedIssueId];
  for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0; depth += 1) {
    const rows = await db.select({
      dependentIssueId: issueRelations.relatedIssueId, blockerIssueId: issueRelations.issueId, blockerStatus: issues.status,
    }).from(issueRelations)
      .innerJoin(issues, and(eq(issues.id, issueRelations.issueId), eq(issues.companyId, issueRelations.companyId)))
      .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks"),
        inArray(issueRelations.relatedIssueId, frontier), notInArray(issues.status, ["done"])))
      .orderBy(issueRelations.relatedIssueId, issueRelations.issueId);
    const cancelled = rows.find(row => row.blockerStatus === "cancelled");
    if (cancelled) return { dependentIssueId: cancelled.dependentIssueId, cancelledBlockerIssueId: cancelled.blockerIssueId };
    const next: string[] = [];
    for (const row of rows) {
      if (seen.has(row.blockerIssueId)) continue;
      seen.add(row.blockerIssueId);
      next.push(row.blockerIssueId);
      if (seen.size >= MAX_NODES) break;
    }
    frontier = next;
  }
  return null;
}

/**
 * Check the blocked issue's chain for a cancelled blocker and tell the owner
 * of the edge's dependent. Safe to call for every blocked issue on every pass.
 */
export async function wakeOwnerOfCancelledBlockerChain(db: Db, enqueueWakeup: IssueBlockerCancelledWakeup,
  input: { companyId: string; blockedIssueId: string; now?: number }): Promise<CancelledBlockerAutoWakeResult> {
  const now = input.now ?? Date.now();
  const result: CancelledBlockerAutoWakeResult = { cancelledBlockerIssueId: null, dependentIssueId: null,
    noticePosted: false, woken: false, exhausted: false, failed: false, retryAt: null };
  const [visited] = await db.select({ id: issues.id, identifier: issues.identifier }).from(issues)
    .where(and(eq(issues.companyId, input.companyId), eq(issues.id, input.blockedIssueId), eq(issues.status, "blocked"),
      sql`${issues.hiddenAt} is null`));
  if (!visited) return result;
  const edge = await findCancelledBlockerEdge(db, input.companyId, visited.id);
  if (!edge) return result;
  result.cancelledBlockerIssueId = edge.cancelledBlockerIssueId;
  result.dependentIssueId = edge.dependentIssueId;

  const [[blocker], [dependent]] = await Promise.all([
    db.select({ id: issues.id, identifier: issues.identifier, title: issues.title }).from(issues)
      .where(and(eq(issues.companyId, input.companyId), eq(issues.id, edge.cancelledBlockerIssueId))),
    db.select({ id: issues.id, identifier: issues.identifier, companyId: issues.companyId, status: issues.status,
      statusVersion: issues.statusVersion, assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId,
      conversationAgentId: issues.conversationAgentId, updatedAt: issues.updatedAt, hiddenAt: issues.hiddenAt,
      executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId }).from(issues)
      .where(and(eq(issues.companyId, input.companyId), eq(issues.id, edge.dependentIssueId))),
  ]);
  if (!blocker || !dependent || dependent.hiddenAt || ["done", "cancelled"].includes(dependent.status)) return result;

  const notice = await ensureIssueBlockerCancelledNotice(db, {
    companyId: input.companyId, dependentIssueId: dependent.id, blocker, actorId: ACTOR_ID,
  });
  if (!notice) result.failed = true;
  result.noticePosted = Boolean(notice?.created);
  if (!dependentTakesBlockerCancelledWake(dependent)) return result;

  const [agent] = await db.select({ id: agents.id, status: agents.status, runtimeConfig: agents.runtimeConfig }).from(agents)
    .where(and(eq(agents.companyId, input.companyId), eq(agents.id, dependent.assigneeAgentId)));
  // A paused, errored or wake-less agent needs a human; the board card shows.
  if (!agent || AUTO_WAKE_NON_INVOKABLE_AGENT_STATUSES.includes(agent.status) || !isHeartbeatWakeOnDemandEnabled(agent)) {
    return result;
  }

  const fingerprint = issueBlockerCancelledFingerprint(dependent);
  const staleBefore = new Date(now - TERMINAL_BLOCKER_AUTO_WAKE.activeStaleMs);
  const wakeIssueId = sql<string>`${agentWakeupRequests.payload} ->> 'issueId'`;
  const runIssueId = sql<string>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`;
  const lockRunIds = [dependent.executionRunId, dependent.checkoutRunId].filter((id): id is string => Boolean(id));
  const edgeKey = issueBlockerCancelledWakeKey(dependent.id, blocker.id);
  const [edgeWakes, activeWakes, activeRuns, lastRun] = await Promise.all([
    db.select({ idempotencyKey: agentWakeupRequests.idempotencyKey, requestedAt: agentWakeupRequests.requestedAt,
      fingerprint: sql<string | null>`${agentWakeupRequests.payload} ->> 'dependentFingerprint'` })
      .from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, input.companyId),
        eq(agentWakeupRequests.reason, ISSUE_BLOCKER_CANCELLED_WAKE_REASON), sql`${wakeIssueId} = ${dependent.id}`,
        sql`(${agentWakeupRequests.idempotencyKey} = ${edgeKey} or ${agentWakeupRequests.idempotencyKey} like ${`${edgeKey}:%`})`)),
    db.select({ id: agentWakeupRequests.id, lastAt: agentWakeupRequests.updatedAt }).from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, input.companyId), sql`${wakeIssueId} = ${dependent.id}`,
        inArray(agentWakeupRequests.status, PENDING_WAKE_STATUSES), gt(agentWakeupRequests.updatedAt, staleBefore))).limit(1),
    db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, input.companyId), inArray(heartbeatRuns.status, ACTIVE_RUN_STATUSES),
        gt(heartbeatRuns.updatedAt, staleBefore),
        lockRunIds.length > 0
          ? sql`(${runIssueId} = ${dependent.id} or ${inArray(heartbeatRuns.id, lockRunIds)})`
          : sql`${runIssueId} = ${dependent.id}`)).limit(1),
    db.select({ lastAt: sql<string | null>`max(coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt}))::text` })
      .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, input.companyId), sql`${runIssueId} = ${dependent.id}`)),
  ]);
  if (activeWakes.length > 0 || activeRuns.length > 0) {
    // A run or wake is in flight. Look again after it could have ended.
    result.retryAt = now + TERMINAL_BLOCKER_AUTO_WAKE.quietMs;
    return result;
  }
  const attemptsForFingerprint = edgeWakes.filter(wake => wake.fingerprint === fingerprint);
  const attempts = new Set(attemptsForFingerprint.map(wake => wake.idempotencyKey)).size;
  if (attempts >= ISSUE_BLOCKER_CANCELLED_MAX_ATTEMPTS) {
    result.exhausted = true;
    return result;
  }
  const lastWakeAt = Math.max(0, ...edgeWakes.map(wake => wake.requestedAt.getTime()));
  const lastActivityAt = Math.max(dependent.updatedAt.getTime(), lastWakeAt,
    lastRun[0]?.lastAt ? new Date(lastRun[0].lastAt).getTime() : 0);
  const dueAt = lastActivityAt + (attempts === 0 ? TERMINAL_BLOCKER_AUTO_WAKE.quietMs : TERMINAL_BLOCKER_AUTO_WAKE.backoffMs);
  if (now < dueAt) { result.retryAt = dueAt; return result; }

  const attempt = attempts + 1;
  const context: IssueBlockerCancelledWakeContext = {
    dependentIssueId: dependent.id,
    dependentIssueIdentifier: dependent.identifier,
    cancelledBlockerIssueId: blocker.id,
    cancelledBlockerIdentifier: blocker.identifier,
    cancelledBlockerTitle: blocker.title,
    cancelComment: null,
    noticeCommentId: notice?.commentId ?? null,
    visitedBlockedIssue: visited.id === dependent.id ? null : { id: visited.id, identifier: visited.identifier },
    source: "recovery",
    attempt,
    maxAttempts: ISSUE_BLOCKER_CANCELLED_MAX_ATTEMPTS,
  };
  const log = { issueId: dependent.id, agentId: dependent.assigneeAgentId, cancelledBlockerIssueId: blocker.id,
    visitedBlockedIssueId: visited.id, attempt, fingerprint, companyId: input.companyId };
  try {
    const wake = await enqueueWakeup(dependent.assigneeAgentId, buildIssueBlockerCancelledWake({
      dependent, context, fingerprint,
      idempotencyKey: issueBlockerCancelledRecoveryWakeKey(dependent.id, blocker.id, fingerprint, attempt),
      requestedByActorType: "system", requestedByActorId: ACTOR_ID,
    }));
    if (!wake) {
      // Deferred, dropped by the guard, or a concurrent sweep admitted it first.
      result.retryAt = now + TERMINAL_BLOCKER_AUTO_WAKE.quietMs;
      return result;
    }
    await logActivity(db, {
      companyId: input.companyId, actorType: "system", actorId: ACTOR_ID,
      action: "issue.cancelled_blocker_auto_wake", entityType: "issue", entityId: dependent.id,
      agentId: dependent.assigneeAgentId, issueId: dependent.id,
      details: { attempt, maxAttempts: ISSUE_BLOCKER_CANCELLED_MAX_ATTEMPTS, fingerprint,
        cancelledBlockerIssueId: blocker.id, visitedBlockedIssueId: visited.id },
    });
    logger.info({ event: "cancelled_blocker_auto_wake", ...log }, "auto-woke owner of issue blocked by cancelled issue");
    result.woken = true;
    result.retryAt = now + TERMINAL_BLOCKER_AUTO_WAKE.quietMs;
  } catch (err) {
    result.failed = true;
    logger.warn({ err, event: "cancelled_blocker_auto_wake_failed", ...log },
      "failed to auto-wake owner of issue blocked by cancelled issue");
  }
  return result;
}
