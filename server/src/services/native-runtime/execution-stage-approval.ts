import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueExecutionDecisions } from "@paperclipai/db";

/**
 * The approval this run recorded that completed the issue's final
 * execution-policy stage, or null. Read from the saved decision row, never
 * from the model's report.
 */
export async function executionStageApprovalByRun(
  db: Db,
  run: { id: string; companyId: string; agentId: string },
  issue: { id: string; executionState: unknown },
): Promise<{ id: string; stageId: string; stageType: string } | null> {
  const state = issue.executionState && typeof issue.executionState === "object"
    ? issue.executionState as Record<string, unknown> : {};
  if (state.status !== "completed" || state.lastDecisionOutcome !== "approved" || typeof state.lastDecisionId !== "string") return null;
  const [decision] = await db.select({
    id: issueExecutionDecisions.id,
    stageId: issueExecutionDecisions.stageId,
    stageType: issueExecutionDecisions.stageType,
  }).from(issueExecutionDecisions).where(and(
    eq(issueExecutionDecisions.id, state.lastDecisionId),
    eq(issueExecutionDecisions.companyId, run.companyId),
    eq(issueExecutionDecisions.issueId, issue.id),
    eq(issueExecutionDecisions.outcome, "approved"),
    eq(issueExecutionDecisions.actorAgentId, run.agentId),
    eq(issueExecutionDecisions.createdByRunId, run.id),
  )).limit(1);
  return decision ?? null;
}

/** Whether this run recorded the approval that completed the final stage. */
export async function executionStageApprovedByRun(
  db: Db,
  run: { id: string; companyId: string; agentId: string },
  issue: { id: string; executionState: unknown },
): Promise<boolean> {
  return (await executionStageApprovalByRun(db, run, issue)) !== null;
}
