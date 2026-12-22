/**
 * A cancelled blocker (APP-1133).
 *
 * Only a `done` blocker resolves a dependent (`issue_blockers_resolved`), and
 * that stays so: cancelled is not done. Before this, nothing told the
 * dependent's owner either, so ten issues waited on cancelled blockers until a
 * weekly review found them. Now a cancel:
 *
 * - re-points every open dependent to `replacementIssueId` in the cancel's own
 *   transaction, when the canceller names one (`repointDependentsOfCancelledIssue`);
 * - otherwise posts one comment on each open dependent and wakes its agent
 *   (`issue_blocker_cancelled`), or shows a user-owned or unassigned dependent
 *   in the Inbox. The sweep lives in `recovery/blocker-cancelled-wakeups.ts`.
 *
 * This file holds only what the issues service needs inside its transaction,
 * so it never imports that service.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { issueRelations, issues, type Db } from "@paperclipai/db";
import { lockCompanyBlockingGraph } from "./issue-blocking-cycles.js";
import { ISSUE_BLOCKER_CANCELLED_WAKE_REASON, type IssueBlockerCancelledWakeContext } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { issueOpenToCompanySqlCondition } from "./authorization.js";

/** Open dependents: anything not finished. */
export const CLOSED_ISSUE_STATUSES = ["done", "cancelled"] as const;

/**
 * One key per dependent, cancelled blocker and cancel. The cancel's
 * `statusVersion` makes a cancel → restore → cancel a new event, while a
 * retried request or a repeated sweep reuses the key.
 */
export function issueBlockerCancelledWakeKey(input: {
  dependentIssueId: string;
  cancelledBlockerIssueId: string;
  cancelledBlockerStatusVersion: number;
}) {
  return [
    ISSUE_BLOCKER_CANCELLED_WAKE_REASON,
    input.dependentIssueId,
    input.cancelledBlockerIssueId,
    String(input.cancelledBlockerStatusVersion),
  ].join(":");
}

/** Activity-log action that records one dependent's notice, keyed as above. */
export const ISSUE_BLOCKER_CANCELLED_NOTICE_ACTION = "issue.blocker_cancelled_notice";
/** Activity-log action for one dependent re-pointed to a replacement. */
export const ISSUE_BLOCKER_REPLACED_ACTION = "issue.blocker_replaced";

export type CancelledBlockerLabelSource = {
  identifier: string | null;
  /** From `openToCompanyIssueIds`: no privacy rule restricts the issue. */
  openToCompany: boolean;
};

/**
 * Which of `issueIds` no privacy rule restricts. A dependent's comment is read
 * by everyone who can read the dependent, and that audience need not be able
 * to read another private issue, even one in the same privacy tree (a grant or
 * assignment on one descendant does not open a sibling). So a comment names
 * only issues open to the whole company.
 */
export async function openToCompanyIssueIds(db: Pick<Db, "select">, companyId: string, issueIds: string[]) {
  const ids = [...new Set(issueIds)];
  if (ids.length === 0) return new Set<string>();
  const rows = await db.select({ id: issues.id }).from(issues).where(and(
    eq(issues.companyId, companyId),
    inArray(issues.id, ids),
    issueOpenToCompanySqlCondition(),
  ));
  return new Set(rows.map((row) => row.id));
}

/** How a dependent's comment names another issue: a restricted one is not named. */
export function issueMarkdownLabel(issue: CancelledBlockerLabelSource) {
  if (!issue.openToCompany) return "a private issue";
  if (!issue.identifier) return "an issue";
  const prefix = /^[A-Z][A-Z0-9]*-\d+$/.test(issue.identifier) ? issue.identifier.split("-")[0] : null;
  return prefix ? `[${issue.identifier}](/${prefix}/issues/${issue.identifier})` : issue.identifier;
}

export function blockerCancelledCommentBody(input: { blockerLabel: string }) {
  return [
    `Blocker ${input.blockerLabel} was cancelled. A cancelled blocker never resolves this issue, so it stays blocked until its owner acts.`,
    "",
    "Owner, choose one:",
    "- Re-point: set `blockedByIssueIds` to the issue that replaces it.",
    "- Clear: remove it from `blockedByIssueIds` if the work is no longer needed first.",
    "- Close: set this issue to `cancelled` or `done` if it is no longer needed. That is allowed while its only open blockers are cancelled ones.",
  ].join("\n");
}

