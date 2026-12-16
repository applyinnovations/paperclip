/**
 * Tell the owners of issues whose blocker was cancelled (`issue_blocker_cancelled`).
 *
 * A cancelled blocker never fires `issue_blockers_resolved` (cancelled is not
 * done), and the terminal-blocker auto-wake wakes a leaf's own assignee, which
 * a cancelled leaf does not have. On 2026-11-30 ten blocked issues waited on
 * cancelled blockers until the weekly review (APP-1133).
 *
 * For each open dependent that still lists a cancelled blocker, once per cancel
 * (the key carries the blocker's `statusVersion`):
 * - one system comment on the dependent names the blocker and the owner's
 *   options (re-point, clear, close), and an activity row records the notice;
 * - an agent assignee that takes wakes is woken with the dependent's id, the
 *   cancelled blocker and the remaining blockers. Admission is once per key
 *   under the dependent's row lock, so a repeated sweep never wakes twice.
 *   An agent that is paused (or otherwise not invokable) at notice time is
 *   woken once it can be: the sweep keeps matching a noticed dependent whose
 *   current agent assignee is invokable and has no wake row for the key
 *   (APP-6399). Resuming an agent notifies this queue (agent-lifecycle.ts).
 * A user-owned or unassigned dependent gets an Inbox card instead
 * (`attention.ts`); the card is derived from the same state.
 *
 * The sweep runs from the recovery delivery worker, so a cancel by any path
 * (issue route, issues service, plugin host, native runtime, tree cancel) is
 * covered, within the worker's reconstruction interval at the latest.
 */
