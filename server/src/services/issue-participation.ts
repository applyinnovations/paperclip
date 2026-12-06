import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { activityLog, approvals, chatConversations, chatMessageLinks, issueApprovals, issueComments, issues, issueThreadInteractions } from "@paperclipai/db";
import { HUMAN_TASK_ORIGIN_KINDS } from "@paperclipai/shared";
import { activeIssueInteractionCondition } from "./issue-question-context.js";

// Mine participation fails closed. Add new user-authored issue mutation actions
// here instead of admitting every issue activity, because reads, previews, and
// denied resource requests are audited too.
const ISSUE_USER_PARTICIPATION_ACTIVITY_ACTIONS = [
  "issue.accepted_plan_decomposition_updated",
  "issue.admin_force_release",
  "issue.approval_linked",
  "issue.approval_unlinked",
  "issue.approvers_updated",
  "issue.assigned",
  "issue.attachment_added",
  "issue.attachment_removed",
  "issue.blockers.updated",
  "issue.blockers_updated",
  "issue.checked_out",
  "issue.checkout",
  "issue.child_created",
  "issue.comment_cancelled",
  "issue.document_annotation_comment_added",
  "issue.document_annotation_comment_reaction_added",
  "issue.document_annotation_comment_reaction_removed",
  "issue.document_annotation_remapped",
  "issue.document_annotation_thread_created",
  "issue.document_annotation_thread_resolved",
  "issue.document_deleted",
  "issue.document_locked",
  "issue.document_restored",
  "issue.document_unlocked",
  "issue.document_updated",
  "issue.document_upserted",
  "issue.feedback_vote_saved",
  "issue.inbox_touched",
  "issue.low_trust_output_promoted",
  "issue.monitor_cleared",
  "issue.monitor_scheduled",
  "issue.recovery_action_resolved",
  "issue.relations.updated",
  "issue.released",
  "issue.reviewers_updated",
  "issue.scheduled_retry_retry_now",
  "issue.successful_run_handoff_resolved",
  "issue.task_watchdog_fingerprint_reviewed",
  "issue.thread_interaction_accepted",
  "issue.thread_interaction_answered",
  "issue.thread_interaction_cancelled",
  "issue.thread_interaction_created",
  "issue.thread_interaction_item_verdicts_submitted",
  "issue.thread_interaction_withdrawn",
  "issue.tree_cancel_status_updated",
  "issue.tree_hold_created",
  "issue.tree_hold_released",
  "issue.tree_restore_status_updated",
  "issue.updated",
  "issue.watchdog_created",
  "issue.watchdog_removed",
  "issue.work_product_created",
  "issue.work_product_deleted",
  "issue.work_product_updated",
] as const;

// Old read projections attributed this automatic cleanup to the reader. Keep
// the audit rows, but do not count them as participation or issue activity.
export function automaticReadRecoveryCleanupCondition() {
  return sql<boolean>`(
    ${activityLog.action} = 'issue.recovery_action_resolved'
    AND COALESCE(${activityLog.details}->>'source', '') = 'source_revalidation'
    AND COALESCE(${activityLog.details}->>'trigger', '') = 'read_projection'
  )`;
}

/**
 * A task a person created by hand. `table` is `issues` or an alias of it, for a
 * query that reads the same rule on another row (PAP-768: the instigator walk
 * of the personal decision history).
 */
export function humanCreatedIssueCondition(
  table: { createdByAgentId: AnyPgColumn; createdByUserId: AnyPgColumn; originKind: AnyPgColumn } = issues,
) {
  return sql<boolean>`(
    ${table.createdByAgentId} IS NULL
    AND ${table.createdByUserId} IS NOT NULL
    AND ${table.originKind} IN (${sql.join(HUMAN_TASK_ORIGIN_KINDS.map((kind) => sql`${kind}`), sql`, `)})
  )`;
}

export function directHumanCommentCondition() {
  return sql<boolean>`(
    ${issueComments.authorAgentId} IS NULL
    AND ${issueComments.derivedAuthorAgentId} IS NULL
    AND ${issueComments.createdByRunId} IS NULL
    AND COALESCE(${issueComments.authorType}, 'user') = 'user'
    AND COALESCE(${issueComments.metadata}->>'sourceChannel', '') = ''
    AND NOT jsonb_path_exists(
      COALESCE(${issueComments.metadata}, '{}'::jsonb),
      '$.sections[*] ? (@.title like_regex " sender$" && exists(@.rows[*] ? (@.type == "key_value" && @.label == "Provider ID")))'
    )
    AND NOT EXISTS (
      SELECT 1 FROM ${chatConversations}
      INNER JOIN ${chatMessageLinks}
        ON ${chatMessageLinks.companyId} = ${chatConversations.companyId}
        AND ${chatMessageLinks.endpointId} = ${chatConversations.endpointId}
        AND ${chatMessageLinks.conversationId} = ${chatConversations.id}
      WHERE ${chatConversations.companyId} = ${issueComments.companyId}
        AND ${chatConversations.issueId} = ${issueComments.issueId}
        AND ${chatMessageLinks.commentId} = ${issueComments.id}
        AND ${chatMessageLinks.direction} = 'inbound'
    )
  )`;
}

function pendingUserRequestAudienceCondition(companyId: string, userId: string, after?: SQL) {
  return sql<boolean>`(${issueThreadInteractions.companyId} = ${companyId}
      AND ${issueThreadInteractions.issueId} = ${issues.id}
      AND ${issueThreadInteractions.status} = 'pending'
      AND ${activeIssueInteractionCondition()}
      AND ${issueThreadInteractions.addresseeUserId} = ${userId}
      AND ${issueThreadInteractions.addresseeAgentId} IS NULL
      AND (
        ${issueThreadInteractions.effectiveResolverPolicy} <> 'not_creator'
        OR ${issueThreadInteractions.createdByUserId} IS DISTINCT FROM ${userId}
      )
      ${after ? sql`AND ${issueThreadInteractions.createdAt} > ${after}` : sql``}
  )`;
}