export function blockerReplacedCommentBody(input: { blockerLabel: string; replacementLabel: string; stillBlocked: boolean }) {
  return [
    `Blocker ${input.blockerLabel} was cancelled and replaced by ${input.replacementLabel}. Paperclip re-pointed this issue to ${input.replacementLabel}.`,
    "",
    input.stillBlocked
      ? `It now waits on ${input.replacementLabel} instead; nothing else is needed from the owner.`
      : "No open blockers remain, so its owner is woken as usual.",
  ].join("\n");
}

export const blockerCancelledCommentPresentation = (title: string) => ({
  kind: "system_notice" as const,
  tone: "warning" as const,
  title,
  detailsDefaultOpen: false,
  density: "compact" as const,
});

type Tx = Pick<Db, "select" | "insert" | "delete" | "execute">;

export type RepointedDependent = {
  dependentIssueId: string;
  /** Every blocker the dependent lists after the swap. */
  blockerIssueIds: string[];
};

/**
 * Swap the cancelled issue for `replacementIssueId` on every open dependent.
 * Runs inside the cancel's transaction: a rejected replacement (missing,
 * another company, the issue itself, a dependent itself, or a cycle) throws
 * and the cancel rolls back with it. Uses the rules of `blockedByIssueIds`.
 */
export async function repointDependentsOfCancelledIssue(tx: Tx, input: {
  companyId: string;
  cancelledIssueId: string;
  replacementIssueId: string;
  actor: { agentId?: string | null; userId?: string | null };
  /** Only these dependents (`dependentDisposition: "repoint"`); default every open one. */
  dependentIssueIds?: readonly string[];
}): Promise<RepointedDependent[]> {
  const { companyId, cancelledIssueId, replacementIssueId } = input;
  if (replacementIssueId === cancelledIssueId) {
    throw unprocessable("An issue cannot replace itself");
  }
  // Take the shared blocking-graph lock before reading any edge, and hold it
  // through the writes. A cycle repair holding the exclusive lock may delete
  // `cancelled blocks dependent`; reading dependents first would re-point a
  // dependent the repair has just unblocked.
  await lockCompanyBlockingGraph(tx, companyId);
  const [replacement] = await tx.select({ id: issues.id }).from(issues)
    .where(and(eq(issues.companyId, companyId), eq(issues.id, replacementIssueId)));
  if (!replacement) {
    throw unprocessable("Replacement issue must belong to the same company");
  }
  const dependents = await tx.select({ id: issues.id }).from(issueRelations)
    .innerJoin(issues, and(eq(issues.id, issueRelations.relatedIssueId), eq(issues.companyId, issueRelations.companyId)))
    .where(and(
      eq(issueRelations.companyId, companyId),
      eq(issueRelations.type, "blocks"),
      eq(issueRelations.issueId, cancelledIssueId),
      sql`${issues.status} not in ('done', 'cancelled')`,
    ));
  const only = input.dependentIssueIds ? new Set(input.dependentIssueIds) : null;
  const dependentIds = [...new Set(dependents.map(row => row.id))].filter(id => !only || only.has(id)).sort();
  if (dependentIds.length === 0) return [];
  if (dependentIds.includes(replacementIssueId)) {
    throw unprocessable("Issue cannot be blocked by itself");
  }

  // Then sorted issue rows, the same order as `syncBlockedByIssueIds`.
  const lockedIssueIds = [...new Set([...dependentIds, replacementIssueId])].sort();
  await tx.execute(
    sql`SELECT ${issues.id} FROM ${issues}
        WHERE ${and(eq(issues.companyId, companyId), inArray(issues.id, lockedIssueIds))}
        ORDER BY ${issues.id}
        FOR UPDATE`,
  );

  // The swap adds replacement → dependent and drops cancelled → dependent.
  // It is a cycle when a dependent already reaches the replacement.
  const edges = await tx.select({ from: issueRelations.issueId, to: issueRelations.relatedIssueId })
    .from(issueRelations)
    .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks")));
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.from === cancelledIssueId && dependentIds.includes(edge.to)) continue;
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge.to);
    adjacency.set(edge.from, list);
  }
  for (const dependentId of dependentIds) {
    const queue = [...(adjacency.get(dependentId) ?? [])];
    const visited = new Set<string>([dependentId]);
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current === replacementIssueId) {
        throw unprocessable("Blocking relations cannot contain cycles");
      }
      if (visited.has(current)) continue;
      visited.add(current);
      queue.push(...(adjacency.get(current) ?? []));
    }
  }

  await tx.delete(issueRelations).where(and(
    eq(issueRelations.companyId, companyId),
    eq(issueRelations.type, "blocks"),
    eq(issueRelations.issueId, cancelledIssueId),
    inArray(issueRelations.relatedIssueId, dependentIds),
  ));
  const alreadyBlocked = new Set((await tx.select({ id: issueRelations.relatedIssueId }).from(issueRelations).where(and(
    eq(issueRelations.companyId, companyId),
    eq(issueRelations.type, "blocks"),
    eq(issueRelations.issueId, replacementIssueId),
    inArray(issueRelations.relatedIssueId, dependentIds),
  ))).map(row => row.id));
  const toInsert = dependentIds.filter(id => !alreadyBlocked.has(id));
  if (toInsert.length > 0) {
    await tx.insert(issueRelations).values(toInsert.map(dependentId => ({
      companyId,
      issueId: replacementIssueId,
      relatedIssueId: dependentId,
      type: "blocks" as const,
      createdByAgentId: input.actor.agentId ?? null,
      createdByUserId: input.actor.userId ?? null,
    })));
  }
  const remaining = await tx.select({ dependentId: issueRelations.relatedIssueId, blockerId: issueRelations.issueId })
    .from(issueRelations)
    .where(and(
      eq(issueRelations.companyId, companyId),
      eq(issueRelations.type, "blocks"),
      inArray(issueRelations.relatedIssueId, dependentIds),
    ));
  return dependentIds.map(dependentIssueId => ({
    dependentIssueId,
    blockerIssueIds: remaining.filter(row => row.dependentId === dependentIssueId).map(row => row.blockerId).sort(),
  }));
}

