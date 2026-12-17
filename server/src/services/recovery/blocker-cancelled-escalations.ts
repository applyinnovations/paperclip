/**
 * Escalate a cancelled blocker that nobody acted on for a day
 * (`issue.blocker_cancelled_escalated`).
 *
 * `blocker-cancelled-wakeups.ts` tells the owner of each open dependent once
 * per cancel. When the dependent still lists the cancelled blocker a day
 * later, the owner either never got the wake (it kept failing or deferring)
 * or got it and did nothing. Then, once per dependent, blocker and cancel
 * (the notice's key):
 *
 * - the owner agent's manager (`agents.reportsTo`), or else the company's CTO
 *   agent, is woken on the dependent with the same `issue_blocker_cancelled`
 *   context plus who owns it, so the wake runs past the cancelled blocker
 *   (`verifyBlockerCancelledWake`) and the manager can re-point, clear or
 *   close it. A target must take wakes and be able to read the dependent;
 * - with no such agent the board is the last resort: the comment and the
 *   activity row record it, and the issue's Inbox entry stays as it is.
 *
 * A system comment on the dependent and the activity row record each
 * escalation; the row is the idempotency record, written under an advisory
 * lock on the key, and the wake is admitted once per key under the issue lock.
 * A failed wake writes no row, so the next pass retries it.
 */
