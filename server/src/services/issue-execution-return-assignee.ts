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
