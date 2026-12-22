/**
 * What a cancel does to the open issues the cancelled one blocks
 * (`dependentDisposition` on `PATCH /issues/:id`).
 *
 * Without a disposition a cancel leaves every dependent blocked and the
 * cancelled-blocker sweep (`recovery/blocker-cancelled-wakeups.ts`) tells each
 * owner. A canceller who already knows the answer can say so:
 *
 * - `keep_blocked` is the default and changes nothing.
 * - `repoint` swaps the cancelled blocker for `repointBlockerIssueId` in the
 *   cancel's own transaction (the `replacementIssueId` path, APP-1133).
 * - `clear` drops the cancelled blocker in the cancel's transaction; a
 *   dependent left with only `done` blockers (or none) is then woken as usual.
 * - `cancel_chain` cancels, after the cancel commits, each dependent whose only
 *   open blocker was the cancelled issue.
 *
 * Only dependents the caller may change are touched. The route decides that
 * before the cancel (`planCancelDependentDisposition`), and the transaction
 * re-reads the dependents under lock, so a dependent added in between is left
 * alone. Everything else is reported in the summary as skipped.
 *
 * This file never imports the issues service: the service imports it.
 */
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { issueRelations, issues, type Db } from "@paperclipai/db";
import type { IssueCancelDependentDisposition } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { logActivity, type ActivityPublication } from "./activity-log.js";
import { notifyDeferredExecutionEligibility } from "./deferred-execution-notifications.js";
import {
  blockerCancelledCommentPresentation,
  CLOSED_ISSUE_STATUSES,
  issueMarkdownLabel,
  openToCompanyIssueIds,
} from "./issue-blocker-cancelled.js";
import { notifyIssueGraphRecovery } from "./issue-recovery-notifications.js";
import { lockCompanyBlockingGraph } from "./issue-blocking-cycles.js";
import { notifyIssueAttentionRetentionWork } from "./retention-work-notifications.js";

export const ISSUE_BLOCKER_CLEARED_ACTION = "issue.blocker_cleared";
export const ISSUE_DEPENDENT_DISPOSITION_APPLIED_ACTION = "issue.dependent_disposition_applied";

type IssueRow = typeof issues.$inferSelect;
type Tx = Pick<Db, "select" | "insert" | "delete" | "execute" | "update">;

export type CancelDependentSkipReason =
  /** The caller may not change this dependent. */
  | "not_authorized"
  /** It started blocking on the cancelled issue after the caller's request was checked. */
  | "not_in_plan"
  /** `cancel_chain`: another blocker of it is still open, so it may still be needed. */
  | "other_open_blockers"
  /** `cancel_chain`: a run holds it; cancel it yourself if it is no longer needed. */
  | "active_run"
  /** `cancel_chain`: it waits on a review; the review decides, not the cascade. */
  | "in_review"
  /** `cancel_chain`: the cancel was refused. */
  | "update_rejected"
  /** It closed, or no longer lists the cancelled issue, before the disposition ran. */
  | "no_longer_dependent";

export type CancelDependentDispositionSummary = {
  disposition: IssueCancelDependentDisposition;
  repointBlockerIssueId: string | null;
  affected: Array<{ issueId: string; identifier: string | null; action: "repointed" | "cleared" | "cancelled" }>;
  skipped: Array<{ issueId: string; identifier: string | null; reason: CancelDependentSkipReason }>;
};

export type CancelDependentDispositionPlan = {
  disposition: IssueCancelDependentDisposition;
  repointBlockerIssueId: string | null;
  /** Open dependents the caller may change, as seen when the request was checked. */
  authorizedDependentIssueIds: string[];
  /** Open dependents the caller may not change. */
  unauthorizedDependents: Array<{ id: string; identifier: string | null }>;
  /** Filled in as the disposition runs; returned with the cancelled issue. */
  summary: CancelDependentDispositionSummary;
};

type DispositionRequest = {
  status?: string;
  dependentDisposition?: IssueCancelDependentDisposition;
  repointBlockerIssueId?: string;
  replacementIssueId?: string;
};

/**
 * The request rules that need no database: a disposition needs a move to
 * `cancelled`, `repoint` needs its target and nothing else takes one. Returns
 * the effective disposition, or null when the request names none.
 */
