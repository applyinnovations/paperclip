import { notifyToolReviewChange } from "./tool-review-work-notifications.js";
import { writeApprovalChange } from "./approval-work-notifications.js";
import { approvalResolutionRecords, resolvableApprovalStatuses as resolvableStatuses } from "../lib/approval-records.js";
import { notifyHireApproved } from "./hire-hook.js";

import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { approvalComments, approvals, issueApprovals, issues } from "@paperclipai/db";
import type { IssuePriority } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { isUuidShaped } from "../lib/uuid-shape.js";
import { redactCurrentUserText } from "../log-redaction.js";
import { createAgentLifecycle } from "./agent-lifecycle.js";
import {
  assertCanResolveRecordReviewBoardApproval,
  syncRecordReviewFromBoardApproval,
} from "./coordination/reviews.js";

import { decisionPrioritizationService } from "./decision-prioritization.js";
import { instanceSettingsService } from "./instance-settings.js";

const VALID_ISSUE_PRIORITIES = new Set<IssuePriority>(["critical", "high", "medium", "low"]);
const PENDING_APPROVAL_STATUSES = new Set<string>(["pending", "revision_requested"]);

export function approvalIssuePriorityRank(priority: string | null | undefined): number {
  switch (priority) {
    case "critical": return 0;
    case "high": return 1;
    case "medium": return 2;
    case "low": return 3;
    default: return 4;
  }
}

export function isPendingApprovalStatus(status: string | null | undefined): boolean {
  return Boolean(status && PENDING_APPROVAL_STATUSES.has(status));
}

function normalizeIssuePriority(value: unknown): IssuePriority | null {
  return typeof value === "string" && VALID_ISSUE_PRIORITIES.has(value as IssuePriority)
    ? (value as IssuePriority)
    : null;
}

export function resolveApprovalEffectivePriority(approval: {
  linkedIssuePriority?: string | null;
  payload?: Record<string, unknown> | null;
}): IssuePriority | null {
  return normalizeIssuePriority(approval.linkedIssuePriority)
    ?? normalizeIssuePriority(approval.payload?.priority);
}

