import type { IssueExecutionStagePrincipal, IssueExecutionState } from "@paperclipai/shared";

/**
 * Repair for review stages started without a return assignee (APP-3503).
 *
 * Kept out of `issue-execution-policy.ts` so the upstream request-changes
 * branch only swaps `existingState` for the value returned here.
 *
 * Before APP-3503, the workflow-start path stored `returnAssignee: null` when
 * an unassigned issue moved to `in_review`. The reviewer's request for changes
 * then failed with 422 and only a board override could clear it. When the
 * stored return assignee is null, changes go back to the issue creator: the
 * user first, then the agent. The result is saved as the return assignee.
 */
export type IssueCreatorLike = {
  createdByUserId?: string | null;
  createdByAgentId?: string | null;
};

export function issueCreatorPrincipal(issue: IssueCreatorLike): IssueExecutionStagePrincipal | null {
  const userId = issue.createdByUserId?.trim();
  if (userId) return { type: "user", agentId: null, userId };
  const agentId = issue.createdByAgentId?.trim();
  if (agentId) return { type: "agent", agentId, userId: null };
  return null;
}

/**
 * Returns the state with a non-null return assignee, or null when there is no
 * state or no principal to return the changes to.
 */
export function withChangesReturnAssignee(
  state: IssueExecutionState | null | undefined,
  issue: IssueCreatorLike,
): (IssueExecutionState & { returnAssignee: IssueExecutionStagePrincipal }) | null {
  if (!state) return null;
  const returnAssignee = state.returnAssignee ?? issueCreatorPrincipal(issue);
  if (!returnAssignee) return null;
  return { ...state, returnAssignee };
}

function callerExplicitlyChangedAssignee(input: {
  currentAssignee: IssueExecutionStagePrincipal | null;
  requestedAssigneePatch: {
    assigneeAgentId?: string | null;
    assigneeUserId?: string | null;
  };
}): boolean {
  const { requestedAssigneePatch, currentAssignee } = input;
  const agentProvided = requestedAssigneePatch.assigneeAgentId !== undefined;
  const userProvided = requestedAssigneePatch.assigneeUserId !== undefined;
  if (!agentProvided && !userProvided) return false;
  if (requestedAssigneePatch.assigneeAgentId) return true;
  const currentUserId = currentAssignee?.type === "user" ? currentAssignee.userId : null;
  if (requestedAssigneePatch.assigneeUserId && requestedAssigneePatch.assigneeUserId !== currentUserId) {
    return true;
  }
  if (
    (userProvided && requestedAssigneePatch.assigneeUserId === null) ||
    (agentProvided && requestedAssigneePatch.assigneeAgentId === null && !requestedAssigneePatch.assigneeUserId)
  ) {
    return true;
  }
  return false;
}

/**
 * When an issue leaves an approval or review stage (or carries a recorded agent
 * `returnAssignee`) and moves to `in_progress` or `todo` without the caller
 * explicitly choosing a new agent, a different user, or an explicit
 * unassignment, restore `assigneeAgentId` and clear `assigneeUserId` atomically
 * so the implementing agent wakes immediately.
 */
export function restoreAgentReturnAssigneePatch(input: {
  requestedStatus?: string;
  currentStatus?: string;
  currentAssignee: IssueExecutionStagePrincipal | null;
  requestedAssigneePatch: {
    assigneeAgentId?: string | null;
    assigneeUserId?: string | null;
  };
  existingState: IssueExecutionState | null;
  issue: IssueCreatorLike;
  leavingStage: boolean;
}): { assigneeAgentId: string; assigneeUserId: null } | null {
  if (input.requestedStatus !== "in_progress" && input.requestedStatus !== "todo") {
    return null;
  }
  if (callerExplicitlyChangedAssignee(input)) {
    return null;
  }
  const candidate =
    input.existingState?.returnAssignee ??
    (input.leavingStage ? issueCreatorPrincipal(input.issue) : null);
  if (!candidate || candidate.type !== "agent" || !candidate.agentId) {
    return null;
  }
  if (
    input.currentAssignee?.type === "agent" &&
    input.currentAssignee.agentId === candidate.agentId
  ) {
    return null;
  }
  if (!input.leavingStage) {
    const statusChanging = input.currentStatus !== input.requestedStatus;
    const heldByUserOrReview =
      input.currentAssignee?.type === "user" || input.currentStatus === "in_review";
    if (!statusChanging || !heldByUserOrReview) {
      return null;
    }
  }
  return {
    assigneeAgentId: candidate.agentId,
    assigneeUserId: null,
  };
}