/**
 * An open request addressed to this user. It counts on done and cancelled
 * issues too: it is the unresolved human action that keeps a terminal issue
 * in the user's Mine and unread sets (see `inboxActiveForUserCondition`).
 */
export function pendingUserRequestRowCondition(companyId: string, userId: string, after?: SQL) {
  return pendingUserRequestAudienceCondition(companyId, userId, after);
}

export function pendingUserRequestCondition(companyId: string, userId: string, after?: SQL) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${issueThreadInteractions}
    WHERE ${pendingUserRequestRowCondition(companyId, userId, after)}
  )`;
}

export function userParticipationActivityCondition(companyId: string, userId: string) {
  return sql<boolean>`(
    ${activityLog.entityType} = 'issue'
    AND ${activityLog.companyId} = ${companyId}
    AND ${activityLog.actorType} = 'user'
    AND ${activityLog.actorId} = ${userId}
    AND NOT ${automaticReadRecoveryCleanupCondition()}
    AND COALESCE(${activityLog.details}->>'source', '') <> 'needs_you_responsibility_repair'
    AND NOT (
      ${activityLog.action} = 'issue.inbox_touched'
      AND COALESCE(${activityLog.details}->>'source', '') = 'manual_routine_run'
    )
    AND ${activityLog.action} IN (${sql.join(
      ISSUE_USER_PARTICIPATION_ACTIVITY_ACTIONS.map((action) => sql`${action}`),
      sql`, `,
    )})
  )`;
}

export function touchedByUserCondition(companyId: string, userId: string, directCommentExists?: SQL<boolean>) {
  return sql<boolean>`
    (
      (${issues.createdByUserId} = ${userId} AND ${humanCreatedIssueCondition()})
      OR ${issues.assigneeUserId} = ${userId}
      OR ${pendingUserRequestCondition(companyId, userId)}
      OR EXISTS (
        SELECT 1
        FROM ${activityLog}
        WHERE ${activityLog.entityId} = ${issues.id}::text
          AND ${userParticipationActivityCondition(companyId, userId)}
      )
      OR ${directCommentExists ?? sql<boolean>`EXISTS (
        SELECT 1
        FROM ${issueComments}
        WHERE ${issueComments.issueId} = ${issues.id}
          AND ${issueComments.companyId} = ${companyId}
          AND ${issueComments.authorUserId} = ${userId}
          AND ${directHumanCommentCondition()}
      )`}
    )
  `;
}

/**
 * A done or cancelled issue leaves the user's unread and Mine sets unless a
 * human action is still open on it: an interaction addressed to this user or
 * an actionable approval linked to the issue. Derived at query time, so it
 * also clears existing noise and follows the issue if it is reopened.
 */
export function inboxActiveForUserCondition(companyId: string, userId: string) {
  return sql<boolean>`(
    ${issues.status} NOT IN ('done', 'cancelled')
    OR EXISTS (
      SELECT 1 FROM ${issueThreadInteractions}
      WHERE ${pendingUserRequestRowCondition(companyId, userId)}
    )
    OR EXISTS (
      SELECT 1 FROM ${issueApprovals}
      INNER JOIN ${approvals} ON ${approvals.id} = ${issueApprovals.approvalId}
      WHERE ${issueApprovals.issueId} = ${issues.id}
        AND ${issueApprovals.companyId} = ${companyId}
        AND ${approvals.companyId} = ${companyId}
        AND ${approvals.status} IN ('pending', 'revision_requested')
    )
  )`;
}

/** A complete markdown mention link to this exact user, as in task toasts. */
export function commentMentionsUserCondition(userId: string) {
  const exactId = userId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const href = `user://(?:[^/\\s?#)]+@)?${exactId}|user:///+${exactId}`;
  const mentionLink = `\\[[^\\]]*\\]\\((?:${href})(?:[?#][^\\s)]*)?\\)`;
  return sql<boolean>`${issueComments.body} ~ ${mentionLink}`;
}

/**
 * Agent-owned work: an agent holds the issue, no human does, it is not a chat,
 * and it is not waiting on this user's execution stage. Routine agent
 * comments on these issues are not unread for humans.
 */
export function agentOwnedIssueForUserCondition(userId: string) {
  return sql<boolean>`(
    ${issues.assigneeAgentId} IS NOT NULL
    AND ${issues.assigneeUserId} IS NULL
    AND ${issues.conversationAgentId} IS NULL
    AND NOT (
      ${issues.status} = 'in_review'
      AND COALESCE(${issues.executionState}->>'status', '') = 'pending'
      AND COALESCE(${issues.executionState}->>'currentStageType', '') IN ('approval', 'review')
      AND COALESCE(${issues.executionState}->'currentParticipant'->>'type', '') = 'user'
      AND COALESCE(${issues.executionState}->'currentParticipant'->>'userId', '') = ${userId}
    )
  )`;
}

/** Written by a person, not by an agent, a run on an agent's behalf, or the system. */
export function humanAuthoredCommentCondition() {
  return sql<boolean>`(
    ${issueComments.authorUserId} IS NOT NULL
    AND ${issueComments.authorAgentId} IS NULL
    AND ${issueComments.derivedAuthorAgentId} IS NULL
  )`;
}
