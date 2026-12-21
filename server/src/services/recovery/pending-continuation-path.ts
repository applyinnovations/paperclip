import { and, eq, or, sql, type SQL } from "drizzle-orm";
import { issueRecoveryActions, issues } from "@paperclipai/db";
import { PENDING_CONTINUATION_BOUND_MS } from "../recovery-continuation-pacing.js";
import { HELD_RECOVERY_WAKE_KEYS, queuedRecoveryRunsOf } from "../recovery-queue-admission.js";

/**
 * A resolved recovery action still owes its task an undelivered continuation
 * (`continuationDelivery: "pending"`). Delivery is paced a few recovery runs
 * per agent at a time, so the continuation can wait durably behind its
 * owner's queue for as long as that queue is deep. It is the task's pending
 * execution path while it is recent, or while it waits its turn behind its
 * owner's queued recovery runs. One that is neither is orphaned and must not
 * hide a stall. Rows of `issue_recovery_actions`; the owner is
 * `returnOwnerAgentId`.
 */
export function livePendingContinuationSql(at: Date): SQL {
  return and(eq(issueRecoveryActions.status, "resolved"), pendingContinuationConditionSql(at))!;
}

/** livePendingContinuationSql without the `resolved` status filter. */
export function pendingContinuationConditionSql(at: Date): SQL {
  return and(
    sql`${issueRecoveryActions.evidence}->>'continuationDelivery' = 'pending'`,
    sql`(coalesce(${issueRecoveryActions.evidence}#>>'{freshContinuation,recordedAt}', ${issueRecoveryActions.resolvedAt}::text,
        ${issueRecoveryActions.updatedAt}::text)::timestamptz
        > ${at.toISOString()}::timestamptz - ${`${PENDING_CONTINUATION_BOUND_MS} milliseconds`}::interval
        or exists (${queuedRecoveryRunsOf(sql`${issueRecoveryActions.companyId}`, sql`${issueRecoveryActions.returnOwnerAgentId}`)}))`,
  )!;
}

/**
 * A restored task's wake (see HELD_RECOVERY_WAKE_KEYS) waiting its turn
 * behind its assignee's queued recovery runs. Rows of `issue_recovery_actions`
 * joined to their source `issues` row; the owner is the task's assignee.
 */
export function heldRecoveryWakePendingSql(): SQL {
  return and(eq(issueRecoveryActions.status, "resolved"), heldRecoveryWakeConditionSql())!;
}

/** heldRecoveryWakePendingSql without the `resolved` status filter. */
export function heldRecoveryWakeConditionSql(): SQL {
  return and(
    or(...HELD_RECOVERY_WAKE_KEYS.map(key => sql`${issueRecoveryActions.evidence} #>> array[${key}::text, 'wake'] = 'pending'`)),
    sql`exists (${queuedRecoveryRunsOf(sql`${issues.companyId}`, sql`${issues.assigneeAgentId}`)})`,
  )!;
}