export function validateCancelDependentDispositionRequest(
  body: DispositionRequest,
  existing: { status: string },
): IssueCancelDependentDisposition | null {
  const { dependentDisposition: disposition, repointBlockerIssueId } = body;
  if (disposition === undefined && repointBlockerIssueId === undefined) return null;
  if (body.status !== "cancelled" || existing.status === "cancelled") {
    throw unprocessable('dependentDisposition requires moving the issue to "cancelled"', {
      code: "dependent_disposition_requires_cancel",
    });
  }
  if (repointBlockerIssueId !== undefined && disposition !== "repoint") {
    throw unprocessable('repointBlockerIssueId requires dependentDisposition "repoint"', {
      code: "repoint_blocker_requires_repoint",
    });
  }
  if (disposition === "repoint" && repointBlockerIssueId === undefined) {
    throw unprocessable('dependentDisposition "repoint" requires repointBlockerIssueId', {
      code: "repoint_blocker_required",
    });
  }
  if (body.replacementIssueId !== undefined && (disposition !== "repoint" || body.replacementIssueId !== repointBlockerIssueId)) {
    throw unprocessable("replacementIssueId already re-points every dependent; do not combine it with another dependentDisposition", {
      code: "dependent_disposition_conflicts_with_replacement",
    });
  }
  return disposition ?? "keep_blocked";
}

/** Rows of the open issues `issueId` blocks. */
export async function listOpenDependentRows(db: Pick<Db, "select">, companyId: string, issueId: string): Promise<IssueRow[]> {
  const rows = await db.select({ issue: issues }).from(issueRelations)
    .innerJoin(issues, and(eq(issues.id, issueRelations.relatedIssueId), eq(issues.companyId, issueRelations.companyId)))
    .where(and(
      eq(issueRelations.companyId, companyId),
      eq(issueRelations.type, "blocks"),
      eq(issueRelations.issueId, issueId),
      notInArray(issues.status, [...CLOSED_ISSUE_STATUSES]),
    ))
    .orderBy(issues.id);
  return rows.map(row => row.issue);
}

/**
 * Decide, before the cancel, which dependents the disposition may touch.
 * `canMutate` is the route's own `issue:mutate` decision for the caller.
 */
export async function planCancelDependentDisposition(db: Pick<Db, "select">, input: {
  existing: { id: string; companyId: string };
  disposition: IssueCancelDependentDisposition;
  repointBlockerIssueId: string | null;
  canMutate: (issue: IssueRow) => Promise<boolean>;
}): Promise<CancelDependentDispositionPlan> {
  const plan: CancelDependentDispositionPlan = {
    disposition: input.disposition,
    repointBlockerIssueId: input.repointBlockerIssueId,
    authorizedDependentIssueIds: [],
    unauthorizedDependents: [],
    summary: { disposition: input.disposition, repointBlockerIssueId: input.repointBlockerIssueId, affected: [], skipped: [] },
  };
  if (input.disposition === "keep_blocked") return plan;
  for (const dependent of await listOpenDependentRows(db, input.existing.companyId, input.existing.id)) {
    if (await input.canMutate(dependent)) plan.authorizedDependentIssueIds.push(dependent.id);
    else plan.unauthorizedDependents.push({ id: dependent.id, identifier: dependent.identifier ?? null });
  }
  for (const dependent of plan.unauthorizedDependents) {
    plan.summary.skipped.push({ issueId: dependent.id, identifier: dependent.identifier, reason: "not_authorized" });
  }
  return plan;
}

/** Record the `not_in_plan` dependents of a transaction pass on the summary. */
function skipUnplanned(plan: CancelDependentDispositionPlan, current: Array<{ id: string; identifier: string | null }>) {
  const planned = new Set(plan.authorizedDependentIssueIds);
  const unauthorized = new Set(plan.unauthorizedDependents.map(row => row.id));
  for (const row of current) {
    if (!planned.has(row.id) && !unauthorized.has(row.id)) {
      plan.summary.skipped.push({ issueId: row.id, identifier: row.identifier, reason: "not_in_plan" });
    }
  }
}

export function clearedCommentBody(input: { blockerLabel: string; readyToProceed: boolean }) {
  return [
    `Blocker ${input.blockerLabel} was cancelled, and its canceller removed it from this issue's blockers.`,
    "",
    input.readyToProceed
      ? "No open blockers remain, so its owner is woken as usual."
      : "It still waits on its other blockers; nothing else is needed from the owner.",
  ].join("\n");
}

export function cancelledWithBlockerCommentBody(input: { blockerLabel: string }) {
  return `Cancelled together with its blocker ${input.blockerLabel}, which was its only open blocker. Restore it if the work is still needed.`;
}

type CommentWriter = (issueId: string, body: string, actor: Record<string, never>, options: {
  authorType: "system";
  presentation: ReturnType<typeof blockerCancelledCommentPresentation>;
}, tx?: unknown) => Promise<unknown>;

/**
 * The `clear` half, inside the cancel's transaction: drop the cancelled
 * blocker from each planned open dependent, tell it in a comment and an
 * activity row, and let the graph recovery re-check it.
 */
