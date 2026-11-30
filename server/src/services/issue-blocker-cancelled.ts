/**
 * Tell the owners of open issues blocked by a cancelled issue
 * (`issue_blocker_cancelled`).
 *
 * Only `done` resolves a blocker, so a cancelled blocker never fires
 * `issue_blockers_resolved`: its dependents stayed `blocked` with nobody woken
 * (ten issues were stranded this way on 2026-11-30). When an issue is
 * cancelled, each open issue it directly blocks gets one system comment that
 * names the cancelled blocker, and its assignee agent gets one wake per
 * {dependent, blocker} edge. A user-assigned dependent gets the comment only.
 * The recovery sweep (recovery/cancelled-blocker-auto-wake.ts) catches a
 * cancel this path missed, using the same comment and wake context.
 */
import { and, eq, notInArray, sql } from "drizzle-orm";
import { activityLog, issueComments, issueRelations, issues, type Db } from "@paperclipai/db";
import {
  ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
  type IssueBlockerCancelledWakeContext,
} from "@paperclipai/shared";
import { logActivity } from "./activity-log.js";
import { TERMINAL_BLOCKER_AUTO_WAKE } from "./attention-source-eligibility.js";
import { issueService } from "./issues.js";
import { logger } from "../middleware/logger.js";

export { ISSUE_BLOCKER_CANCELLED_WAKE_REASON };

const NOTICE_SOURCE = "blocker_cancelled_notice";
const CANCEL_COMMENT_MAX_CHARS = 2_000;
const TERMINAL_STATUSES = ["done", "cancelled"];

/**
 * Wakes per edge and dependent fingerprint, counting the cancel-time wake.
 * Same bound as the terminal-blocker auto-wake (APP-761).
 */
export const ISSUE_BLOCKER_CANCELLED_MAX_ATTEMPTS = TERMINAL_BLOCKER_AUTO_WAKE.maxAttempts;

/** One wake per {dependent, blocker} edge when the blocker is cancelled. */
export function issueBlockerCancelledWakeKey(dependentIssueId: string, cancelledBlockerIssueId: string) {
  return `${ISSUE_BLOCKER_CANCELLED_WAKE_REASON}:${dependentIssueId}:${cancelledBlockerIssueId}`;
}

/** The dependent's stall fingerprint: any status change or reassignment starts fresh attempts. */
export function issueBlockerCancelledFingerprint(issue: { status: string; statusVersion: number; assigneeAgentId: string | null }) {
  return `${issue.status}.${issue.statusVersion}.${issue.assigneeAgentId ?? "none"}`;
}

/** Recovery sweep attempt key: edge, dependent fingerprint, attempt. */
export function issueBlockerCancelledRecoveryWakeKey(
  dependentIssueId: string, cancelledBlockerIssueId: string, fingerprint: string, attempt: number,
) {
  return `${issueBlockerCancelledWakeKey(dependentIssueId, cancelledBlockerIssueId)}:${fingerprint}:${attempt}`;
}

function issueLink(issue: { id: string; identifier: string | null }) {
  if (!issue.identifier) return `\`${issue.id}\``;
  const prefix = issue.identifier.split("-")[0] || "PAP";
  return `[${issue.identifier}](/${prefix}/issues/${issue.identifier})`;
}

export function buildIssueBlockerCancelledNotice(input: {
  blocker: { id: string; identifier: string | null; title: string };
  cancelComment?: { id: string } | null;
}) {
  const label = issueLink(input.blocker);
  return [
    `Blocker cancelled: ${label} (${input.blocker.title}) was cancelled and will never resolve, so this issue cannot unblock on its own.`,
    ...(input.cancelComment ? ["", `Cancel note: see the comment on ${label}.`] : []),
    "",
    "Owner, choose one:",
    `- Re-point: replace ${label} in \`blockedByIssueIds\` with the issue that replaces it.`,
    `- Remove: drop ${label} from \`blockedByIssueIds\` if this issue no longer depends on it.`,
    "- Cancel or close this issue if it is no longer needed. Closing is allowed while the only unresolved blockers are cancelled.",
  ].join("\n");
}

type Dependent = {
  id: string; identifier: string | null; companyId: string; status: string; statusVersion: number;
  assigneeAgentId: string | null; assigneeUserId: string | null; conversationAgentId: string | null;
};

const dependentColumns = {
  id: issues.id, identifier: issues.identifier, companyId: issues.companyId, status: issues.status,
  statusVersion: issues.statusVersion, assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId,
  conversationAgentId: issues.conversationAgentId,
};

/** Open, visible issues that `blockerIssueId` directly blocks. */
export async function listOpenDirectDependents(db: Db, companyId: string, blockerIssueId: string): Promise<Dependent[]> {
  return db.select(dependentColumns).from(issueRelations)
    .innerJoin(issues, and(eq(issues.id, issueRelations.relatedIssueId), eq(issues.companyId, issueRelations.companyId)))
    .where(and(
      eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks"),
      eq(issueRelations.issueId, blockerIssueId),
      notInArray(issues.status, TERMINAL_STATUSES), sql`${issues.hiddenAt} is null`,
    ))
    .orderBy(issues.id);
}

