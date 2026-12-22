import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import {
  approvals,
  issueApprovals,
  issueRelations,
  issueThreadInteractions,
  issueWorkProducts,
  issues,
  type Db,
} from "@paperclipai/db";
import { isConversation } from "../agent-conversations.js";
import { issueTreeControlService } from "../issue-tree-control.js";
import { resolveIssueReviewRequester } from "../issue-review-policy.js";
import { deferrableInteractionCondition, governedActionPayloadSql, GOVERNED_REVIEW_PAYLOAD_KEYS } from "../issue-question-context.js";
import { findAutomaticCompletionReviews } from "./automatic-completion-reviews.js";
import type { NativeEvidenceAssessment } from "./evidence-classifier.js";
import { readNativeReviewAssignmentContext } from "./native-review-participant.js";
import { ownsNativeTaskCompletion } from "./status-arbiter.js";

/**
 * Guardrails for a governed `paperclip_finish` cancellation. The same
 * evaluator runs in completion feedback (so the agent can correct the report
 * in its turn) and again under the issue lock in the status committer.
 * Every refusal names a stable code and what to do instead.
 */
export type NativeCancelRefusalCode =
  | "cancel_reason_or_evidence_required"
  | "cancel_not_own_active_issue"
  | "cancel_issue_paused"
  | "cancel_open_pull_request"
  | "cancel_live_approval_pending"
  | "cancel_blocked_dependents"
  | "cancel_open_children";

export type NativeCancelGuardrailResult =
  | {
      ok: true;
      reason: NonNullable<NonNullable<NativeEvidenceAssessment["cancellation"]>["reason"]>;
      evidence: string;
      /** Linked approvals for closed or merged pull requests that the cancellation withdraws. */
      withdrawApprovalIds: string[];
    }
  | { ok: false; code: NativeCancelRefusalCode; message: string };

export { NATIVE_CANCEL_REFUSED_CODE, NATIVE_RUN_CANCELLED_ISSUE_CODE } from "./status-arbiter.js";

/** Approvals that govern something other than a pull request; a closed PR never makes them dead. */
const STANDALONE_GOVERNANCE_APPROVAL_TYPES = ["hire_agent", "approve_ceo_strategy", "budget_override_required"];
const CLOSED_PULL_REQUEST_STATES = ["closed", "merged"];
const TERMINAL_ISSUE_STATUSES = ["done", "cancelled"];
const LIST_LIMIT = 10;

type CancelIssue = Pick<typeof issues.$inferSelect,
  "id" | "companyId" | "status" | "assigneeAgentId" | "assigneeUserId" | "executionRunId" | "checkoutRunId"
  | "executionState" | "reviewPolicy" | "createdByAgentId" | "createdByUserId"
  | "conversationAgentId" | "conversationUserId">;

type CancelRun = { id: string; companyId: string; agentId: string; nativeIssueId: string | null; contextSnapshot: unknown };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function refuse(code: NativeCancelRefusalCode, guidance: string): NativeCancelGuardrailResult {
  return { ok: false, code, message: `[${code}] ${guidance}` };
}

function listed(rows: Array<{ id: string; identifier: string | null }>) {
  const names = rows.slice(0, LIST_LIMIT).map(row => row.identifier ?? row.id);
  return names.join(", ") + (rows.length > LIST_LIMIT ? `, and ${rows.length - LIST_LIMIT} more` : "");
}

function pullRequestClosed(row: { status: string; metadata: Record<string, unknown> | null }) {
  return CLOSED_PULL_REQUEST_STATES.includes(row.status) ||
    CLOSED_PULL_REQUEST_STATES.includes(String(record(row.metadata).state));
}

function pullRequestOpen(row: { status: string; metadata: Record<string, unknown> | null }) {
  return row.status !== "archived" && !pullRequestClosed(row);
}

const OWN_TASK_GUIDANCE =
  "Only the current assignee's own run on its own active task can cancel it. Finish this run with done, needs_review, yielded or paperclip_block instead, and ask the task's owner to cancel it if it should stop.";

/**
 * Evaluate whether the run may cancel its task. With `lock`, the rows the
 * decision depends on are share-locked (NOWAIT) so a concurrent change fails
 * the caller's transaction instead of racing the cancellation.
 */
