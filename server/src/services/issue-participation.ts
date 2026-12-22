import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { activityLog, approvals, chatConversations, chatMessageLinks, issueApprovals, issueComments, issues, issueThreadInteractions } from "@paperclipai/db";
import { HUMAN_TASK_ORIGIN_KINDS } from "@paperclipai/shared";
import { activeIssueInteractionCondition } from "./issue-question-context.js";

// Mine participation fails closed. Add new user-authored issue mutation actions
// here instead of admitting every issue activity, because reads, previews, and
// denied resource requests are audited too.
export const ISSUE_USER_PARTICIPATION_ACTIVITY_ACTIONS = [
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

// High-volume user-attributed audit actions that never establish Mine
// participation. Inlining these literals lets PostgreSQL prove eligibility for
// `activity_log_company_user_mine_participation_idx` even under generic plans
// (`DATABASE_PREPARED_STATEMENTS=true`), while still allowing future additions
// to `ISSUE_USER_PARTICIPATION_ACTIVITY_ACTIONS` without changing the index.
export const ISSUE_NON_PARTICIPATION_ACTIVITY_ACTIONS = [
  "issue.read_marked",
  "issue.read_unmarked",
  "issue.inbox_archived",
  "issue.inbox_unarchived",
  "issue.execution_recovery_settled",
  "issue.comment_added",
  "issue.created",
  "issue.retry_requested",
  "issue.document_created",
  "issue.workspace_recovery_requested",
  "issue.tree_control_previewed",
] as const;

const HUMAN_TASK_ORIGIN_KINDS_LITERAL_SQL = sql.raw(
  HUMAN_TASK_ORIGIN_KINDS.map((kind) => `'${kind}'`).join(", "),
);

const NON_PARTICIPATION_ACTIONS_LITERAL_SQL = sql.raw(
  ISSUE_NON_PARTICIPATION_ACTIVITY_ACTIONS.map((action) => `'${action}'`).join(", "),
);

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
    AND ${table.originKind} IN (${HUMAN_TASK_ORIGIN_KINDS_LITERAL_SQL})
  )`;
}

export function directHumanCommentIndexPrefixCondition() {
  return sql<boolean>`(
    ${issueComments.authorAgentId} IS NULL
    AND ${issueComments.derivedAuthorAgentId} IS NULL
    AND ${issueComments.createdByRunId} IS NULL
    AND COALESCE(${issueComments.authorType}, 'user') = 'user'
    AND (
      ${issueComments.metadata} IS NULL
      OR COALESCE(${issueComments.metadata}->>'sourceChannel', '') = ''
    )
  )`;
}

export function directHumanCommentPostIndexCondition(options?: {
  scopedIssueIds?: readonly string[];
}) {
  const scopedConversationFilter = options?.scopedIssueIds?.length
    ? sql`AND ${chatConversations.issueId} = ANY(${sql.param([...options.scopedIssueIds])}::uuid[])`
    : sql``;
  return sql<boolean>`(
    (
      ${issueComments.metadata} IS NULL
      OR NOT (${issueComments.metadata} ? 'sections')
      OR NOT jsonb_path_exists(
        ${issueComments.metadata},
        '$.sections[*] ? (@.title like_regex " sender$" && exists(@.rows[*] ? (@.type == "key_value" && @.label == "Provider ID")))'
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM ${chatMessageLinks}
      INNER JOIN ${chatConversations}
        ON ${chatConversations.companyId} = ${chatMessageLinks.companyId}
        AND ${chatConversations.endpointId} = ${chatMessageLinks.endpointId}
        AND ${chatConversations.id} = ${chatMessageLinks.conversationId}
      WHERE ${chatMessageLinks.companyId} = ${issueComments.companyId}
        AND ${chatMessageLinks.commentId} IS NOT NULL
        AND ${chatMessageLinks.commentId} = ${issueComments.id}
        AND ${chatMessageLinks.direction} = 'inbound'
        AND ${chatConversations.companyId} = ${issueComments.companyId}
        AND ${chatConversations.issueId} = ${issueComments.issueId}
        ${scopedConversationFilter}
    )
  )`;
}

export function directHumanCommentCondition(options?: {
  scopedIssueIds?: readonly string[];
}) {
  return sql<boolean>`(
    ${directHumanCommentIndexPrefixCondition()}
    AND ${directHumanCommentPostIndexCondition(options)}
  )`;
}

export function pendingUserRequestInteractionCondition(companyId: string, userId: string, after?: SQL) {
  return sql<boolean>`(${issueThreadInteractions.companyId} = ${companyId}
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
  return sql<boolean>`(${issueThreadInteractions.issueId} = ${issues.id}
      AND ${pendingUserRequestInteractionCondition(companyId, userId, after)}
  )`;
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
    AND ${activityLog.action} NOT IN (${NON_PARTICIPATION_ACTIONS_LITERAL_SQL})
    AND ${activityLog.action} IN (${sql.join(
      ISSUE_USER_PARTICIPATION_ACTIVITY_ACTIONS.map((action) => sql`${action}`),
      sql`, `,
    )})
    AND NOT ${automaticReadRecoveryCleanupCondition()}
    AND COALESCE(${activityLog.details}->>'source', '') <> 'needs_you_responsibility_repair'
    AND NOT (
      ${activityLog.action} = 'issue.inbox_touched'
      AND COALESCE(${activityLog.details}->>'source', '') = 'manual_routine_run'
    )
  )`;
}

export function touchedByUserCondition(
  companyId: string,
  userId: string,
  directCommentExists?: SQL<boolean>,
  options?: { scopedIssueIds?: readonly string[] },
) {
  const scopedIds = options?.scopedIssueIds;
  const activityScope = scopedIds?.length
    ? sql`AND ${activityLog.entityId} IN (${sql.join(scopedIds.map((id) => sql`${id}`), sql`, `)})`
    : sql``;
  const commentScope = scopedIds?.length
    ? sql`AND ${issueComments.issueId} IN (${sql.join(scopedIds.map((id) => sql`${id}::uuid`), sql`, `)})`
    : sql``;
  return sql<boolean>`
    (
      (${issues.createdByUserId} = ${userId} AND ${humanCreatedIssueCondition()})
      OR ${issues.assigneeUserId} = ${userId}
      OR ${pendingUserRequestCondition(companyId, userId)}
      OR EXISTS (
        SELECT 1
        FROM ${activityLog}
        WHERE ${activityLog.entityId} = ${issues.id}::text
          ${activityScope}
          AND ${userParticipationActivityCondition(companyId, userId)}
      )
      OR ${directCommentExists ?? sql<boolean>`EXISTS (
        SELECT 1
        FROM ${issueComments}
        WHERE ${issueComments.issueId} = ${issues.id}
          ${commentScope}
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

/** Written atomically by `issueService.create`/`update` when `assigneeUserId` changes to a new human. */
export const ISSUE_USER_HANDOFF_ACTION = "issue.user_handoff" as const;

export type IssueHandoffFacts = {
  /** Effective timestamp of the current human assignment (latest handoff row, else issue.created_at). */
  assignedAt: SQL;
  /** Effective human assigner (latest handoff row's assignedByUserId, else issue.created_by_user_id when created_by_agent_id is null). */
  assignedByUserId: SQL;
  /** Effective agent assigner (latest handoff row's agent_id, else issue.created_by_agent_id). */
  assignedByAgentId?: SQL;
};

export type IssueHandoffSourceRef = {
  issueId?: SQL;
  assigneeUserId?: SQL;
  createdAt?: SQL;
  createdByUserId?: SQL;
  createdByAgentId?: SQL;
};

/**
 * Single canonical expression for an issue's effective human handoff:
 * the latest `issue.user_handoff` activity row matching the current
 * `assignee_user_id`, falling back to `created_at`, `created_by_user_id`
 * (NULL when agent-created), and `created_by_agent_id` if no handoff row
 * exists. Guarded on `assignee_user_id IS NOT NULL` so unassigned issues
 * never probe `activity_log`.
 */
export function latestIssueUserHandoffLateralSql(
  companyId: string,
  ref: IssueHandoffSourceRef = {},
) {
  const issueId = ref.issueId ?? sql`${issues.id}`;
  const assigneeUserId = ref.assigneeUserId ?? sql`${issues.assigneeUserId}`;
  const createdAt = ref.createdAt ?? sql`${issues.createdAt}`;
  const createdByUserId = ref.createdByUserId ?? sql`${issues.createdByUserId}`;
  const createdByAgentId = ref.createdByAgentId ?? sql`${issues.createdByAgentId}`;
  return sql`(
    SELECT
      COALESCE(handoff.created_at, ${createdAt}) AS assigned_at,
      CASE
        WHEN handoff.has_row THEN handoff.assigned_by_user_id
        WHEN ${createdByAgentId} IS NULL THEN ${createdByUserId}
        ELSE NULL
      END AS assigned_by_user_id,
      CASE
        WHEN handoff.has_row THEN handoff.assigned_by_agent_id
        ELSE ${createdByAgentId}
      END AS assigned_by_agent_id
    FROM (SELECT 1) AS _handoff_anchor
    LEFT JOIN LATERAL (
      SELECT
        TRUE AS has_row,
        ${activityLog.createdAt} AS created_at,
        (${activityLog.details}->>'assignedByUserId') AS assigned_by_user_id,
        ${activityLog.agentId} AS assigned_by_agent_id
      FROM ${activityLog}
      WHERE ${assigneeUserId} IS NOT NULL
        AND ${activityLog.companyId} = ${companyId}
        AND ${activityLog.entityType} = 'issue'
        AND ${activityLog.entityId} = ${issueId}::text
        AND ${activityLog.action} = 'issue.user_handoff'
        AND (${activityLog.details}->>'assigneeUserId') = ${assigneeUserId}
      ORDER BY ${activityLog.createdAt} DESC
      LIMIT 1
    ) handoff ON TRUE
    WHERE ${assigneeUserId} IS NOT NULL
  )`;
}

function effectiveHandoffCondition(
  companyId: string,
  userId: string,
  predicate: (handoff: IssueHandoffFacts) => SQL<boolean>,
  facts?: { handoff?: IssueHandoffFacts },
  ref?: IssueHandoffSourceRef,
): SQL<boolean> {
  const assigneeUserId = ref?.assigneeUserId ?? sql`${issues.assigneeUserId}`;
  if (facts?.handoff) {
    return sql<boolean>`(
      ${assigneeUserId} = ${userId}
      AND ${facts.handoff.assignedAt} IS NOT NULL
      AND ${predicate(facts.handoff)}
    )`;
  }
  return sql<boolean>`(
    ${assigneeUserId} = ${userId}
    AND EXISTS (
      SELECT 1
      FROM ${latestIssueUserHandoffLateralSql(companyId, ref)} AS _handoff
      WHERE _handoff.assigned_at IS NOT NULL
        AND ${predicate({
          assignedAt: sql`_handoff.assigned_at`,
          assignedByUserId: sql`_handoff.assigned_by_user_id`,
        })}
    )
  )`;
}

/**
 * Someone other than this user (another person, an agent or the system) made
 * them the human assignee. Such an assignment is a handoff, not their touch.
 */
export function handoffAssignedByOtherCondition(
  companyId: string,
  userId: string,
  facts?: { handoff?: IssueHandoffFacts },
  ref?: IssueHandoffSourceRef,
): SQL<boolean> {
  return effectiveHandoffCondition(
    companyId,
    userId,
    (handoff) => sql<boolean>`${handoff.assignedByUserId} IS DISTINCT FROM ${userId}`,
    facts,
    ref,
  );
}

/**
 * Someone other than this user made them the human assignee strictly after
 * `afterExpr` (used for both unread and inbox-archive resurfacing).
 */
export function handoffAssignedByOtherAfterCondition(
  companyId: string,
  userId: string,
  afterExpr: SQL,
  facts?: { handoff?: IssueHandoffFacts },
  ref?: IssueHandoffSourceRef,
): SQL<boolean> {
  return effectiveHandoffCondition(
    companyId,
    userId,
    (handoff) => sql<boolean>`(
      ${handoff.assignedByUserId} IS DISTINCT FROM ${userId}
      AND ${handoff.assignedAt} > ${afterExpr}
    )`,
    facts,
    ref,
  );
}

/** Written by a person, not by an agent, a run on an agent's behalf, or the system. */
export function humanAuthoredCommentCondition() {
  return sql<boolean>`(
    ${issueComments.authorUserId} IS NOT NULL
    AND ${issueComments.authorAgentId} IS NULL
    AND ${issueComments.derivedAuthorAgentId} IS NULL
  )`;
}
