/**
 * Fork (APP-7365): prune obsolete queued `issue_blocker_stalled` and
 * `issue_blocker_cancelled` runs during the blocker-stall sweep.
 *
 * Staleness checks in `claimQueuedRun` run only when a queued run reaches the
 * head of an agent's queue. When a stall resolves, a waiter closes/moves to
 * backlog, or a waiter is reassigned while the exception wake is still queued,
 * cancelling the obsolete run during the sweep prevents stale exception runs
 * from accumulating in the queue and pinning oldest-queued-age alerts.
 */
import { and, asc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import {
  agentWakeupRequests,
  heartbeatRuns,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import {
  ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
  ISSUE_BLOCKER_STALLED_WAKE_REASON,
} from "@paperclipai/shared";
import { parseObject } from "../../adapters/utils.js";
import { queuedCommentIdsFromRunContext } from "../../lib/queued-comment-context.js";
import { extractWakeCommentIds } from "../../modules/run-dispatch/domain/wake-context.js";
import { notifyDeferredWakesForIssue } from "../deferred-execution-notifications.js";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { publishLiveEvent } from "../live-events.js";
import { deliveredQueuedCommentIds } from "../queued-comment-delivery.js";

export const BLOCKER_EXCEPTION_WAKE_REASONS = [
  ISSUE_BLOCKER_STALLED_WAKE_REASON,
  ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
] as const;

export const BLOCKER_STALL_NO_LONGER_ACTIVE_ERROR_CODE = "blocker_stall_no_longer_active";
const NON_ACTIVE_WAITER_STATUSES = new Set(["done", "cancelled", "backlog"]);
const DEFAULT_MAX_PRUNE_RUNS_PER_PASS = 200;

type PruneCursor = { at: string; runId: string };
const pruneCursors = new Map<string, PruneCursor>();

export type PruneErrorCode =
  | typeof BLOCKER_STALL_NO_LONGER_ACTIVE_ERROR_CODE
  | "issue_closed_before_start"
  | "issue_reassigned";

export type VerifyBlockerExceptionWake = (
  db: Db,
  input: {
    companyId: string;
    issueId: string;
    contextSnapshot: Record<string, unknown> | null | undefined;
    requestedByActorType: string | null | undefined;
  },
) => Promise<boolean>;

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function resolveRunIssueId(run: { issueId: string | null; contextSnapshot: unknown }): string | null {
  const context = parseObject(run.contextSnapshot);
  return readNonEmptyString(context.issueId) ?? readNonEmptyString(context.taskId) ?? run.issueId ?? null;
}

/**
 * Companies that currently have at least one queued blocker-stall or
 * blocker-cancelled exception run. Used by the recovery worker so pruning still
 * runs even after a company's last open recovery action resolves.
 */
export async function listCompaniesWithQueuedBlockerExceptionRuns(
  db: Db,
  opts: { companyId?: string; afterCompanyId?: string; limit: number },
): Promise<Array<{ id: string; companyId: string }>> {
  return db
    .selectDistinct({ id: heartbeatRuns.companyId, companyId: heartbeatRuns.companyId })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.status, "queued"),
      inArray(sql<string>`${heartbeatRuns.contextSnapshot}->>'wakeReason'`, [...BLOCKER_EXCEPTION_WAKE_REASONS]),
      opts.companyId ? eq(heartbeatRuns.companyId, opts.companyId) : undefined,
      opts.afterCompanyId ? gt(heartbeatRuns.companyId, opts.afterCompanyId) : undefined,
    ))
    .orderBy(asc(heartbeatRuns.companyId))
    .limit(opts.limit);
}

type PruneDecision = {
  errorCode: PruneErrorCode;
  reason: string;
};