/** An agent-owned dependent that takes this wake. Backlog and conversations are not woken. */
export function dependentTakesBlockerCancelledWake(dependent: Dependent): dependent is Dependent & { assigneeAgentId: string } {
  return Boolean(dependent.assigneeAgentId) && !dependent.assigneeUserId && !dependent.conversationAgentId
    && dependent.status !== "backlog";
}

/**
 * Post the "blocker cancelled" system comment on the dependent, once per edge.
 * Returns the comment id, existing or new; null if posting failed.
 */
export async function ensureIssueBlockerCancelledNotice(db: Db, input: {
  companyId: string;
  dependentIssueId: string;
  blocker: { id: string; identifier: string | null; title: string };
  cancelComment?: { id: string } | null;
  actorId: string;
}): Promise<{ commentId: string; created: boolean } | null> {
  try {
    return await db.transaction(async (tx) => {
      const lockKey = `issue-blocker-cancelled-notice:${input.dependentIssueId}:${input.blocker.id}`;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
      const [existing] = await tx.select({ details: activityLog.details }).from(activityLog).where(and(
        eq(activityLog.companyId, input.companyId), eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, input.dependentIssueId), eq(activityLog.action, "issue.comment_added"),
        sql`${activityLog.details}->>'source' = ${NOTICE_SOURCE}`,
        sql`${activityLog.details}->>'cancelledBlockerIssueId' = ${input.blocker.id}`,
      )).limit(1);
      const existingCommentId = existing?.details && typeof existing.details === "object"
        ? (existing.details as Record<string, unknown>).commentId : null;
      if (typeof existingCommentId === "string") {
        const [comment] = await tx.select({ id: issueComments.id }).from(issueComments)
          .where(and(eq(issueComments.companyId, input.companyId), eq(issueComments.id, existingCommentId))).limit(1);
        if (comment) return { commentId: comment.id, created: false };
      }
      const comment = await issueService(tx as unknown as Db).addComment(
        input.dependentIssueId,
        buildIssueBlockerCancelledNotice({ blocker: input.blocker, cancelComment: input.cancelComment }),
        {},
        { authorType: "system" },
        tx,
      );
      await logActivity(tx as unknown as Db, {
        companyId: input.companyId, actorType: "system", actorId: input.actorId, agentId: null,
        action: "issue.comment_added", entityType: "issue", entityId: input.dependentIssueId,
        details: { commentId: comment.id, source: NOTICE_SOURCE, cancelledBlockerIssueId: input.blocker.id,
          ...(input.cancelComment ? { cancelCommentId: input.cancelComment.id } : {}) },
      });
      return { commentId: comment.id, created: true };
    });
  } catch (err) {
    logger.warn({ err, issueId: input.dependentIssueId, cancelledBlockerIssueId: input.blocker.id },
      "failed to post blocker-cancelled notice");
    return null;
  }
}

export type IssueBlockerCancelledWakeup = (agentId: string, input: {
  source: "automation";
  triggerDetail: "system";
  reason: string;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  requestedByActorType: "system" | "user" | "agent";
  requestedByActorId: string | null;
  contextSnapshot: Record<string, unknown>;
  allowRunCoalescing?: boolean;
  issueStateGuard: { statuses: string[]; assigneeAgentId: string; statusVersion: number; oncePerIdempotencyKey: true };
}) => Promise<unknown>;

export function buildIssueBlockerCancelledWake(input: {
  dependent: Dependent & { assigneeAgentId: string };
  context: IssueBlockerCancelledWakeContext;
  idempotencyKey: string;
  requestedByActorType: "system" | "user" | "agent";
  requestedByActorId: string | null;
  fingerprint: string;
}): Parameters<IssueBlockerCancelledWakeup>[1] {
  const { dependent, context } = input;
  return {
    source: "automation",
    triggerDetail: "system",
    reason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
    payload: {
      issueId: dependent.id,
      cancelledBlockerIssueId: context.cancelledBlockerIssueId,
      ...(context.cancelComment ? { cancelCommentId: context.cancelComment.id } : {}),
      ...(context.noticeCommentId ? { commentId: context.noticeCommentId } : {}),
      dependentFingerprint: input.fingerprint,
      blockerCancelled: context,
    },
    idempotencyKey: input.idempotencyKey,
    requestedByActorType: input.requestedByActorType,
    requestedByActorId: input.requestedByActorId,
    contextSnapshot: {
      issueId: dependent.id,
      taskId: dependent.id,
      wakeReason: ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
      source: context.source === "cancel" ? "issue.blocker_cancelled" : "issue.blocker_cancelled_recovery",
      ...(context.noticeCommentId ? { commentId: context.noticeCommentId, wakeCommentId: context.noticeCommentId } : {}),
      blockerCancelled: context,
    },
    allowRunCoalescing: false,
    // The dependent that moved on (closed, re-pointed into another status,
    // reassigned) drops the wake; a second wake for the edge is never admitted.
    issueStateGuard: { statuses: [dependent.status], assigneeAgentId: dependent.assigneeAgentId,
      statusVersion: dependent.statusVersion, oncePerIdempotencyKey: true },
  };
}