import { and, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { activityLog, agents, agentWakeupRequests, issueRelations, issues, type Db } from "@paperclipai/db";
import { ISSUE_BLOCKER_CANCELLED_WAKE_REASON, type IssueBlockerCancelledWakeContext } from "@paperclipai/shared";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { authorizationService } from "../authorization.js";
import { parseHeartbeatPolicy } from "../heartbeat/timer-policy.js";
import {
  blockerCancelledCommentBody,
  blockerCancelledCommentPresentation,
  CLOSED_ISSUE_STATUSES,
  ISSUE_BLOCKER_CANCELLED_NOTICE_ACTION,
  issueBlockerCancelledWakeKey,
  issueMarkdownLabel,
  openToCompanyIssueIds,
} from "../issue-blocker-cancelled.js";
import { issueService } from "../issues.js";
import { logger } from "../../middleware/logger.js";

/** Dependents whose agent may be woken: not parked in the backlog by the board. */
export const BLOCKER_CANCELLED_WAKEABLE_STATUSES = ["todo", "in_progress", "in_review", "blocked"];
const NON_INVOKABLE_AGENT_STATUSES = ["paused", "terminated", "pending_approval"];
const MAX_NOTICES_PER_PASS = 200;
/**
 * A noticed wake that did not reach the queue is retried for this long after
 * the notice. It bounds retries of a wake the queue keeps refusing; a paused
 * agent is not retried at all (it is filtered out) until it is resumed, which
 * on 2026-12-13 took 9.5 hours (APP-6399).
 */
const WAKE_RETRY_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** A wake the queue deferred (returned no request) is tried again after this. */
export const BLOCKER_CANCELLED_WAKE_RETRY_MS = 5 * 60_000;
const ACTOR_ID = "issue-blocker-cancelled";

export type BlockerCancelledWakeup = (agentId: string, input: {
  source: "automation";
  triggerDetail: "system";
  reason: string;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  requestedByActorType: "system";
  requestedByActorId: string;
  contextSnapshot: Record<string, unknown>;
  allowRunCoalescing: false;
  issueStateGuard: { statuses: string[]; assigneeAgentId: string; oncePerIdempotencyKey: true };
}) => Promise<unknown>;

const blocker = alias(issues, "cancelled_blocker");

function noticeKeySql() {
  return sql<string>`${ISSUE_BLOCKER_CANCELLED_WAKE_REASON} || ':' || ${issues.id}::text || ':' || ${blocker.id}::text || ':' || ${blocker.statusVersion}::text`;
}

/** Open dependents that still list a cancelled blocker, with no notice yet or an undelivered wake. */
async function readPending(db: Db, opts: { companyId?: string | null; cancelledIssueId?: string | null }, limit: number) {
  const key = noticeKeySql();
  const notice = sql`select 1 from ${activityLog} notice where notice.company_id = ${issueRelations.companyId}
    and notice.entity_type = 'issue' and notice.entity_id = ${issues.id}::text
    and notice.action = ${ISSUE_BLOCKER_CANCELLED_NOTICE_ACTION} and notice.details->>'key' = ${key}`;
  return db.select({
    relationId: issueRelations.id,
    companyId: issueRelations.companyId,
    key,
    noticed: sql<boolean>`exists (${notice})`,
    blockerId: blocker.id, blockerIdentifier: blocker.identifier, blockerTitle: blocker.title,
    blockerStatus: blocker.status, blockerStatusVersion: blocker.statusVersion, blockerProjectId: blocker.projectId,
    blockerParentId: blocker.parentId, blockerAssigneeAgentId: blocker.assigneeAgentId,
    blockerAssigneeUserId: blocker.assigneeUserId,
    dependentId: issues.id, dependentStatus: issues.status, assigneeAgentId: issues.assigneeAgentId,
    assigneeUserId: issues.assigneeUserId, responsibleUserId: issues.responsibleUserId,
  }).from(issueRelations)
    .innerJoin(blocker, and(eq(blocker.id, issueRelations.issueId), eq(blocker.companyId, issueRelations.companyId)))
    .innerJoin(issues, and(eq(issues.id, issueRelations.relatedIssueId), eq(issues.companyId, issueRelations.companyId)))
    .where(and(
      opts.companyId ? eq(issueRelations.companyId, opts.companyId) : undefined,
      opts.cancelledIssueId ? eq(blocker.id, opts.cancelledIssueId) : undefined,
      eq(issueRelations.type, "blocks"),
      eq(blocker.status, "cancelled"),
      notInArray(issues.status, [...CLOSED_ISSUE_STATUSES]),
      isNull(issues.hiddenAt),
      or(
        sql`not exists (${notice})`,
        // Noticed, no wake row with this key yet, and the dependent's current
        // agent assignee can be woken now. Whether that agent could be woken at
        // notice time does not matter: one paused then is woken once resumed.
        and(
          inArray(issues.status, BLOCKER_CANCELLED_WAKEABLE_STATUSES),
          sql`exists (select 1 from ${agents} wake_owner where wake_owner.id = ${issues.assigneeAgentId}
            and wake_owner.company_id = ${issueRelations.companyId}
            and wake_owner.status not in (${sql.join(NON_INVOKABLE_AGENT_STATUSES.map(status => sql`${status}`), sql`, `)}))`,
          sql`exists (${notice} and notice.created_at > ${new Date(Date.now() - WAKE_RETRY_WINDOW_MS).toISOString()}::timestamptz)`,
          sql`not exists (select 1 from ${agentWakeupRequests} w where w.company_id = ${issueRelations.companyId}
            and w.idempotency_key = ${key})`,
        ),
      ),
    ))
    .orderBy(issueRelations.id)
    .limit(limit);
}

type PendingRow = Awaited<ReturnType<typeof readPending>>[number];

export async function notifyDependentsOfCancelledBlockers(db: Db, enqueueWakeup: BlockerCancelledWakeup,
  opts: { companyId?: string | null; cancelledIssueId?: string | null; maxNotices?: number } = {}) {
  const result = { notices: 0, woken: 0, deferred: 0, failed: 0, more: false, retryAt: null as number | null };
  const maxNotices = opts.maxNotices ?? MAX_NOTICES_PER_PASS;
  const pending = await readPending(db, opts, maxNotices);
  result.more = pending.length >= maxNotices;
  if (pending.length === 0) return result;
  const issuesSvc = issueService(db);
  const access = authorizationService(db);
  /** Why an agent cannot be woken now, or null when it can. */
  const agentWakeBlock = new Map<string, "agent_missing" | "agent_not_invokable" | "agent_takes_no_wakes" | null>();
  const wakeBlockOf = async (agentId: string) => {
    if (!agentWakeBlock.has(agentId)) {
      const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
      agentWakeBlock.set(agentId, !agent ? "agent_missing"
        : NON_INVOKABLE_AGENT_STATUSES.includes(agent.status) ? "agent_not_invokable"
        : !parseHeartbeatPolicy(agent).wakeOnDemand ? "agent_takes_no_wakes" : null);
    }
    return agentWakeBlock.get(agentId)!;
  };
  const agentCanReadBlocker = async (agentId: string, row: PendingRow) => (await access.decide({
    actor: { type: "agent", agentId, companyId: row.companyId, onBehalfOfUserId: row.responsibleUserId },
    action: "issue:read",
    resource: { type: "issue", companyId: row.companyId, issueId: row.blockerId, projectId: row.blockerProjectId,
      parentIssueId: row.blockerParentId, assigneeAgentId: row.blockerAssigneeAgentId,
      assigneeUserId: row.blockerAssigneeUserId, status: row.blockerStatus },
  })).allowed;

  for (const row of pending) {
    try {
      const blockerIssueIds = (await db.select({ id: issueRelations.issueId }).from(issueRelations).where(and(
        eq(issueRelations.companyId, row.companyId), eq(issueRelations.type, "blocks"),
        eq(issueRelations.relatedIssueId, row.dependentId)))).map(edge => edge.id).sort();
      const wakeable = Boolean(row.assigneeAgentId) && BLOCKER_CANCELLED_WAKEABLE_STATUSES.includes(row.dependentStatus);
      const wakeBlock = wakeable ? await wakeBlockOf(row.assigneeAgentId!) : null;
      const wakeAgentId = wakeable && !wakeBlock ? row.assigneeAgentId : null;

      if (!row.noticed) {
        const publications: ActivityPublication[] = [];
        const posted = await db.transaction(async (tx) => {
          // Serializes concurrent sweeps on this key; the loser sees the notice.
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${row.key}, 0))`);
          const [current] = await tx.select({ id: issueRelations.id }).from(issueRelations)
            .innerJoin(blocker, and(eq(blocker.id, issueRelations.issueId), eq(blocker.companyId, issueRelations.companyId)))
            .innerJoin(issues, and(eq(issues.id, issueRelations.relatedIssueId), eq(issues.companyId, issueRelations.companyId)))
            .where(and(eq(issueRelations.id, row.relationId), eq(blocker.status, "cancelled"),
              eq(blocker.statusVersion, row.blockerStatusVersion), notInArray(issues.status, [...CLOSED_ISSUE_STATUSES])))
            .limit(1);
          if (!current) return false;
          const [already] = await tx.select({ id: activityLog.id }).from(activityLog).where(and(
            eq(activityLog.companyId, row.companyId), eq(activityLog.entityType, "issue"),
            eq(activityLog.entityId, row.dependentId), eq(activityLog.action, ISSUE_BLOCKER_CANCELLED_NOTICE_ACTION),
            sql`${activityLog.details}->>'key' = ${row.key}`)).limit(1);
          if (already) return false;
          // The comment and the activity row are seen by every reader of the
          // dependent, so they name the blocker only when it is open to all.
          const openToCompany = (await openToCompanyIssueIds(tx, row.companyId, [row.blockerId])).has(row.blockerId);
          const blockerLabel = issueMarkdownLabel({ identifier: row.blockerIdentifier, openToCompany });
          await issuesSvc.addComment(row.dependentId, blockerCancelledCommentBody({ blockerLabel }), {}, {
            authorType: "system",
            presentation: blockerCancelledCommentPresentation("Blocker cancelled"),
          }, tx);
          await logActivity(tx as unknown as Db, {
            companyId: row.companyId, actorType: "system", actorId: ACTOR_ID,
            action: ISSUE_BLOCKER_CANCELLED_NOTICE_ACTION, entityType: "issue", entityId: row.dependentId,
            agentId: wakeAgentId, details: {
              key: row.key, cancelledBlockerIssueId: row.blockerId, cancelledBlockerIdentifier: openToCompany ? row.blockerIdentifier : null,
              cancelledBlockerStatusVersion: row.blockerStatusVersion, blockerIssueIds, wakeAgentId,
              // The agent owner could not be woken at notice time; the sweep wakes it once it can.
              ...(wakeBlock ? { wakeDeferredReason: wakeBlock } : {}),
              ownerKind: row.assigneeAgentId ? "agent" : row.assigneeUserId ? "user" : "unassigned",
            },
          }, publications);
          return true;
        });
        for (const publication of publications) publishActivity(publication);
        if (!posted) continue;
        result.notices += 1;
        if (wakeBlock) {
          // Logged once, at notice time. The agent's resume or reconfiguration
          // notifies this queue, and the next pass wakes it.
          logger.warn({ companyId: row.companyId, dependentId: row.dependentId, cancelledBlockerIssueId: row.blockerId,
            agentId: row.assigneeAgentId, reason: wakeBlock },
          "cancelled blocker wake deferred: the dependent's agent cannot be woken now");
        }
      }

      if (!wakeAgentId) continue;
      const readable = await agentCanReadBlocker(wakeAgentId, row);
      const context: IssueBlockerCancelledWakeContext = {
        cancelledBlockerIssueId: row.blockerId,
        cancelledBlockerIssueIdentifier: readable ? row.blockerIdentifier : null,
        cancelledBlockerIssueTitle: readable ? row.blockerTitle : "A task you cannot read",
        cancelledBlockerStatusVersion: row.blockerStatusVersion,
        blockerIssueIds,
      };
      const wake = await enqueueWakeup(wakeAgentId, {
        source: "automation", triggerDetail: "system", reason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
        payload: { issueId: row.dependentId, cancelledBlockerIssueId: row.blockerId, blockerIssueIds,
          blockerCancelled: context },
        idempotencyKey: row.key,
        requestedByActorType: "system", requestedByActorId: ACTOR_ID,
        contextSnapshot: { issueId: row.dependentId, taskId: row.dependentId, wakeReason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
          source: "issue.blocker_cancelled", blockerCancelled: context },
        // One cancelled blocker per run: coalescing would keep only the last context.
        allowRunCoalescing: false,
        issueStateGuard: { statuses: BLOCKER_CANCELLED_WAKEABLE_STATUSES, assigneeAgentId: wakeAgentId,
          oncePerIdempotencyKey: true },
      });
      if (wake) result.woken += 1;
      else {
        result.deferred += 1;
        logger.warn({ companyId: row.companyId, dependentId: row.dependentId, cancelledBlockerIssueId: row.blockerId,
          agentId: wakeAgentId, reason: "wake_not_admitted", retryInMs: BLOCKER_CANCELLED_WAKE_RETRY_MS },
        "cancelled blocker wake deferred: the wake queue admitted no request");
      }
    } catch (err) {
      // The next pass retries: the notice or the wake row is still missing.
      logger.warn({ err, companyId: row.companyId, dependentId: row.dependentId, cancelledBlockerIssueId: row.blockerId,
        reason: "notify_failed" },
        "failed to notify the owner of an issue whose blocker was cancelled");
      result.failed += 1;
    }
  }
  // A capped pass that changed nothing would only find the same rows again.
  if (result.notices === 0 && result.woken === 0) result.more = false;
  // A deferred wake is tried again without waiting for another write.
  if (result.deferred > 0) result.retryAt = Date.now() + BLOCKER_CANCELLED_WAKE_RETRY_MS;
  return result;
}
