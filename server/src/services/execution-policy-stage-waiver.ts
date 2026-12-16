import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents } from "@paperclipai/db";
import type { IssueExecutionStage } from "@paperclipai/shared";
import { isBoardApprovalStage } from "./issue-execution-policy.js";
import { findIssueAttachedPullRequests } from "./issue-linked-pull-requests.js";

/**
 * Recorded CTO waiver paths for removing unsatisfied execution-policy stages:
 *
 * 1. APP-3779: drop a `requireReviewedSha` review stage on an issue with no
 *    attached pull request, with a recorded reason.
 * 2. APP-4682: drop a misrouted agent-added Board `approval` stage (user
 *    participants, `addedBy.type === "agent"`, no `boardDecisionRef`) even
 *    when the issue has an attached pull request, with a recorded reason.
 *    Board-, plugin-, project-default-, legacy (no `addedBy`), and
 *    `boardDecisionRef`-carrying stages fail closed.
 *
 * Kept out of `issue-execution-policy-guards.ts` so the guard carries a single
 * call; every condition lives here.
 */

export const EXECUTION_POLICY_STAGE_WAIVED_ACTION = "issue.execution_policy_stage_waived";

export type ExecutionPolicyStageWaiverRefusal =
  | "not_cto"
  | "stage_not_sha_review"
  | "stage_not_agent_added"
  | "reason_required"
  | "has_pull_request";

export type ExecutionPolicyStageWaiverRequest = {
  actorAgentId: string | null | undefined;
  commentBody: string | null | undefined;
};

/**
 * Decide whether the acting agent may drop `stages` (unsatisfied required
 * stages its PATCH removes). Allowed only when the actor is the company's CTO
 * agent, the PATCH carries a non-empty comment, and every removed stage is
 * either:
 * - a `review` stage with `requireReviewedSha: true` (and the issue has no
 *   `pull_request` work product or PR-shaped plugin entity), or
 * - a Board `approval` stage (user participants) with `addedBy.type === "agent"`
 *   and no `boardDecisionRef` (allowed even if the issue has a pull request).
 */
export async function evaluateExecutionPolicyStageWaiver(
  db: Pick<Db, "select">,
  input: ExecutionPolicyStageWaiverRequest & {
    companyId: string;
    issueId: string;
    stages: ReadonlyArray<
      Pick<
        IssueExecutionStage,
        "id" | "type" | "requireReviewedSha" | "participants" | "addedBy" | "boardDecisionRef"
      >
    >;
  },
): Promise<{ allowed: true } | { allowed: false; reason: ExecutionPolicyStageWaiverRefusal }> {
  if (!input.actorAgentId || !(await isCompanyCto(db, input.companyId, input.actorAgentId))) {
    return { allowed: false, reason: "not_cto" };
  }
  if (input.stages.length === 0) {
    return { allowed: false, reason: "stage_not_sha_review" };
  }
  let requiresNoPullRequest = false;
  for (const stage of input.stages) {
    if (isBoardApprovalStage(stage)) {
      if (stage.addedBy?.type !== "agent" || Boolean(stage.boardDecisionRef)) {
        return { allowed: false, reason: "stage_not_agent_added" };
      }
      continue;
    }
    if (stage.type === "review" && stage.requireReviewedSha === true) {
      requiresNoPullRequest = true;
      continue;
    }
    return { allowed: false, reason: "stage_not_sha_review" };
  }
  if (!input.commentBody?.trim()) return { allowed: false, reason: "reason_required" };
  if (requiresNoPullRequest) {
    const pullRequests = await findIssueAttachedPullRequests(db, {
      companyId: input.companyId,
      issueId: input.issueId,
    });
    if (pullRequests.length > 0) return { allowed: false, reason: "has_pull_request" };
  }
  return { allowed: true };
}

async function isCompanyCto(db: Pick<Db, "select">, companyId: string, agentId: string): Promise<boolean> {
  const rows = await db
    .select({ role: agents.role })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)));
  return Array.isArray(rows) && rows.some((row) => row?.role === "cto");
}