import { and, asc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { activityLog, agents, issueRelations, issues, type Db } from "@paperclipai/db";
import { ISSUE_BLOCKER_CANCELLED_WAKE_REASON, type IssueBlockerCancelledWakeContext } from "@paperclipai/shared";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { authorizationService } from "../authorization.js";
import { parseHeartbeatPolicy } from "../heartbeat/timer-policy.js";
import {
  blockerCancelledCommentPresentation,
  ISSUE_BLOCKER_CANCELLED_NOTICE_ACTION,
  issueMarkdownLabel,
  openToCompanyIssueIds,
} from "../issue-blocker-cancelled.js";
import { issueService } from "../issues.js";
import { logger } from "../../middleware/logger.js";

export const ISSUE_BLOCKER_CANCELLED_ESCALATED_ACTION = "issue.blocker_cancelled_escalated";
/** How long a cancelled blocker may sit on an open dependent after the notice. */
export const BLOCKER_CANCELLED_ESCALATION_AFTER_MS = 24 * 60 * 60_000;
/** Dependents a manager may be woken on: not parked in the backlog by the board. */
const ESCALATABLE_STATUSES = ["todo", "in_progress", "in_review", "blocked"];
const NON_INVOKABLE_AGENT_STATUSES = ["paused", "terminated", "pending_approval"];
const MAX_ESCALATIONS_PER_PASS = 100;
const ACTOR_ID = "issue-blocker-cancelled-escalation";

export type BlockerCancelledEscalationWakeup = (agentId: string, input: {
  source: "automation";
  triggerDetail: "system";
  reason: string;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  requestedByActorType: "system";
  requestedByActorId: string;
  contextSnapshot: Record<string, unknown>;
  allowRunCoalescing: false;
  // The dependent's owner as the decision saw it; null for a user-owned one.
  issueStateGuard: { statuses: string[]; assigneeAgentId: string | null; oncePerIdempotencyKey: true };
}) => Promise<unknown>;

export function blockerCancelledEscalationWakeKey(noticeKey: string) {
  return `escalation:${noticeKey}`;
}

export function blockerCancelledEscalationCommentBody(input: { blockerLabel: string; targetLabel: string | null }) {
  return [
    `Blocker ${input.blockerLabel} was cancelled more than a day ago and this issue still waits on it.`,
    "",
    input.targetLabel
      ? `Paperclip asked ${input.targetLabel} to decide: re-point it to the work that replaces it, clear it, or close this issue.`
      : "No manager or CTO agent can take this, so it is left to the board: re-point it to the work that replaces it, clear it, or close this issue.",
  ].join("\n");
}

const blocker = alias(issues, "cancelled_blocker");

function noticeKeySql() {
  return sql<string>`${ISSUE_BLOCKER_CANCELLED_WAKE_REASON} || ':' || ${issues.id}::text || ':' || ${blocker.id}::text || ':' || ${blocker.statusVersion}::text`;
}

/** Open dependents whose cancelled-blocker notice is a day old with no escalation yet. */
async function readDue(db: Db, opts: { companyId?: string | null }, now: number, limit: number) {
  const key = noticeKeySql();
  const notices = sql`from ${activityLog} notice where notice.company_id = ${issueRelations.companyId}
    and notice.entity_type = 'issue' and notice.entity_id = ${issues.id}::text
    and notice.action = ${ISSUE_BLOCKER_CANCELLED_NOTICE_ACTION} and notice.details->>'key' = ${key}`;
  const escalated = sql`select 1 from ${activityLog} esc where esc.company_id = ${issueRelations.companyId}
    and esc.entity_type = 'issue' and esc.entity_id = ${issues.id}::text
    and esc.action = ${ISSUE_BLOCKER_CANCELLED_ESCALATED_ACTION} and esc.details->>'key' = ${key}`;
  const cutoff = new Date(now - BLOCKER_CANCELLED_ESCALATION_AFTER_MS).toISOString();
  return db.select({
    companyId: issueRelations.companyId,
    key,
    noticedAt: sql<string>`(select min(notice.created_at) ${notices})`,
    blockerId: blocker.id, blockerIdentifier: blocker.identifier, blockerTitle: blocker.title,
    blockerStatus: blocker.status, blockerStatusVersion: blocker.statusVersion, blockerProjectId: blocker.projectId,
    blockerParentId: blocker.parentId, blockerAssigneeAgentId: blocker.assigneeAgentId,
    blockerAssigneeUserId: blocker.assigneeUserId,
    dependentId: issues.id, dependentStatus: issues.status, dependentProjectId: issues.projectId,
    dependentParentId: issues.parentId, assigneeAgentId: issues.assigneeAgentId,
    assigneeUserId: issues.assigneeUserId, responsibleUserId: issues.responsibleUserId,
  }).from(issueRelations)
    .innerJoin(blocker, and(eq(blocker.id, issueRelations.issueId), eq(blocker.companyId, issueRelations.companyId)))
    .innerJoin(issues, and(eq(issues.id, issueRelations.relatedIssueId), eq(issues.companyId, issueRelations.companyId)))
    .where(and(
      opts.companyId ? eq(issueRelations.companyId, opts.companyId) : undefined,
      eq(issueRelations.type, "blocks"),
      eq(blocker.status, "cancelled"),
      inArray(issues.status, ESCALATABLE_STATUSES),
      isNull(issues.hiddenAt),
      sql`exists (select 1 ${notices} and notice.created_at <= ${cutoff}::timestamptz)`,
      sql`not exists (${escalated})`,
    ))
    .orderBy(issueRelations.id)
    .limit(limit);
}

type DueRow = Awaited<ReturnType<typeof readDue>>[number];
type Target = { kind: "manager" | "cto"; agentId: string; name: string };

export async function escalateUnactionedCancelledBlockers(db: Db, enqueueWakeup: BlockerCancelledEscalationWakeup,
  opts: { companyId?: string | null; maxEscalations?: number; now?: number } = {}) {
  const result = { escalated: 0, toBoard: 0, failed: 0, more: false };
  const max = opts.maxEscalations ?? MAX_ESCALATIONS_PER_PASS;
  const now = opts.now ?? Date.now();
  const due = await readDue(db, opts, now, max);
  result.more = due.length >= max;
  if (due.length === 0) return result;
  const issuesSvc = issueService(db);
  const access = authorizationService(db);
  const agentRows = new Map<string, typeof agents.$inferSelect | null>();
  const agentRow = async (companyId: string, agentId: string) => {
    if (!agentRows.has(agentId)) {
      const [row] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
      agentRows.set(agentId, row ?? null);
    }
    return agentRows.get(agentId) ?? null;
  };
  const ctoIds = new Map<string, string[]>();
  const ctoAgentIds = async (companyId: string) => {
    if (!ctoIds.has(companyId)) {
      ctoIds.set(companyId, (await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId),
        eq(agents.role, "cto"), notInArray(agents.status, NON_INVOKABLE_AGENT_STATUSES))).orderBy(asc(agents.createdAt), asc(agents.id)))
        .map(row => row.id));
    }
    return ctoIds.get(companyId)!;
  };
  const canRead = async (agentId: string, row: DueRow, issue: "dependent" | "blocker") => (await access.decide({
    actor: { type: "agent", agentId, companyId: row.companyId, onBehalfOfUserId: row.responsibleUserId },
    action: "issue:read",
    resource: issue === "dependent"
      ? { type: "issue", companyId: row.companyId, issueId: row.dependentId, projectId: row.dependentProjectId,
        parentIssueId: row.dependentParentId, assigneeAgentId: row.assigneeAgentId, assigneeUserId: row.assigneeUserId,
        status: row.dependentStatus }
      : { type: "issue", companyId: row.companyId, issueId: row.blockerId, projectId: row.blockerProjectId,
        parentIssueId: row.blockerParentId, assigneeAgentId: row.blockerAssigneeAgentId,
        assigneeUserId: row.blockerAssigneeUserId, status: row.blockerStatus },
  })).allowed;
  const usable = async (row: DueRow, agentId: string | null | undefined) => {
    if (!agentId || agentId === row.assigneeAgentId) return null;
    const agent = await agentRow(row.companyId, agentId);
    if (!agent || NON_INVOKABLE_AGENT_STATUSES.includes(agent.status) || !parseHeartbeatPolicy(agent).wakeOnDemand) return null;
    return (await canRead(agentId, row, "dependent")) ? agent : null;
  };
  const pickTarget = async (row: DueRow): Promise<Target | null> => {
    const owner = row.assigneeAgentId ? await agentRow(row.companyId, row.assigneeAgentId) : null;
    const manager = await usable(row, owner?.reportsTo);
    if (manager) return { kind: "manager", agentId: manager.id, name: manager.name };
    for (const ctoId of await ctoAgentIds(row.companyId)) {
      const cto = await usable(row, ctoId);
      if (cto) return { kind: "cto", agentId: cto.id, name: cto.name };
    }
    return null;
  };

  for (const row of due) {
    try {
      const target = await pickTarget(row);
      let wakeQueued = false;
      if (target) {
        const blockerIssueIds = (await db.select({ id: issueRelations.issueId }).from(issueRelations).where(and(
          eq(issueRelations.companyId, row.companyId), eq(issueRelations.type, "blocks"),
          eq(issueRelations.relatedIssueId, row.dependentId)))).map(edge => edge.id).sort();
        const readable = await canRead(target.agentId, row, "blocker");
        const owner = row.assigneeAgentId ? await agentRow(row.companyId, row.assigneeAgentId) : null;
        const context: IssueBlockerCancelledWakeContext = {
          cancelledBlockerIssueId: row.blockerId,
          cancelledBlockerIssueIdentifier: readable ? row.blockerIdentifier : null,
          cancelledBlockerIssueTitle: readable ? row.blockerTitle : "A task you cannot read",
          cancelledBlockerStatusVersion: row.blockerStatusVersion,
          blockerIssueIds,
          escalation: {
            ownerAgentId: row.assigneeAgentId,
            ownerAgentName: owner?.name ?? null,
            ownerUserId: row.assigneeUserId,
            noticedAt: new Date(row.noticedAt).toISOString(),
            target: target.kind,
          },
        };
        const wake = await enqueueWakeup(target.agentId, {
          source: "automation", triggerDetail: "system", reason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
          payload: { issueId: row.dependentId, cancelledBlockerIssueId: row.blockerId, blockerIssueIds,
            blockerCancelled: context },
          idempotencyKey: blockerCancelledEscalationWakeKey(row.key),
          requestedByActorType: "system", requestedByActorId: ACTOR_ID,
          contextSnapshot: { issueId: row.dependentId, taskId: row.dependentId, wakeReason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
            source: "issue.blocker_cancelled_escalation", blockerCancelled: context },
          allowRunCoalescing: false,
          issueStateGuard: { statuses: ESCALATABLE_STATUSES, assigneeAgentId: row.assigneeAgentId,
            oncePerIdempotencyKey: true },
        });
        wakeQueued = Boolean(wake);
      }

      const publications: ActivityPublication[] = [];
      const recorded = await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${blockerCancelledEscalationWakeKey(row.key)}, 0))`);
        const [already] = await tx.select({ id: activityLog.id }).from(activityLog).where(and(
          eq(activityLog.companyId, row.companyId), eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, row.dependentId), eq(activityLog.action, ISSUE_BLOCKER_CANCELLED_ESCALATED_ACTION),
          sql`${activityLog.details}->>'key' = ${row.key}`)).limit(1);
        if (already) return false;
        const openToCompany = (await openToCompanyIssueIds(tx, row.companyId, [row.blockerId])).has(row.blockerId);
        const blockerLabel = issueMarkdownLabel({ identifier: row.blockerIdentifier, openToCompany });
        const targetLabel = target ? `${target.kind === "manager" ? "the owner's manager" : "the CTO"} ${target.name}` : null;
        await issuesSvc.addComment(row.dependentId, blockerCancelledEscalationCommentBody({ blockerLabel, targetLabel }), {}, {
          authorType: "system",
          presentation: blockerCancelledCommentPresentation("Cancelled blocker escalated"),
        }, tx);
        await logActivity(tx as unknown as Db, {
          companyId: row.companyId, actorType: "system", actorId: ACTOR_ID,
          action: ISSUE_BLOCKER_CANCELLED_ESCALATED_ACTION, entityType: "issue", entityId: row.dependentId,
          agentId: target?.agentId ?? null,
          details: {
            key: row.key, cancelledBlockerIssueId: row.blockerId,
            cancelledBlockerIdentifier: openToCompany ? row.blockerIdentifier : null,
            cancelledBlockerStatusVersion: row.blockerStatusVersion,
            noticedAt: new Date(row.noticedAt).toISOString(),
            target: target?.kind ?? "board", targetAgentId: target?.agentId ?? null, wakeQueued,
            ownerKind: row.assigneeAgentId ? "agent" : row.assigneeUserId ? "user" : "unassigned",
          },
        }, publications);
        return true;
      });
      for (const publication of publications) publishActivity(publication);
      if (!recorded) continue;
      result.escalated += 1;
      if (!target) result.toBoard += 1;
    } catch (err) {
      // No escalation row was written: the next pass retries.
      logger.warn({ err, companyId: row.companyId, issueId: row.dependentId, cancelledBlockerIssueId: row.blockerId },
        "failed to escalate an issue whose cancelled blocker was left unresolved");
      result.failed += 1;
    }
  }
  return result;
}