export async function evaluateNativeCancelGuardrails(db: Db, input: {
  run: CancelRun;
  issue: CancelIssue;
  cancellation: NativeEvidenceAssessment["cancellation"];
  lock?: boolean;
}): Promise<NativeCancelGuardrailResult> {
  const { run, issue } = input;
  // Same rows either way; only the lock differs.
  const locked = <Q,>(query: Q): Q => input.lock
    ? (query as unknown as { for(strength: "share", config: { noWait: true }): Q }).for("share", { noWait: true })
    : query;

  // 1. A cancellation names why the task stops and what supersedes it.
  const reason = input.cancellation?.reason ?? null;
  const evidence = input.cancellation?.evidence?.trim() ?? "";
  if (!reason || !evidence) {
    return refuse("cancel_reason_or_evidence_required",
      "Send cancellation: { reason, evidence } with reason superseded, obsolete, duplicate or reconciled_already_done, and evidence naming the superseding issue, pull request or commit (for example \"APP-123 replaces this\" or \"merged in owner/repo#45\").");
  }

  // 2. Only the owner's run on its own active task can cancel it.
  if (issue.id !== run.nativeIssueId || issue.companyId !== run.companyId) {
    return refuse("cancel_not_own_active_issue", `${OWN_TASK_GUIDANCE} This run is not bound to that task.`);
  }
  if (isConversation(issue)) {
    return refuse("cancel_not_own_active_issue", "A conversation cannot be cancelled with paperclip_finish. Finish the reply with done or yielded.");
  }
  if (readNativeReviewAssignmentContext(run.contextSnapshot)) {
    return refuse("cancel_not_own_active_issue", "A review-only run cannot cancel the task it reviews. Resolve your assigned review with resolve_review, or report the concrete blocker with paperclip_block.");
  }
  if (!ownsNativeTaskCompletion(issue, run.agentId)) {
    return refuse("cancel_not_own_active_issue", `${OWN_TASK_GUIDANCE} This task is assigned to someone else.`);
  }
  if (issue.executionRunId !== run.id && issue.checkoutRunId !== run.id) {
    return refuse("cancel_not_own_active_issue", `${OWN_TASK_GUIDANCE} This run no longer holds the task's execution.`);
  }
  const state = record(issue.executionState);
  const participant = record(state.currentParticipant);
  const returnAssignee = record(state.returnAssignee);
  if (state.status === "pending" && participant.type === "agent" && participant.agentId === run.agentId &&
      !(returnAssignee.type === "agent" && returnAssignee.agentId === run.agentId) && Object.keys(returnAssignee).length > 0) {
    return refuse("cancel_not_own_active_issue",
      "You are the active review or approval participant on this task, and it returns to another assignee. Record your stage decision on the task instead, or report the concrete blocker with paperclip_block.");
  }
  if (issue.status === "in_review" && issue.reviewPolicy && issue.reviewPolicy !== "anyone") {
    const requester = issue.reviewPolicy === "not_creator"
      ? await resolveIssueReviewRequester(db, issue)
      : null;
    if (issue.reviewPolicy === "human_only" || !requester || (requester.type === "agent" && requester.id === run.agentId)) {
      return refuse("cancel_not_own_active_issue",
        "This task is waiting on a review verdict that its review policy does not let you give. Leave the review to its reviewer and finish this run with yielded or paperclip_block.");
    }
  }

  // 3. A paused tree keeps its tasks.
  if (await issueTreeControlService(db).getActivePauseHoldGate(issue.companyId, issue.id)) {
    return refuse("cancel_issue_paused", "This task is paused by an active tree hold. Wait for the pause to be released before cancelling it; finish this run with yielded or paperclip_block.");
  }

  // 4. An open pull request is live work.
  const pullRequests = await locked(db.select({
    id: issueWorkProducts.id, title: issueWorkProducts.title, url: issueWorkProducts.url,
    status: issueWorkProducts.status, metadata: issueWorkProducts.metadata,
  }).from(issueWorkProducts).where(and(
    eq(issueWorkProducts.companyId, issue.companyId),
    eq(issueWorkProducts.issueId, issue.id),
    eq(issueWorkProducts.type, "pull_request"),
  )));
  const openPullRequests = pullRequests.filter(pullRequestOpen);
  if (openPullRequests.length > 0) {
    return refuse("cancel_open_pull_request",
      `This task has an open pull request (${openPullRequests.slice(0, LIST_LIMIT).map(pr => pr.url ?? pr.title).join(", ")}). Close the pull request first, or finish with done or needs_review.`);
  }
  const closedPullRequest = pullRequests.some(pullRequestClosed);

  // 5. Live approvals and governed requests keep their gate.
  const linkedApprovals = await locked(db.select({ id: approvals.id, type: approvals.type })
    .from(issueApprovals)
    .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
    .where(and(
      eq(issueApprovals.companyId, issue.companyId),
      eq(issueApprovals.issueId, issue.id),
      eq(approvals.companyId, issue.companyId),
      inArray(approvals.status, ["pending", "revision_requested"]),
    )));
  const liveApprovals = linkedApprovals.filter(approval =>
    !closedPullRequest || STANDALONE_GOVERNANCE_APPROVAL_TYPES.includes(approval.type));
  if (liveApprovals.length > 0) {
    return refuse("cancel_live_approval_pending",
      `This task has a pending approval (${liveApprovals.map(approval => approval.id).join(", ")}). Wait for its decision, or ask the board to withdraw it; then report again.`);
  }
  if (state.status === "pending" && state.currentStageType === "approval" && !closedPullRequest) {
    return refuse("cancel_live_approval_pending",
      "This task's Board approval stage is pending. Wait for the Board's decision or ask the Board to withdraw it; a cancellation cannot bypass a live approval.");
  }
  const retired = await findAutomaticCompletionReviews(db, issue.id);
  const retiredIds = retired.map(({ interaction }) => interaction.id);
  const governedRequests = await locked(db.select({ id: issueThreadInteractions.id })
    .from(issueThreadInteractions)
    .where(and(
      eq(issueThreadInteractions.companyId, issue.companyId),
      eq(issueThreadInteractions.issueId, issue.id),
      eq(issueThreadInteractions.status, "pending"),
      isNull(issueThreadInteractions.dismissedAt),
      inArray(issueThreadInteractions.kind, ["request_confirmation", "request_checkbox_confirmation"]),
      sql`(not ${deferrableInteractionCondition()} or ${governedActionPayloadSql(GOVERNED_REVIEW_PAYLOAD_KEYS)})`,
      ...(retiredIds.length ? [notInArray(issueThreadInteractions.id, retiredIds)] : []),
    )));
  if (governedRequests.length > 0) {
    return refuse("cancel_live_approval_pending",
      `This task has a pending governed confirmation (${governedRequests.map(request => request.id).join(", ")}). Wait for its decision before cancelling the task.`);
  }

  // 6. Dependents waiting on this task need a new blocker first.
  const dependents = await locked(db.select({ id: issues.id, identifier: issues.identifier })
    .from(issueRelations)
    .innerJoin(issues, eq(issueRelations.relatedIssueId, issues.id))
    .where(and(
      eq(issueRelations.companyId, issue.companyId),
      eq(issueRelations.type, "blocks"),
      eq(issueRelations.issueId, issue.id),
      notInArray(issues.status, TERMINAL_ISSUE_STATUSES),
    )));
  if (dependents.length > 0) {
    return refuse("cancel_blocked_dependents",
      `Open tasks are blocked by this task: ${listed(dependents)}. Re-point their blockers to the superseding task (or clear them) with set_dependencies, then report again.`);
  }

  // 7. Open children are still work under this task.
  const children = await locked(db.select({ id: issues.id, identifier: issues.identifier })
    .from(issues)
    .where(and(
      eq(issues.companyId, issue.companyId),
      eq(issues.parentId, issue.id),
      notInArray(issues.status, TERMINAL_ISSUE_STATUSES),
    )));
  if (children.length > 0) {
    return refuse("cancel_open_children",
      `This task has open child tasks: ${listed(children)}. Resolve, cancel or reparent them first, then report again.`);
  }

  return { ok: true, reason, evidence, withdrawApprovalIds: linkedApprovals.map(approval => approval.id) };
}

/** The message the agent receives when its cancellation is accepted. */
export const NATIVE_CANCEL_ACCEPTED_FEEDBACK =
  "Cancellation accepted. Paperclip will cancel this task after this turn, record your reason and evidence on it, and release its checkout. Say in your final response that the task was cancelled and why; do not describe the work as completed.";