export async function clearCancelledBlockerFromDependents(tx: Tx, input: {
  cancelled: IssueRow;
  plan: CancelDependentDispositionPlan;
  actor: { agentId: string | null; userId: string | null; runId: string | null };
  publications: ActivityPublication[];
  addComment: CommentWriter;
}) {
  const { cancelled, plan } = input;
  const companyId = cancelled.companyId;
  // Take the shared blocking-graph lock before reading dependents, and hold it
  // through the delete, so cycle repair cannot interleave with clearing edges.
  await lockCompanyBlockingGraph(tx, companyId);
  const current = await listOpenDependentRows(tx, companyId, cancelled.id);
  skipUnplanned(plan, current);
  const planned = new Set(plan.authorizedDependentIssueIds);
  const dependentIds = current.filter(row => planned.has(row.id)).map(row => row.id).sort();
  recordVanished(plan, current);
  if (dependentIds.length === 0) return;
  // Same lock order as `syncBlockedByIssueIds`: sorted issue rows.
  await tx.execute(sql`SELECT ${issues.id} FROM ${issues}
      WHERE ${and(eq(issues.companyId, companyId), inArray(issues.id, dependentIds))}
      ORDER BY ${issues.id} FOR UPDATE`);
  await tx.delete(issueRelations).where(and(
    eq(issueRelations.companyId, companyId),
    eq(issueRelations.type, "blocks"),
    eq(issueRelations.issueId, cancelled.id),
    inArray(issueRelations.relatedIssueId, dependentIds),
  ));
  const remaining = await tx.select({ dependentId: issueRelations.relatedIssueId, blockerId: issueRelations.issueId, status: issues.status })
    .from(issueRelations)
    .innerJoin(issues, and(eq(issues.id, issueRelations.issueId), eq(issues.companyId, issueRelations.companyId)))
    .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks"),
      inArray(issueRelations.relatedIssueId, dependentIds)));
  const open = await openToCompanyIssueIds(tx, companyId, [cancelled.id]);
  const blockerLabel = issueMarkdownLabel({ identifier: cancelled.identifier, openToCompany: open.has(cancelled.id) });
  const byId = new Map(current.map(row => [row.id, row]));
  for (const dependentId of dependentIds) {
    const blockers = remaining.filter(row => row.dependentId === dependentId);
    const readyToProceed = blockers.every(row => row.status === "done");
    await input.addComment(dependentId, clearedCommentBody({ blockerLabel, readyToProceed }), {}, {
      authorType: "system",
      presentation: blockerCancelledCommentPresentation("Blocker cleared"),
    }, tx);
    await logActivity(tx as unknown as Db, {
      companyId,
      actorType: input.actor.agentId ? "agent" : input.actor.userId ? "user" : "system",
      actorId: input.actor.agentId ?? input.actor.userId ?? "issue_service",
      agentId: input.actor.agentId,
      runId: input.actor.runId,
      action: ISSUE_BLOCKER_CLEARED_ACTION,
      entityType: "issue",
      entityId: dependentId,
      details: {
        cancelledBlockerIssueId: cancelled.id,
        cancelledBlockerIdentifier: open.has(cancelled.id) ? cancelled.identifier ?? null : null,
        cancelledBlockerStatusVersion: cancelled.statusVersion,
        blockerIssueIds: blockers.map(row => row.blockerId).sort(),
        dependentDisposition: "clear",
      },
    }, input.publications);
    plan.summary.affected.push({ issueId: dependentId, identifier: byId.get(dependentId)?.identifier ?? null, action: "cleared" });
  }
  await notifyIssueAttentionRetentionWork(tx, { companyId, issueId: cancelled.id });
  for (const dependentId of dependentIds) await notifyIssueGraphRecovery(tx, { companyId, issueId: dependentId });
  await notifyDeferredExecutionEligibility(tx, { companyId });
}

/** Record the `repoint` result on the summary. */
export function recordRepointedDependents(plan: CancelDependentDispositionPlan,
  current: Array<{ id: string; identifier: string | null }>, repointedIssueIds: string[]) {
  skipUnplanned(plan, current);
  recordVanished(plan, current);
  const byId = new Map(current.map(row => [row.id, row]));
  for (const issueId of repointedIssueIds) {
    plan.summary.affected.push({ issueId, identifier: byId.get(issueId)?.identifier ?? null, action: "repointed" });
  }
}

/** A planned dependent that closed or dropped the edge before the disposition ran. */
function recordVanished(plan: CancelDependentDispositionPlan, current: Array<{ id: string }>) {
  const present = new Set(current.map(row => row.id));
  for (const issueId of plan.authorizedDependentIssueIds) {
    if (!present.has(issueId)) plan.summary.skipped.push({ issueId, identifier: null, reason: "no_longer_dependent" });
  }
}