async function runCarriesUndeliveredUserComment(
  tx: Db,
  run: { companyId: string; agentId: string; contextSnapshot: unknown },
  issueId: string | null,
): Promise<boolean> {
  if (!issueId) return false;
  const context = parseObject(run.contextSnapshot);
  const commentIds = [
    ...new Set(
      [
        ...extractWakeCommentIds(context),
        ...queuedCommentIdsFromRunContext(context),
        readNonEmptyString(context.wakeCommentId),
        readNonEmptyString(context.commentId),
      ].filter((id): id is string => Boolean(id)),
    ),
  ];
  if (commentIds.length === 0) return false;
  const personComments = await tx
    .select({ id: issueComments.id })
    .from(issueComments)
    .where(and(
      eq(issueComments.companyId, run.companyId),
      eq(issueComments.issueId, issueId),
      inArray(issueComments.id, commentIds),
      eq(issueComments.authorType, "user"),
      isNull(issueComments.createdByRunId),
      isNull(issueComments.deletedAt),
    ));
  if (personComments.length === 0) return false;
  const delivered = await deliveredQueuedCommentIds(tx, {
    companyId: run.companyId,
    issueId,
    agentId: run.agentId,
    commentIds: personComments.map((comment) => comment.id),
  });
  return personComments.some((comment) => !delivered.has(comment.id));
}

async function cancelObsoleteQueuedBlockerRun(
  db: Db,
  run: {
    id: string;
    companyId: string;
    agentId: string;
    wakeupRequestId: string | null;
  },
  issueId: string | null,
  wakeReason: string | null,
  decision: PruneDecision,
): Promise<boolean> {
  const now = new Date();
  const cancelled = await db.transaction(async (tx) => {
    // Match admission coalescing lock order: wakeup request, then queued run.
    if (run.wakeupRequestId) {
      await tx
        .select({ id: agentWakeupRequests.id })
        .from(agentWakeupRequests)
        .where(and(
          eq(agentWakeupRequests.id, run.wakeupRequestId),
          eq(agentWakeupRequests.companyId, run.companyId),
        ))
        .for("update");
    }
    const [locked] = await tx
      .select()
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.id, run.id),
        eq(heartbeatRuns.companyId, run.companyId),
        eq(heartbeatRuns.status, "queued"),
        isNull(heartbeatRuns.startedAt),
      ))
      .for("update");
    if (!locked) return null;

    const lockedIssueId = resolveRunIssueId(locked);
    if (await runCarriesUndeliveredUserComment(tx as unknown as Db, locked, lockedIssueId)) {
      return null;
    }

    // Re-check issue status/assignee inside the transaction for issue-driven
    // cancellations so a concurrent reopen/reassignment back does not lose its wake.
    if (lockedIssueId && decision.errorCode !== BLOCKER_STALL_NO_LONGER_ACTIVE_ERROR_CODE) {
      const [currentIssue] = await tx
        .select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId })
        .from(issues)
        .where(and(eq(issues.companyId, locked.companyId), eq(issues.id, lockedIssueId)))
        .limit(1);
      if (decision.errorCode === "issue_closed_before_start" && currentIssue && !NON_ACTIVE_WAITER_STATUSES.has(currentIssue.status)) {
        return null;
      }
      if (decision.errorCode === "issue_reassigned" && currentIssue && currentIssue.assigneeAgentId === locked.agentId) {
        return null;
      }
    }

    const [updated] = await tx
      .update(heartbeatRuns)
      .set({
        status: "cancelled",
        finishedAt: now,
        error: decision.reason,
        errorCode: decision.errorCode,
        resultJson: {
          ...parseObject(locked.resultJson),
          stopReason: decision.errorCode,
          effectiveTimeoutSec: 0,
          timeoutConfigured: false,
          timeoutSource: "blocker_stall_sweep",
          timeoutFired: false,
        },
        updatedAt: now,
      })
      .where(and(
        eq(heartbeatRuns.id, locked.id),
        eq(heartbeatRuns.companyId, locked.companyId),
        eq(heartbeatRuns.status, "queued"),
        isNull(heartbeatRuns.startedAt),
      ))
      .returning();
    if (!updated) return null;

    if (updated.wakeupRequestId) {
      await tx
        .update(agentWakeupRequests)
        .set({
          status: "skipped",
          finishedAt: now,
          error: decision.reason,
          updatedAt: now,
        })
        .where(and(
          eq(agentWakeupRequests.id, updated.wakeupRequestId),
          eq(agentWakeupRequests.companyId, updated.companyId),
          inArray(agentWakeupRequests.status, ["queued", "claimed"]),
        ));
    }

    if (lockedIssueId) {
      await tx
        .update(issues)
        .set({
          executionRunId: null,
          executionAgentNameKey: null,
          executionLockedAt: null,
          updatedAt: now,
        })
        .where(and(
          eq(issues.companyId, updated.companyId),
          eq(issues.id, lockedIssueId),
          eq(issues.executionRunId, updated.id),
        ));
      if (decision.errorCode === "issue_reassigned") {
        await notifyDeferredWakesForIssue(tx, { companyId: updated.companyId, issueId: lockedIssueId });
      }
    }

    await appendHeartbeatRunEvent(tx as unknown as Db, {
      companyId: updated.companyId,
      runId: updated.id,
      agentId: updated.agentId,
      eventType: "lifecycle",
      stream: "system",
      level: "warn",
      message: decision.reason,
      payload: {
        issueId: lockedIssueId,
        errorCode: decision.errorCode,
        wakeReason,
      },
    });

    return { run: updated, issueId: lockedIssueId };
  });

  if (!cancelled) return false;

  publishLiveEvent({
    companyId: cancelled.run.companyId,
    type: "heartbeat.run.status",
    payload: {
      runId: cancelled.run.id,
      agentId: cancelled.run.agentId,
      status: cancelled.run.status,
      invocationSource: cancelled.run.invocationSource,
      triggerDetail: cancelled.run.triggerDetail,
      error: cancelled.run.error,
      errorCode: cancelled.run.errorCode,
      startedAt: cancelled.run.startedAt ? new Date(cancelled.run.startedAt).toISOString() : null,
      finishedAt: cancelled.run.finishedAt ? new Date(cancelled.run.finishedAt).toISOString() : null,
      issueId: cancelled.issueId,
    },
  });

  return true;
}

