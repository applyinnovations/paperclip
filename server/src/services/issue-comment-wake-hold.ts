import type { IssueRecoveryAction } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";

type HoldingRecoveryAction = Pick<IssueRecoveryAction, "kind" | "ownerType" | "ownerUserId">;

/**
 * Whether an active recovery action holds its blocked task for someone other
 * than the assignee: a board or person owns it, or the task's workspace failed
 * validation (its source is quarantined, held or broken). A run started while
 * such a hold stands can only fail into the same hold again.
 */
export function recoveryActionHoldsCommentWake(action: HoldingRecoveryAction | null | undefined): boolean {
  if (!action) return false;
  return action.ownerType === "board"
    || action.ownerType === "user"
    || Boolean(action.ownerUserId)
    || action.kind === "workspace_validation";
}

/**
 * Whether another agent's plain comment (no `resume: true`) on a blocked task
 * should be saved without waking the assignee, because the block is held by an
 * active board/person/workspace recovery action or by unresolved first-class
 * blockers. Waking the assignee there starts a run that cannot do the work, and
 * the live run makes the assigned-work sweep lift the block
 * (`blocked_with_live_run`) past the hold.
 *
 * People's comments and explicit resume requests are not affected: they keep
 * their own reopen, interaction and blocker gates. A lookup failure keeps the
 * wake, as before this check.
 */
export async function agentCommentWakeHeldByIssueBlock(input: {
  actorType: string;
  resumeRequested: boolean;
  issue: { id: string; companyId: string; status: string | null | undefined };
  recoveryActions: {
    getActiveForIssue: (companyId: string, issueId: string) => Promise<HoldingRecoveryAction | null>;
  };
  issues: {
    getDependencyReadiness: (issueId: string) => Promise<{ unresolvedBlockerCount: number }>;
  };
}): Promise<boolean> {
  const { issue } = input;
  if (input.actorType !== "agent" || input.resumeRequested || issue.status !== "blocked") return false;
  try {
    if (recoveryActionHoldsCommentWake(await input.recoveryActions.getActiveForIssue(issue.companyId, issue.id))) {
      return true;
    }
    return (await input.issues.getDependencyReadiness(issue.id)).unresolvedBlockerCount > 0;
  } catch (error) {
    logger.warn({ err: error, issueId: issue.id }, "could not read the task's block before an agent comment wake");
    return false;
  }
}