/**
 * Whether a wake's `issue_blocker_cancelled` context is real, so it may run
 * past the dependent's unresolved blockers (the cancelled blocker is one of
 * them). The reason string alone is not trusted: the wake must come from the
 * system, and the named blocker must still be cancelled at the same status
 * version and still block this issue. Anything else falls back to the
 * ordinary dependency gate.
 */
export async function verifyBlockerCancelledWake(db: Pick<Db, "select">, input: {
  companyId: string;
  issueId: string;
  contextSnapshot: Record<string, unknown> | null | undefined;
  requestedByActorType: string | null | undefined;
}): Promise<boolean> {
  const context = input.contextSnapshot;
  // A resource wait replaces the run with a server-created retry that keeps
  // the context but not the wake reason or request.
  const serverRetry = typeof context?.retryOfRunId === "string" && context.retryOfRunId.length > 0;
  if (!context || (context.wakeReason !== ISSUE_BLOCKER_CANCELLED_WAKE_REASON && !serverRetry)) return false;
  if (!serverRetry && input.requestedByActorType !== "system") return false;
  const notice = context.blockerCancelled as Partial<IssueBlockerCancelledWakeContext> | undefined;
  const blockerId = typeof notice?.cancelledBlockerIssueId === "string" ? notice.cancelledBlockerIssueId : null;
  const version = typeof notice?.cancelledBlockerStatusVersion === "number" ? notice.cancelledBlockerStatusVersion : null;
  if (!blockerId || version === null || blockerId === input.issueId) return false;
  const [edge] = await db.select({ status: issues.status, statusVersion: issues.statusVersion })
    .from(issueRelations)
    .innerJoin(issues, and(eq(issues.id, issueRelations.issueId), eq(issues.companyId, issueRelations.companyId)))
    .where(and(
      eq(issueRelations.companyId, input.companyId),
      eq(issueRelations.type, "blocks"),
      eq(issueRelations.issueId, blockerId),
      eq(issueRelations.relatedIssueId, input.issueId),
    )).limit(1);
  return Boolean(edge) && edge!.status === "cancelled" && edge!.statusVersion === version;
}