/** The cancel comment, truncated, for the wake context. */
async function readCancelComment(db: Db, companyId: string, blockerIssueId: string, commentId: string | null | undefined) {
  if (!commentId) return null;
  const [comment] = await db.select({ id: issueComments.id, body: issueComments.body }).from(issueComments)
    .where(and(eq(issueComments.companyId, companyId), eq(issueComments.id, commentId),
      eq(issueComments.issueId, blockerIssueId))).limit(1);
  if (!comment) return null;
  const body = comment.body.length > CANCEL_COMMENT_MAX_CHARS
    ? `${comment.body.slice(0, CANCEL_COMMENT_MAX_CHARS)}…` : comment.body;
  return { id: comment.id, body };
}

export type NotifyCancelledBlockerResult = {
  dependents: number;
  noticesPosted: number;
  wakesRequested: number;
  failed: number;
};

/**
 * The blocker was just cancelled: comment on each open direct dependent and
 * wake its agent owner once per edge. Safe to call again; both steps are
 * idempotent per edge.
 */
export async function notifyDependentsOfCancelledBlocker(db: Db, enqueueWakeup: IssueBlockerCancelledWakeup, input: {
  companyId: string;
  blockerIssueId: string;
  cancelCommentId?: string | null;
  requestedByActorType: "system" | "user" | "agent";
  requestedByActorId: string | null;
}): Promise<NotifyCancelledBlockerResult> {
  const result: NotifyCancelledBlockerResult = { dependents: 0, noticesPosted: 0, wakesRequested: 0, failed: 0 };
  const [blocker] = await db.select({ id: issues.id, identifier: issues.identifier, title: issues.title, status: issues.status })
    .from(issues).where(and(eq(issues.companyId, input.companyId), eq(issues.id, input.blockerIssueId)));
  if (!blocker || blocker.status !== "cancelled") return result;
  const dependents = await listOpenDirectDependents(db, input.companyId, blocker.id);
  result.dependents = dependents.length;
  if (dependents.length === 0) return result;
  const cancelComment = await readCancelComment(db, input.companyId, blocker.id, input.cancelCommentId);

  for (const dependent of dependents) {
    const notice = await ensureIssueBlockerCancelledNotice(db, {
      companyId: input.companyId, dependentIssueId: dependent.id, blocker, cancelComment,
      actorId: "issue_blocker_cancelled",
    });
    if (notice?.created) result.noticesPosted += 1;
    if (!notice) result.failed += 1;
    if (!dependentTakesBlockerCancelledWake(dependent)) continue;
    const fingerprint = issueBlockerCancelledFingerprint(dependent);
    const context: IssueBlockerCancelledWakeContext = {
      dependentIssueId: dependent.id,
      dependentIssueIdentifier: dependent.identifier,
      cancelledBlockerIssueId: blocker.id,
      cancelledBlockerIdentifier: blocker.identifier,
      cancelledBlockerTitle: blocker.title,
      cancelComment,
      noticeCommentId: notice?.commentId ?? null,
      visitedBlockedIssue: null,
      source: "cancel",
      attempt: 1,
      maxAttempts: ISSUE_BLOCKER_CANCELLED_MAX_ATTEMPTS,
    };
    try {
      await enqueueWakeup(dependent.assigneeAgentId, buildIssueBlockerCancelledWake({
        dependent, context, fingerprint,
        idempotencyKey: issueBlockerCancelledWakeKey(dependent.id, blocker.id),
        requestedByActorType: input.requestedByActorType, requestedByActorId: input.requestedByActorId,
      }));
      result.wakesRequested += 1;
    } catch (err) {
      result.failed += 1;
      logger.warn({ err, issueId: dependent.id, agentId: dependent.assigneeAgentId, cancelledBlockerIssueId: blocker.id },
        "failed to wake owner of issue blocked by cancelled issue");
    }
  }
  if (result.dependents > 0) {
    await logActivity(db, {
      companyId: input.companyId, actorType: "system", actorId: "issue_blocker_cancelled", agentId: null,
      action: "issue.blocker_cancelled_dependents_notified", entityType: "issue", entityId: blocker.id,
      details: { dependents: result.dependents, noticesPosted: result.noticesPosted,
        wakesRequested: result.wakesRequested, failed: result.failed },
    }).catch((err) => logger.warn({ err, issueId: blocker.id }, "failed to log blocker-cancelled notification"));
  }
  return result;
}
