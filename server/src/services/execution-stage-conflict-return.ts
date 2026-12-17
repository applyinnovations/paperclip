import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents } from "@paperclipai/db";
import type {
  IssueExecutionDecisionInput,
  IssueExecutionPolicy,
  IssueExecutionStage,
  IssueExecutionStagePrincipal,
  IssueExecutionState,
} from "@paperclipai/shared";
import { findIssueOwnedPullRequests } from "./issue-linked-pull-requests.js";

/**
 * Narrow, audited rework-return seam for conflicting `in_review` PR issues
 * (APP-5697).
 *
 * When an `in_review` PR issue is held on a pending execution stage — either
 * in an exhausted-round `escalatedHold` or awaiting a Board `approval` stage —
 * and its PR becomes `CONFLICTING`/`DIRTY`, a company's CTO, Flow Coordinator,
 * or an agent above the `returnAssignee` or target agent in the reporting chain
 * may return the issue backward to `status: "todo"` assigned to an agent (such
 * as Merge Resolver or the `returnAssignee`) with a non-empty comment.
 *
 * Security invariants enforced here:
 * - `executionPolicy` is never modified, weakened, waived, or stripped.
 * - Never allows `status: "done"`, `decision: "approve"`, `decision: "request_changes"`,
 *   returning to a human user, unassigning, or omitting the explanatory comment.
 * - Resets `executionState` cleanly to `changes_requested` at stage 0 with
 *   `completedStageIds: []`, `cycleDecisionIds: []`, `changesRequestedCount: 0`,
 *   and `returnAssignee` updated to the target agent so every review and
 *   approval stage must be re-earned from scratch after the conflict is fixed.
 * - Callers record `EXECUTION_STAGE_RETURNED_FOR_REWORK_ACTION` in `activity_log`.
 *
 * Kept in its own module so `issue-execution-policy.ts` and `routes/issues.ts`
 * carry only a single thin call each.
 */

export const EXECUTION_STAGE_RETURNED_FOR_REWORK_ACTION =
  "issue.execution_stage_returned_for_rework";

const FLOW_COORDINATOR_NAME = "flow coordinator";

export type ConflictReturnAuthority =
  | "cto"
  | "flow_coordinator"
  | "return_assignee_manager"
  | "target_agent_manager";

export interface ExecutionStageConflictReturnGrant {
  actorAgentId: string;
  authority: ConflictReturnAuthority;
  targetAgentId: string;
}

export interface ExecutionStageReturnedForReworkAudit {
  actingAgentId: string;
  authority: ConflictReturnAuthority;
  priorStageId: string;
  priorStageType: IssueExecutionStage["type"];
  priorParticipant: IssueExecutionStagePrincipal;
  wasEscalatedHold: boolean;
  previousReturnAssignee: IssueExecutionStagePrincipal | null;
  targetAgentId: string;
  comment: string;
}

type RequestedAssigneePatchLike = {
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
};

function principalsMatch(
  left: IssueExecutionStagePrincipal | null | undefined,
  right: IssueExecutionStagePrincipal | null | undefined,
): boolean {
  if (!left || !right || left.type !== right.type) return false;
  return left.type === "agent"
    ? Boolean(left.agentId) && left.agentId === right.agentId
    : Boolean(left.userId) && left.userId === right.userId;
}

function policyHasRequireReviewedSha(policy: IssueExecutionPolicy | null | undefined): boolean {
  return Boolean(policy?.stages.some((stage) => stage.requireReviewedSha === true));
}

function resolveTargetAgentId(input: {
  requestedAssigneePatch: RequestedAssigneePatchLike;
  returnAssignee: IssueExecutionStagePrincipal | null | undefined;
}): string | null {
  const { requestedAssigneePatch, returnAssignee } = input;
  // Returning to a human user is never allowed through this path.
  if (
    typeof requestedAssigneePatch.assigneeUserId === "string" &&
    requestedAssigneePatch.assigneeUserId.trim().length > 0
  ) {
    return null;
  }
  // Explicit unassignment is never allowed through this path.
  if (requestedAssigneePatch.assigneeAgentId === null) {
    return null;
  }
  if (
    typeof requestedAssigneePatch.assigneeAgentId === "string" &&
    requestedAssigneePatch.assigneeAgentId.trim().length > 0
  ) {
    return requestedAssigneePatch.assigneeAgentId.trim();
  }
  if (returnAssignee?.type === "agent" && returnAssignee.agentId?.trim()) {
    return returnAssignee.agentId.trim();
  }
  return null;
}