/**
 * The `cancel_chain` half, after the cancel commits: cancel each planned
 * dependent whose only open blocker was the cancelled issue and no run holds.
 * Each dependent is its own update, so one refusal does not undo the others.
 */
export async function cancelChainDependents(db: Db, input: {
  cancelled: IssueRow;
  plan: CancelDependentDispositionPlan;
  actor: { agentId: string | null; userId: string | null; runId: string | null };
  cancelIssue: (issueId: string) => Promise<unknown>;
  addComment: CommentWriter;
}) {
  const { cancelled, plan } = input;
  const companyId = cancelled.companyId;
  const current = await listOpenDependentRows(db, companyId, cancelled.id);
  skipUnplanned(plan, current);
  recordVanished(plan, current);
  const planned = new Set(plan.authorizedDependentIssueIds);
  const candidates = current.filter(row => planned.has(row.id));
  if (candidates.length === 0) return;
  const otherOpenBlockers = new Set((await db.select({ dependentId: issueRelations.relatedIssueId }).from(issueRelations)
    .innerJoin(issues, and(eq(issues.id, issueRelations.issueId), eq(issues.companyId, issueRelations.companyId)))
    .where(and(
      eq(issueRelations.companyId, companyId),
      eq(issueRelations.type, "blocks"),
      inArray(issueRelations.relatedIssueId, candidates.map(row => row.id)),
      sql`${issueRelations.issueId} <> ${cancelled.id}`,
      notInArray(issues.status, [...CLOSED_ISSUE_STATUSES]),
    ))).map(row => row.dependentId));
  const open = await openToCompanyIssueIds(db, companyId, [cancelled.id]);
  const blockerLabel = issueMarkdownLabel({ identifier: cancelled.identifier, openToCompany: open.has(cancelled.id) });
  for (const dependent of candidates) {
    const identifier = dependent.identifier ?? null;
    if (otherOpenBlockers.has(dependent.id)) {
      plan.summary.skipped.push({ issueId: dependent.id, identifier, reason: "other_open_blockers" });
      continue;
    }
    if (dependent.executionRunId || dependent.checkoutRunId) {
      plan.summary.skipped.push({ issueId: dependent.id, identifier, reason: "active_run" });
      continue;
    }
    if (dependent.status === "in_review") {
      plan.summary.skipped.push({ issueId: dependent.id, identifier, reason: "in_review" });
      continue;
    }
    try {
      await input.cancelIssue(dependent.id);
    } catch {
      plan.summary.skipped.push({ issueId: dependent.id, identifier, reason: "update_rejected" });
      continue;
    }
    await input.addComment(dependent.id, cancelledWithBlockerCommentBody({ blockerLabel }), {}, {
      authorType: "system",
      presentation: blockerCancelledCommentPresentation("Cancelled with its blocker"),
    });
    await logActivity(db, {
      companyId,
      actorType: input.actor.agentId ? "agent" : input.actor.userId ? "user" : "system",
      actorId: input.actor.agentId ?? input.actor.userId ?? "issue_service",
      agentId: input.actor.agentId,
      runId: input.actor.runId,
      action: "issue.updated",
      entityType: "issue",
      entityId: dependent.id,
      details: {
        status: "cancelled",
        _previous: { status: dependent.status },
        dependentDisposition: "cancel_chain",
        cancelledBlockerIssueId: cancelled.id,
      },
    });
    plan.summary.affected.push({ issueId: dependent.id, identifier, action: "cancelled" });
  }
}

/** One audit row on the cancelled issue naming what the disposition did. */
export async function logCancelDependentDisposition(db: Db, input: {
  cancelled: IssueRow;
  plan: CancelDependentDispositionPlan;
  actor: { agentId: string | null; userId: string | null; runId: string | null };
}) {
  const { summary } = input.plan;
  await logActivity(db, {
    companyId: input.cancelled.companyId,
    actorType: input.actor.agentId ? "agent" : input.actor.userId ? "user" : "system",
    actorId: input.actor.agentId ?? input.actor.userId ?? "issue_service",
    agentId: input.actor.agentId,
    runId: input.actor.runId,
    action: ISSUE_DEPENDENT_DISPOSITION_APPLIED_ACTION,
    entityType: "issue",
    entityId: input.cancelled.id,
    details: {
      dependentDisposition: summary.disposition,
      repointBlockerIssueId: summary.repointBlockerIssueId,
      affected: summary.affected.map(({ issueId, action }) => ({ issueId, action })),
      skipped: summary.skipped.map(({ issueId, reason }) => ({ issueId, reason })),
    },
  });
}
