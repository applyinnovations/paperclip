import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents } from "@paperclipai/db";
import type { IssueExecutionStage } from "@paperclipai/shared";
import { findIssueAttachedPullRequests } from "./issue-linked-pull-requests.js";

/**
 * A recorded way out of a `requireReviewedSha` review stage on an issue that
 * has no pull request (APP-3779).
 *
 * An ops, incident or coordination issue created under a build issue inherits
 * the project's SHA-flagged review stage. When a comment merely references
 * someone else's PR, the no-PR `Reviewed-SHA` waiver (fail-closed on any PR
 * URL) can't apply, and agents may not remove unsatisfied stages, so the issue
 * is stranded. The CTO may drop such a stage in a PATCH that records why.
 *
 * Kept out of `issue-execution-policy-guards.ts` so the guard carries a single
 * call; every condition lives here.
 */

export const EXECUTION_POLICY_STAGE_WAIVED_ACTION = "issue.execution_policy_stage_waived";

export type ExecutionPolicyStageWaiverRefusal =
  | "not_cto"
  | "stage_not_sha_review"
  | "reason_required"
  | "has_pull_request";

export type ExecutionPolicyStageWaiverRequest = {
  actorAgentId: string | null | undefined;
  commentBody: string | null | undefined;
};

/**
 * Decide whether the acting agent may drop `stages` (unsatisfied required
 * stages its PATCH removes). Allowed only when the actor is the company's CTO
 * agent, every stage is a `review` stage with `requireReviewedSha: true`, the
 * PATCH carries a non-empty comment, and the issue has no `pull_request` work
 * product or PR-shaped plugin entity. Free-text PR URLs don't count.
 */
export async function evaluateExecutionPolicyStageWaiver(
  db: Pick<Db, "select">,
  input: ExecutionPolicyStageWaiverRequest & {
    companyId: string;
    issueId: string;
    stages: ReadonlyArray<Pick<IssueExecutionStage, "id" | "type" | "requireReviewedSha">>;
  },
): Promise<{ allowed: true } | { allowed: false; reason: ExecutionPolicyStageWaiverRefusal }> {
  if (!input.actorAgentId || !(await isCompanyCto(db, input.companyId, input.actorAgentId))) {
    return { allowed: false, reason: "not_cto" };
  }
  if (
    input.stages.length === 0 ||
    input.stages.some((stage) => stage.type !== "review" || stage.requireReviewedSha !== true)
  ) {
    return { allowed: false, reason: "stage_not_sha_review" };
  }
  if (!input.commentBody?.trim()) return { allowed: false, reason: "reason_required" };
  const pullRequests = await findIssueAttachedPullRequests(db, {
    companyId: input.companyId,
    issueId: input.issueId,
  });
  if (pullRequests.length > 0) return { allowed: false, reason: "has_pull_request" };
  return { allowed: true };
}

async function isCompanyCto(db: Pick<Db, "select">, companyId: string, agentId: string): Promise<boolean> {
  const rows = await db
    .select({ role: agents.role })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)));
  return Array.isArray(rows) && rows.some((row) => row?.role === "cto");
}