async function isAboveInChainOfCommand(
  db: Pick<Db, "select">,
  input: { companyId: string; managerAgentId: string; agentId: string },
): Promise<boolean> {
  const visited = new Set<string>([input.agentId]);
  let currentId: string | null = input.agentId;
  while (currentId && visited.size <= 50) {
    const rows = await db
      .select({ reportsTo: agents.reportsTo })
      .from(agents)
      .where(and(eq(agents.companyId, input.companyId), eq(agents.id, currentId)));
    const row = Array.isArray(rows) ? rows[0] : null;
    const managerId: string | null = row?.reportsTo ?? null;
    if (!managerId || visited.has(managerId)) return false;
    if (managerId === input.managerAgentId) return true;
    visited.add(managerId);
    currentId = managerId;
  }
  return false;
}

async function resolveConflictReturnAuthority(
  db: Pick<Db, "select">,
  input: {
    companyId: string;
    actorAgentId: string;
    returnAssigneeAgentId: string | null;
    targetAgentId: string;
  },
): Promise<ConflictReturnAuthority | null> {
  const rows = await db
    .select({ id: agents.id, role: agents.role, name: agents.name })
    .from(agents)
    .where(and(eq(agents.companyId, input.companyId), eq(agents.id, input.actorAgentId)));
  const actorRow = Array.isArray(rows) ? rows[0] : null;
  if (!actorRow) return null;

  if (actorRow.role === "cto") return "cto";
  if (typeof actorRow.name === "string" && actorRow.name.trim().toLowerCase() === FLOW_COORDINATOR_NAME) {
    return "flow_coordinator";
  }
  if (
    input.returnAssigneeAgentId &&
    input.returnAssigneeAgentId !== input.actorAgentId &&
    (await isAboveInChainOfCommand(db, {
      companyId: input.companyId,
      managerAgentId: input.actorAgentId,
      agentId: input.returnAssigneeAgentId,
    }))
  ) {
    return "return_assignee_manager";
  }
  if (
    input.targetAgentId !== input.actorAgentId &&
    (await isAboveInChainOfCommand(db, {
      companyId: input.companyId,
      managerAgentId: input.actorAgentId,
      agentId: input.targetAgentId,
    }))
  ) {
    return "target_agent_manager";
  }
  return null;
}

/**
 * Resolves `conflictReturnGrant` for `applyIssueExecutionPolicyTransition` when
 * an authorized agent (CTO, Flow Coordinator, or manager of `returnAssignee` /
 * target agent) is returning a pending `in_review` PR issue backward to
 * `status: "todo"` assigned to an agent with a non-empty comment and without
 * altering `executionPolicy`.
 *
 * Short-circuits with `{}` (zero DB queries) for every request that does not
 * match this exact transition shape. Spread the result into the transition input.
 */
export async function loadExecutionStageConflictReturnGrant(
  db: Pick<Db, "select">,
  input: {
    companyId: string;
    issueId: string;
    issueStatus: string;
    policy: IssueExecutionPolicy | null;
    executionState: IssueExecutionState | null;
    actorAgentId: string | null | undefined;
    requestedStatus: string | undefined;
    decision: IssueExecutionDecisionInput | undefined;
    requestedAssigneePatch: RequestedAssigneePatchLike;
    commentBody: string | null | undefined;
    executionPolicyProvided: boolean;
  },
): Promise<{ conflictReturnGrant?: ExecutionStageConflictReturnGrant }> {
  if (!input.actorAgentId) return {};
  if (input.issueStatus !== "in_review") return {};
  if (input.requestedStatus !== "todo") return {};
  if (input.decision !== undefined) return {};
  if (input.executionPolicyProvided) return {};
  if (!input.commentBody?.trim()) return {};
  if (!input.policy || input.policy.stages.length === 0) return {};

  const state = input.executionState;
  if (!state || state.status !== "pending" || !state.currentStageId) return {};
  const activeStage = input.policy.stages.find((stage) => stage.id === state.currentStageId);
  if (!activeStage) return {};

  // Active stage participants already have the structured `request_changes` path
  // and must not bypass it through conflict-return.
  const actorPrincipal: IssueExecutionStagePrincipal = {
    type: "agent",
    agentId: input.actorAgentId,
    userId: null,
  };
  if (principalsMatch(state.currentParticipant, actorPrincipal)) return {};

  const targetAgentId = resolveTargetAgentId({
    requestedAssigneePatch: input.requestedAssigneePatch,
    returnAssignee: state.returnAssignee,
  });
  if (!targetAgentId) return {};

  if (!policyHasRequireReviewedSha(input.policy)) {
    const ownedPullRequests = await findIssueOwnedPullRequests(db, {
      companyId: input.companyId,
      issueId: input.issueId,
    });
    if (ownedPullRequests.length === 0) return {};
  }

  const returnAssigneeAgentId =
    state.returnAssignee?.type === "agent" ? (state.returnAssignee.agentId ?? null) : null;
  const authority = await resolveConflictReturnAuthority(db, {
    companyId: input.companyId,
    actorAgentId: input.actorAgentId,
    returnAssigneeAgentId,
    targetAgentId,
  });
  if (!authority) return {};

  return {
    conflictReturnGrant: {
      actorAgentId: input.actorAgentId,
      authority,
      targetAgentId,
    },
  };
}

