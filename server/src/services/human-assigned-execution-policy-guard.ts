import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueExecutionDecisions, projects } from "@paperclipai/db";
import type {
  IssueExecutionPolicy,
  IssueExecutionStage,
  IssueExecutionStagePrincipal,
  IssueExecutionState,
  ProjectDefaultExecutionPolicy,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { parseProjectExecutionWorkspacePolicy } from "./execution-workspace-policy.js";
import {
  UNREACHABLE_EXECUTION_STAGE_CODE,
  findUnreachableExecutionStage,
  formatUnreachableExecutionStage,
  normalizeIssueExecutionPolicy,
} from "./issue-execution-policy.js";
import { findIssueOwnedPullRequests } from "./issue-linked-pull-requests.js";
import { applyProjectDefaultExecutionPolicy } from "./project-default-execution-policy.js";

/**
 * Guards remaining human-assigned (`board-handoff`) stage inheritance and
 * sole-owner self-approval holes on issue create and PATCH (APP-5697):
 *
 * 1. `assertHumanAssignedApprovalStageReachable`: rejects creating or updating
 *    a human-assigned (`assigneeUserId != null`, `assigneeAgentId == null`)
 *    issue whose `executionPolicy` includes an `approval` stage where that
 *    assigned user is the only eligible participant (sole-owner self-approval
 *    deadlock), failing fast with HTTP 422 `execution_stage_unreachable`.
 * 2. `evaluateInheritedExecutionPolicyClearOnHumanHandoff`: when a `PATCH`
 *    reassigns an unstarted (`backlog`/`todo`), non-PR, zero-decision issue
 *    with `executionState` null or `idle` to a human user (`assigneeUserId`
 *    set, `assigneeAgentId: null`) and its `executionPolicy` equals the
 *    project's `defaultIssueExecutionPolicy`, returns a clear directive so the
 *    route drops the inherited policy to `null` and records an audit event.
 *
 * Kept in its own module so `routes/issues.ts` carries only thin calls.
 */

export const INHERITED_EXECUTION_POLICY_CLEARED_ACTION =
  "issue.inherited_execution_policy_cleared";

const UNSTARTED_ISSUE_STATUSES = new Set(["backlog", "todo"]);

function canonicalStageForComparison(stage: IssueExecutionStage) {
  return {
    type: stage.type,
    approvalsNeeded: stage.approvalsNeeded ?? 1,
    requireReviewedSha: stage.requireReviewedSha === true,
    participants: stage.participants.map((participant) => ({
      type: participant.type,
      agentId: participant.agentId ?? null,
      userId: participant.userId ?? null,
    })),
  };
}

function canonicalPolicyForComparison(policy: IssueExecutionPolicy) {
  return {
    mode: policy.mode,
    commentRequired: policy.commentRequired,
    maxReviewRounds: policy.maxReviewRounds ?? null,
    monitor: policy.monitor ?? null,
    requiredQualityReview: policy.requiredQualityReview ?? null,
    reviewPreset: policy.reviewPreset ?? null,
    authorizationPolicy: policy.authorizationPolicy ?? null,
    stages: policy.stages.map(canonicalStageForComparison),
  };
}

/**
 * True when `issuePolicy` is structurally identical (ignoring per-issue
 * generated stage and participant UUIDs) to what `applyProjectDefaultExecutionPolicy`
 * attaches from `projectDefault`. Any custom stage, extra participant, monitor,
 * reviewPreset, authorizationPolicy, or requiredQualityReview returns `false`.
 */
export function executionPolicyMatchesProjectDefault(
  issuePolicy: IssueExecutionPolicy | null | undefined,
  projectDefault: ProjectDefaultExecutionPolicy | null | undefined,
): boolean {
  const normalizedIssue = normalizeIssueExecutionPolicy(issuePolicy ?? null);
  if (!normalizedIssue || normalizedIssue.stages.length === 0) return false;
  const expectedDefault = applyProjectDefaultExecutionPolicy(null, projectDefault);
  if (!expectedDefault || expectedDefault.stages.length === 0) return false;
  return isDeepStrictEqual(
    canonicalPolicyForComparison(normalizedIssue),
    canonicalPolicyForComparison(expectedDefault),
  );
}

/**
 * Fail fast with HTTP 422 `execution_stage_unreachable` when a human-assigned
 * issue (`assigneeUserId != null`, `assigneeAgentId == null`) carries an
 * `executionPolicy` containing an uncompleted `approval` stage whose sole
 * participant is that same `assigneeUserId`.
 */
export function assertHumanAssignedApprovalStageReachable(input: {
  policy: IssueExecutionPolicy | null | undefined;
  assigneeUserId: string | null | undefined;
  assigneeAgentId?: string | null | undefined;
  completedStageIds?: readonly string[] | null;
  action?: string;
}): void {
  const policy = input.policy;
  const userId = input.assigneeUserId?.trim();
  if (!policy || policy.stages.length === 0 || !userId || input.assigneeAgentId) return;

  const executor: IssueExecutionStagePrincipal = {
    type: "user",
    agentId: null,
    userId,
  };
  let fromStageIndex = 0;
  while (fromStageIndex < policy.stages.length) {
    const gap = findUnreachableExecutionStage({
      policy,
      fromStageIndex,
      completedStageIds: input.completedStageIds,
      executor,
    });
    if (!gap) return;
    if (gap.stageType === "approval" && gap.reason === "executor_is_only_participant") {
      const message = formatUnreachableExecutionStage(gap);
      throw unprocessable(input.action ? `${input.action}: ${message}` : message, {
        code: UNREACHABLE_EXECUTION_STAGE_CODE,
        stageId: gap.stageId,
        stageIndex: gap.stageIndex,
        stageType: gap.stageType,
        reason: gap.reason,
      });
    }
    fromStageIndex = gap.stageIndex + 1;
  }
}

export interface InheritedExecutionPolicyClearDecision {
  projectId: string;
  assigneeUserId: string;
  clearedStageIds: string[];
}

/**
 * Decides whether a `PATCH` reassigning an issue to a human user should
 * automatically clear an inherited project `defaultIssueExecutionPolicy` to
 * `null`.
 *
 * Clears ONLY when ALL of the following hold:
 * - Caller did not explicitly pass `executionPolicy` in the PATCH body.
 * - Issue is being assigned to a human (`assigneeUserId` non-empty, effective
 *   `assigneeAgentId` null, and assignee is changing).
 * - Both the current status and the resulting status are unstarted (`backlog` or `todo`).
 * - `executionState` is `null` or `idle`.
 * - Issue has a `projectId` and its current `executionPolicy` matches that
 *   project's `defaultIssueExecutionPolicy` (ignoring generated stage/participant UUIDs).
 * - Issue has zero recorded `issue_execution_decisions`.
 * - Issue has zero attached/owned pull requests (work products, PR plugin
 *   entities, or structured PR external object mentions).
 *
 * Short-circuits with `null` (zero DB queries) when any cheap precondition fails.
 */
export async function evaluateInheritedExecutionPolicyClearOnHumanHandoff(
  db: Pick<Db, "select">,
  input: {
    companyId: string;
    issueId: string;
    projectId: string | null | undefined;
    currentStatus: string;
    requestedStatus: string | undefined;
    currentAssigneeAgentId: string | null | undefined;
    currentAssigneeUserId: string | null | undefined;
    requestedAssigneeAgentId: string | null | undefined;
    requestedAssigneeUserId: string | null | undefined;
    explicitExecutionPolicyProvided: boolean;
    previousPolicy: IssueExecutionPolicy | null;
    existingExecutionState: IssueExecutionState | null;
  },
): Promise<InheritedExecutionPolicyClearDecision | null> {
  if (input.explicitExecutionPolicyProvided) return null;
  if (!input.previousPolicy || input.previousPolicy.stages.length === 0) return null;
  if (!input.projectId) return null;

  const requestedUserId =
    typeof input.requestedAssigneeUserId === "string" && input.requestedAssigneeUserId.trim().length > 0
      ? input.requestedAssigneeUserId.trim()
      : null;
  if (!requestedUserId) return null;

  const effectiveAgentId =
    input.requestedAssigneeAgentId === undefined
      ? (input.currentAssigneeAgentId ?? null)
      : input.requestedAssigneeAgentId;
  if (effectiveAgentId !== null) return null;

  const assigneeChanging =
    input.currentAssigneeUserId !== requestedUserId || Boolean(input.currentAssigneeAgentId);
  if (!assigneeChanging) return null;

  const effectiveStatus = input.requestedStatus ?? input.currentStatus;
  if (
    !UNSTARTED_ISSUE_STATUSES.has(input.currentStatus) ||
    !UNSTARTED_ISSUE_STATUSES.has(effectiveStatus)
  ) {
    return null;
  }

  if (input.existingExecutionState !== null && input.existingExecutionState.status !== "idle") {
    return null;
  }

  const projectRows = await db
    .select({ executionWorkspacePolicy: projects.executionWorkspacePolicy })
    .from(projects)
    .where(and(eq(projects.id, input.projectId), eq(projects.companyId, input.companyId)));
  const projectRow = Array.isArray(projectRows) ? projectRows[0] : null;
  const projectDefault =
    parseProjectExecutionWorkspacePolicy(projectRow?.executionWorkspacePolicy)?.defaultIssueExecutionPolicy ??
    null;
  if (!executionPolicyMatchesProjectDefault(input.previousPolicy, projectDefault)) {
    return null;
  }

  const decisionRows = await db
    .select({ id: issueExecutionDecisions.id })
    .from(issueExecutionDecisions)
    .where(
      and(
        eq(issueExecutionDecisions.companyId, input.companyId),
        eq(issueExecutionDecisions.issueId, input.issueId),
      ),
    )
    .limit(1);
  if (Array.isArray(decisionRows) && decisionRows.length > 0) {
    return null;
  }

  const ownedPullRequests = await findIssueOwnedPullRequests(db, {
    companyId: input.companyId,
    issueId: input.issueId,
  });
  if (ownedPullRequests.length > 0) {
    return null;
  }

  return {
    projectId: input.projectId,
    assigneeUserId: requestedUserId,
    clearedStageIds: input.previousPolicy.stages.map((stage) => stage.id),
  };
}

export function buildInheritedExecutionPolicyClearedActivityDetails(input: {
  identifier: string | null | undefined;
  cleared: InheritedExecutionPolicyClearDecision;
}) {
  return {
    identifier: input.identifier ?? null,
    reason: "reassigned_unstarted_non_pr_issue_to_human",
    projectId: input.cleared.projectId,
    assigneeUserId: input.cleared.assigneeUserId,
    clearedStageIds: input.cleared.clearedStageIds,
  };
}