/**
 * Scan a bounded batch of queued `issue_blocker_stalled` /
 * `issue_blocker_cancelled` runs and cancel those that are obsolete (waiter is
 * closed/backlog/reassigned, or the triggering stall/cancelled-blocker cause is
 * no longer active).
 */
export async function pruneObsoleteQueuedBlockerExceptionRuns(
  db: Db,
  verifyExceptionWake: VerifyBlockerExceptionWake,
  opts: { companyId?: string | null; issueId?: string | null; maxRuns?: number } = {},
): Promise<{ scanned: number; cancelled: number; hasMore: boolean }> {
  const maxRuns = Math.max(1, opts.maxRuns ?? DEFAULT_MAX_PRUNE_RUNS_PER_PASS);
  const useCursor = !opts.issueId;
  const cursorKey = opts.companyId ?? "*";
  const after = useCursor ? pruneCursors.get(cursorKey) ?? null : null;

  const candidates = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      issueId: heartbeatRuns.issueId,
      wakeupRequestId: heartbeatRuns.wakeupRequestId,
      contextSnapshot: heartbeatRuns.contextSnapshot,
      cursorAt: sql<string>`to_char(${heartbeatRuns.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.status, "queued"),
      isNull(heartbeatRuns.startedAt),
      inArray(sql<string>`${heartbeatRuns.contextSnapshot}->>'wakeReason'`, [...BLOCKER_EXCEPTION_WAKE_REASONS]),
      opts.companyId ? eq(heartbeatRuns.companyId, opts.companyId) : undefined,
      opts.issueId
        ? or(
            eq(heartbeatRuns.issueId, opts.issueId),
            sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${opts.issueId}`,
            sql`${heartbeatRuns.contextSnapshot}->>'taskId' = ${opts.issueId}`,
            sql`${heartbeatRuns.contextSnapshot}#>>'{blockerStall,stalledIssueId}' = ${opts.issueId}`,
            sql`${heartbeatRuns.contextSnapshot}#>>'{blockerCancelled,cancelledBlockerIssueId}' = ${opts.issueId}`,
          )
        : undefined,
      after
        ? sql`(${heartbeatRuns.createdAt}, ${heartbeatRuns.id}) > (${after.at}::timestamptz, ${after.runId}::uuid)`
        : undefined,
    ))
    .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id))
    .limit(maxRuns);

  const hasMore = useCursor && candidates.length >= maxRuns;
  if (useCursor) {
    if (hasMore) {
      const last = candidates[candidates.length - 1]!;
      pruneCursors.set(cursorKey, { at: last.cursorAt, runId: last.id });
    } else {
      pruneCursors.delete(cursorKey);
    }
  }

  if (candidates.length === 0) {
    return { scanned: 0, cancelled: 0, hasMore: false };
  }

  const issueIdByRun = new Map<string, string | null>();
  const issueIdsByCompany = new Map<string, Set<string>>();
  const wakeIdsByCompany = new Map<string, Set<string>>();
  for (const run of candidates) {
    const resolvedIssueId = resolveRunIssueId(run);
    issueIdByRun.set(run.id, resolvedIssueId);
    if (resolvedIssueId) {
      let set = issueIdsByCompany.get(run.companyId);
      if (!set) {
        set = new Set();
        issueIdsByCompany.set(run.companyId, set);
      }
      set.add(resolvedIssueId);
    }
    if (run.wakeupRequestId) {
      let set = wakeIdsByCompany.get(run.companyId);
      if (!set) {
        set = new Set();
        wakeIdsByCompany.set(run.companyId, set);
      }
      set.add(run.wakeupRequestId);
    }
  }

  const issueByKey = new Map<string, { id: string; status: string; assigneeAgentId: string | null }>();
  for (const [companyId, ids] of issueIdsByCompany) {
    const rows = await db
      .select({ id: issues.id, status: issues.status, assigneeAgentId: issues.assigneeAgentId })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), inArray(issues.id, [...ids])));
    for (const row of rows) issueByKey.set(`${companyId}:${row.id}`, row);
  }

  const actorTypeByWakeKey = new Map<string, string | null>();
  for (const [companyId, ids] of wakeIdsByCompany) {
    const rows = await db
      .select({ id: agentWakeupRequests.id, requestedByActorType: agentWakeupRequests.requestedByActorType })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), inArray(agentWakeupRequests.id, [...ids])));
    for (const row of rows) actorTypeByWakeKey.set(`${companyId}:${row.id}`, row.requestedByActorType ?? null);
  }

  let cancelled = 0;
  for (const run of candidates) {
    const context = parseObject(run.contextSnapshot);
    const wakeReason = readNonEmptyString(context.wakeReason);
    const issueId = issueIdByRun.get(run.id) ?? null;

    let decision: PruneDecision | null = null;
    if (!issueId) {
      decision = {
        errorCode: BLOCKER_STALL_NO_LONGER_ACTIVE_ERROR_CODE,
        reason: "Cancelled queued blocker exception wake because it references no issue.",
      };
    } else {
      const issue = issueByKey.get(`${run.companyId}:${issueId}`) ?? null;
      if (!issue) {
        decision = {
          errorCode: "issue_closed_before_start",
          reason: "Cancelled queued blocker exception wake because the issue no longer exists.",
        };
      } else if (NON_ACTIVE_WAITER_STATUSES.has(issue.status)) {
        decision = {
          errorCode: "issue_closed_before_start",
          reason:
            issue.status === "backlog"
              ? "Cancelled queued blocker exception wake because the issue moved to backlog before start."
              : `Cancelled queued blocker exception wake because the issue was ${issue.status} before start.`,
        };
      } else if (issue.assigneeAgentId !== run.agentId) {
        decision = {
          errorCode: "issue_reassigned",
          reason: "Cancelled queued blocker exception wake because the issue was reassigned before start.",
        };
      } else {
        const requestedByActorType = run.wakeupRequestId
          ? actorTypeByWakeKey.get(`${run.companyId}:${run.wakeupRequestId}`) ?? null
          : null;
        const stillValid = await verifyExceptionWake(db, {
          companyId: run.companyId,
          issueId,
          contextSnapshot: context,
          requestedByActorType,
        });
        if (!stillValid) {
          decision = {
            errorCode: BLOCKER_STALL_NO_LONGER_ACTIVE_ERROR_CODE,
            reason:
              wakeReason === ISSUE_BLOCKER_CANCELLED_WAKE_REASON
                ? "Cancelled queued blocker-cancelled wake because the cancelled blocker condition is no longer active."
                : "Cancelled queued blocker-stall wake because the triggering blocker stall is no longer active.",
          };
        }
      }
    }

    if (!decision) continue;
    if (await cancelObsoleteQueuedBlockerRun(db, run, issueId, wakeReason, decision)) {
      cancelled += 1;
    }
  }

  return { scanned: candidates.length, cancelled, hasMore };
}

/** Test hook: clear per-company pagination cursors. */
export function clearBlockerStallPruneCursors() {
  pruneCursors.clear();
}