/**
 * Pure transition builder called from `applyIssueExecutionStageTransition` when
 * a verified `conflictReturnGrant` is present on a pending stage held by
 * another participant. Re-validates all transition invariants synchronously so
 * unit callers cannot bypass them either.
 *
 * Returns `null` if any invariant does not hold, causing the caller to fall
 * through to its normal fail-closed 422 rejection.
 */
export function buildExecutionStageConflictReturnTransition(input: {
  grant: ExecutionStageConflictReturnGrant | null | undefined;
  actor: IssueExecutionStagePrincipal | null;
  issueStatus: string;
  policy: IssueExecutionPolicy;
  activeStage: IssueExecutionStage;
  existingState: IssueExecutionState | null;
  currentParticipant: IssueExecutionStagePrincipal;
  escalatedHold: boolean;
  requestedStatus: string | undefined;
  requestedDecision: IssueExecutionDecisionInput | undefined;
  requestedAssigneePatch: RequestedAssigneePatchLike;
  commentBody: string | null | undefined;
}): {
  patch: Record<string, unknown>;
  returnedForRework: ExecutionStageReturnedForReworkAudit;
} | null {
  const { grant } = input;
  if (!grant) return null;
  if (input.actor?.type !== "agent" || input.actor.agentId !== grant.actorAgentId) return null;
  if (principalsMatch(input.currentParticipant, input.actor)) return null;
  if (input.issueStatus !== "in_review") return null;
  if (input.requestedStatus !== "todo") return null;
  if (input.requestedDecision !== undefined) return null;
  const trimmedComment = input.commentBody?.trim();
  if (!trimmedComment) return null;
  if (!input.existingState || input.existingState.status !== "pending") return null;
  if (input.policy.stages.length === 0) return null;

  const resolvedTarget = resolveTargetAgentId({
    requestedAssigneePatch: input.requestedAssigneePatch,
    returnAssignee: input.existingState.returnAssignee,
  });
  if (!resolvedTarget || resolvedTarget !== grant.targetAgentId) return null;

  const targetPrincipal: IssueExecutionStagePrincipal = {
    type: "agent",
    agentId: grant.targetAgentId,
    userId: null,
  };
  const firstStage = input.policy.stages[0]!;
  const nextExecutionState: IssueExecutionState = {
    status: "changes_requested",
    currentStageId: firstStage.id,
    currentStageAttemptId: null,
    currentStageIndex: 0,
    currentStageType: firstStage.type,
    currentParticipant: null,
    returnAssignee: targetPrincipal,
    reviewRequest: null,
    completedStageIds: [],
    lastDecisionId: input.existingState.lastDecisionId ?? null,
    lastDecisionOutcome: "changes_requested",
    monitor: input.existingState.monitor ?? null,
    changesRequestedCount: 0,
    cycleDecisionIds: [],
    ...(input.existingState.completionRequested !== undefined
      ? { completionRequested: input.existingState.completionRequested }
      : {}),
  };

  return {
    patch: {
      status: "todo",
      assigneeAgentId: targetPrincipal.agentId,
      assigneeUserId: null,
      executionState: nextExecutionState,
    },
    returnedForRework: {
      actingAgentId: grant.actorAgentId,
      authority: grant.authority,
      priorStageId: input.activeStage.id,
      priorStageType: input.activeStage.type,
      priorParticipant: input.currentParticipant,
      wasEscalatedHold: input.escalatedHold,
      previousReturnAssignee: input.existingState.returnAssignee ?? null,
      targetAgentId: grant.targetAgentId,
      comment: trimmedComment,
    },
  };
}

export function buildExecutionStageReturnedForReworkActivityDetails(input: {
  identifier: string | null | undefined;
  audit: ExecutionStageReturnedForReworkAudit;
  commentId: string | null;
}) {
  return {
    identifier: input.identifier ?? null,
    actingAgentId: input.audit.actingAgentId,
    authority: input.audit.authority,
    priorStageId: input.audit.priorStageId,
    priorStageType: input.audit.priorStageType,
    priorParticipant: input.audit.priorParticipant,
    wasEscalatedHold: input.audit.wasEscalatedHold,
    previousReturnAssignee: input.audit.previousReturnAssignee,
    newAssigneeAgentId: input.audit.targetAgentId,
    comment: input.audit.comment,
    commentId: input.commentId,
  };
}