function toTimestampMs(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

export function comparePendingApprovals<T extends {
  id: string;
  createdAt: Date | string;
  linkedIssuePriority?: string | null;
  payload?: Record<string, unknown> | null;
}>(left: T, right: T): number {
  const priorityDiff =
    approvalIssuePriorityRank(resolveApprovalEffectivePriority(left))
    - approvalIssuePriorityRank(resolveApprovalEffectivePriority(right));
  if (priorityDiff !== 0) return priorityDiff;
  const createdDiff = toTimestampMs(left.createdAt) - toTimestampMs(right.createdAt);
  if (createdDiff !== 0) return createdDiff;
  return left.id.localeCompare(right.id);
}

export function compareResolvedApprovals<T extends {
  id: string;
  createdAt: Date | string;
  updatedAt?: Date | string | null;
}>(left: T, right: T): number {
  const updatedDiff = toTimestampMs(right.updatedAt) - toTimestampMs(left.updatedAt);
  if (updatedDiff !== 0) return updatedDiff;
  const createdDiff = toTimestampMs(right.createdAt) - toTimestampMs(left.createdAt);
  if (createdDiff !== 0) return createdDiff;
  return left.id.localeCompare(right.id);
}

/**
 * Orders approvals for listing:
 * - Pending / revision-requested approvals sort by highest linked issue severity
 *   first (`critical` -> `high` -> `medium` -> `low` -> unlinked), then oldest
 *   waiting first within the same severity.
 * - Resolved approvals sort newest-first.
 * - Mixed lists (no `status` filter) place pending approvals ahead of resolved ones.
 */
export function sortApprovalsForList<T extends {
  id: string;
  status: string;
  createdAt: Date | string;
  updatedAt?: Date | string | null;
  linkedIssuePriority?: string | null;
  payload?: Record<string, unknown> | null;
}>(items: readonly T[], status?: string): T[] {
  if (status && isPendingApprovalStatus(status)) {
    return [...items].sort(comparePendingApprovals);
  }
  if (status && !isPendingApprovalStatus(status)) {
    return [...items].sort(compareResolvedApprovals);
  }
  return [...items].sort((left, right) => {
    const leftPending = isPendingApprovalStatus(left.status);
    const rightPending = isPendingApprovalStatus(right.status);
    if (leftPending !== rightPending) return leftPending ? -1 : 1;
    return leftPending
      ? comparePendingApprovals(left, right)
      : compareResolvedApprovals(left, right);
  });
}

export async function attachLinkedIssuePriorities<T extends {
  id: string;
  payload?: Record<string, unknown> | null;
}>(
  db: Db,
  companyId: string,
  rows: T[],
): Promise<Array<T & { linkedIssuePriority?: IssuePriority | null }>> {
  if (rows.length === 0) return [];
  const approvalIds = rows.map((row) => row.id);
  const links = await db
    .select({
      approvalId: issueApprovals.approvalId,
      priority: issues.priority,
    })
    .from(issueApprovals)
    .innerJoin(issues, eq(issueApprovals.issueId, issues.id))
    .where(and(eq(issueApprovals.companyId, companyId), inArray(issueApprovals.approvalId, approvalIds)));

  const highestByApprovalId = new Map<string, IssuePriority>();
  for (const link of links) {
    const candidate = normalizeIssuePriority(link.priority);
    if (!candidate) continue;
    const existing = highestByApprovalId.get(link.approvalId);
    if (!existing || approvalIssuePriorityRank(candidate) < approvalIssuePriorityRank(existing)) {
      highestByApprovalId.set(link.approvalId, candidate);
    }
  }

  return rows.map((row) => ({
    ...row,
    linkedIssuePriority: highestByApprovalId.get(row.id) ?? normalizeIssuePriority(row.payload?.priority),
  }));
}

export function approvalRecords(db: Db) {
  const instanceSettings = instanceSettingsService(db);
  const { getExistingApproval, resolveApproval } = approvalResolutionRecords(db);

  function redactApprovalComment<T extends { body: string }>(comment: T, censorUsernameInLogs: boolean): T {
    return {
      ...comment,
      body: redactCurrentUserText(comment.body, { enabled: censorUsernameInLogs }),
    };
  }

  return {
    getExistingApproval, resolveApproval,
    list: async (companyId: string, status?: string, readCondition?: SQL<boolean>) => {
      const conditions = [eq(approvals.companyId, companyId)];
      if (status) conditions.push(eq(approvals.status, status));
      if (readCondition) conditions.push(readCondition);
      const rows = await db.select().from(approvals).where(and(...conditions));
      const enriched = await attachLinkedIssuePriorities(db, companyId, rows);
      return sortApprovalsForList(enriched, status);
    },

    getById: async (id: string) => {
      if (!isUuidShaped(id)) return null;
      return db
        .select()
        .from(approvals)
        .where(eq(approvals.id, id))
        .then((rows) => rows[0] ?? null);
    },

    findOpenHireApprovalForAgent: async (companyId: string, agentId: string) => {
      const rows = await db
        .select()
        .from(approvals)
        .where(
          and(
            eq(approvals.companyId, companyId),
            eq(approvals.type, "hire_agent"),
            inArray(approvals.status, resolvableStatuses),
            sql`${approvals.payload} ->> 'agentId' = ${agentId}`,
          ),
        );
      return rows[0] ?? null;
    },

    create: (companyId: string, data: Omit<typeof approvals.$inferInsert, "companyId">) =>
      writeApprovalChange(db, companyId, tx => tx
        .insert(approvals)
        .values({ ...data, companyId })
        .returning()
        .then((rows) => rows[0])),

    // Cancel an open (pending/revision_requested) approval without a board
    // decision — e.g. when its paired agent is terminated during duplicate
    // cleanup, or when a person withdraws it as out of date (PAP-749). It is
    // never an approval. Idempotent: a no-op (null) on already-resolved approvals.
    cancel: async (id: string, reason?: string | null, options: { cancelledByUserId?: string | null } = {}) => {
      const now = new Date();
      const [existing] = await db.select({ companyId: approvals.companyId }).from(approvals).where(eq(approvals.id, id));
      if (!existing) return null;
      const updated = await writeApprovalChange(db, existing.companyId, async tx => {
        await notifyToolReviewChange(tx, existing.companyId);
        return tx.update(approvals)
        .set({
          status: "cancelled",
          decisionNote: reason ?? null,
          ...(options.cancelledByUserId ? { decidedByUserId: options.cancelledByUserId } : {}),
          decidedAt: now,
          updatedAt: now,
        })
        .where(and(eq(approvals.id, id), inArray(approvals.status, resolvableStatuses)))
        .returning()
        .then((rows) => rows[0] ?? null);
      }, { approvalId: id });
      return updated;
    },

    requestRevision: async (id: string, decidedByUserId: string, decisionNote?: string | null) => {
      const existing = await getExistingApproval(id);
      if (existing.status !== "pending") {
        throw unprocessable("Only pending approvals can request revision");
      }
      if (existing.payload?.kind === "record_requirement_review") {
        await assertCanResolveRecordReviewBoardApproval({
          db,
          approvalId: id,
          userId: decidedByUserId,
        });
      }

      const now = new Date();
      const updated = await writeApprovalChange(db, existing.companyId, tx => tx
        .update(approvals)
        .set({
          status: "revision_requested",
          decidedByUserId,
          decisionNote: decisionNote ?? null,
          decidedAt: now,
          updatedAt: now,
        })
        .where(eq(approvals.id, id))
        .returning()
        .then((rows) => rows[0]), { approvalId: id });
      if (existing.payload?.kind === "record_requirement_review") {
        await syncRecordReviewFromBoardApproval({
          db,
          approvalId: id,
          status: "revision_requested",
          userId: decidedByUserId,
          note: decisionNote ?? null,
        });
      }
      return updated;
    },

    resubmit: async (id: string, payload?: Record<string, unknown>) => {
      const existing = await getExistingApproval(id);
      if (existing.status !== "revision_requested") {
        throw unprocessable("Only revision requested approvals can be resubmitted");
      }

      const now = new Date();
      return writeApprovalChange(db, existing.companyId, tx => tx
        .update(approvals)
        .set({
          status: "pending",
          payload: payload ?? existing.payload,
          decisionNote: null,
          decidedByUserId: null,
          decidedAt: null,
          updatedAt: now,
        })
        .where(eq(approvals.id, id))
        .returning()
        .then((rows) => rows[0]), { approvalId: id });
    },

    listComments: async (approvalId: string, options?: { companyId?: string }) => {
      const companyId = options?.companyId ?? (await getExistingApproval(approvalId)).companyId;
      const [{ censorUsernameInLogs }, comments] = await Promise.all([
        instanceSettings.getGeneral(),
        db
          .select()
          .from(approvalComments)
          .where(
            and(
              eq(approvalComments.approvalId, approvalId),
              eq(approvalComments.companyId, companyId),
            ),
          )
          .orderBy(asc(approvalComments.createdAt)),
      ]);
      return comments.map((comment) => redactApprovalComment(comment, censorUsernameInLogs));
    },

    addComment: async (
      approvalId: string,
      body: string,
      actor: { agentId?: string; userId?: string },
    ) => {
      const existing = await getExistingApproval(approvalId);
      const currentUserRedactionOptions = {
        enabled: (await instanceSettings.getGeneral()).censorUsernameInLogs,
      };
      const redactedBody = redactCurrentUserText(body, currentUserRedactionOptions);
      return db
        .insert(approvalComments)
        .values({
          companyId: existing.companyId,
          approvalId,
          authorAgentId: actor.agentId ?? null,
          authorUserId: actor.userId ?? null,
          body: redactedBody,
        })
        .returning()
        .then((rows) => redactApprovalComment(rows[0], currentUserRedactionOptions.enabled));
    },
  };
}

export function approvalService(db: Db) {
  const { getExistingApproval, resolveApproval, ...records } = approvalRecords(db);
  async function reconcileApprovedBuiltInAgent(companyId: string, payload: Record<string, unknown>, database: Db) {
    const sourceBuiltInAgentKey = typeof payload.sourceBuiltInAgentKey === "string" ? payload.sourceBuiltInAgentKey : null;
    if (!sourceBuiltInAgentKey) return;
    const { builtInAgentService } = await import("./built-in-agents.js");
    await builtInAgentService(database).ensure(companyId, sourceBuiltInAgentKey);
  }

  async function decideHire(target: string | { approvalId: string }, status: "approved" | "rejected", userId: string, note?: string | null) {
    const lifecycle = createAgentLifecycle(db);
    const result = await (status === "approved" ? lifecycle.approveHire : lifecycle.rejectHire)(target, userId, note);
    if (result?.hireApprovedAgentId && result.approval) {
      await reconcileApprovedBuiltInAgent(result.approval.companyId, result.approval.payload, db);
      void notifyHireApproved(db, { companyId: result.approval.companyId, agentId: result.hireApprovedAgentId,
        source: "approval", sourceId: result.approval.id, approvedAt: result.approval.decidedAt ?? new Date() }).catch(() => {});
    }
    return result;
  }

  async function decide(id: string, status: "approved" | "rejected", userId: string, note?: string | null) {
    const approval = await getExistingApproval(id);
    if (approval.type === "hire_agent") {
      const result = await decideHire({ approvalId: id }, status, userId, note);
      if (result?.applied) {
        void decisionPrioritizationService(db)
          .recordBehaviorForCard({
            companyId: approval.companyId,
            userId,
            sourceKind: "approval",
            sourceId: id,
            action: "resolved",
          })
          .catch(() => {});
      }
      return { approval: result!.approval!, applied: result!.applied };
    }
    if (approval.payload?.kind === "record_requirement_review") {
      await assertCanResolveRecordReviewBoardApproval({
        db,
        approvalId: id,
        userId,
      });
    }
    const resolved = await resolveApproval(id, status, userId, note);
    if (resolved.applied && approval.payload?.kind === "record_requirement_review") {
      await syncRecordReviewFromBoardApproval({
        db,
        approvalId: id,
        status,
        userId,
        note: note ?? null,
      });
    }
    if (resolved.applied) {
      void decisionPrioritizationService(db)
        .recordBehaviorForCard({
          companyId: approval.companyId,
          userId,
          sourceKind: "approval",
          sourceId: id,
          action: "resolved",
        })
        .catch(() => {});
    }
    return resolved;
  }
  return { ...records,
    approveHire: (agentId: string, userId: string, note?: string | null) => decideHire(agentId, "approved", userId, note),
    rejectHire: (agentId: string, userId: string, note?: string | null) => decideHire(agentId, "rejected", userId, note),
    approve: (id: string, userId: string, note?: string | null) => decide(id, "approved", userId, note),
    reject: (id: string, userId: string, note?: string | null) => decide(id, "rejected", userId, note),
  };
}
