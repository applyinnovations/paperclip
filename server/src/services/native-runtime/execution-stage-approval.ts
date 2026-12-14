import { and, eq, inArray } from "drizzle-orm";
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

/**
 * A stage decision this run recorded and handed off from, or null. Read from
 * the saved decision rows the issue's execution state references, never from
 * the model's report. Covers intermediate approvals and change requests that
 * `executionStageApprovalByRun` (final-stage completion authority) excludes.
 */
export async function executionStageDecisionByRun(
  db: Db,
  run: { id: string; companyId: string; agentId: string },
  issue: { id: string; executionState: unknown },
): Promise<{ id: string; stageId: string; stageType: string; outcome: string } | null> {
  const state = issue.executionState && typeof issue.executionState === "object"
    ? issue.executionState as Record<string, unknown> : {};
  if (state.status !== "completed" && state.status !== "pending" && state.status !== "changes_requested") return null;
  const participant = state.currentParticipant && typeof state.currentParticipant === "object"
    ? state.currentParticipant as Record<string, unknown> : null;
  // Still the active participant: this run has not handed the stage off.
  if (state.status === "pending" && participant?.type === "agent" && participant.agentId === run.agentId) return null;
  const candidateIds = [...new Set(
    [state.lastDecisionId, ...(Array.isArray(state.cycleDecisionIds) ? state.cycleDecisionIds : [])]
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  )];
  if (candidateIds.length === 0) return null;
  const [decision] = await db.select({
    id: issueExecutionDecisions.id,
    stageId: issueExecutionDecisions.stageId,
    stageType: issueExecutionDecisions.stageType,
    outcome: issueExecutionDecisions.outcome,
  }).from(issueExecutionDecisions).where(and(
    inArray(issueExecutionDecisions.id, candidateIds),
    eq(issueExecutionDecisions.companyId, run.companyId),
    eq(issueExecutionDecisions.issueId, issue.id),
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
