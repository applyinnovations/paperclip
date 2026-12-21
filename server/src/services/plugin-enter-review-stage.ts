import { and, eq, inArray, ne } from "drizzle-orm";
import {
  agents, approvals, heartbeatRuns, issueApprovals, issueRecoveryActions, issueRelations,
  issues, issueThreadInteractions, toolActionRequests, type Db,
} from "@paperclipai/db";
import type { PluginIssueEnterReviewStageInput, PluginIssueEnterReviewStageResult } from "@paperclipai/plugin-sdk";
import type { Issue } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { evaluateAgentInvokabilityFromDb } from "./agent-invokability.js";
import { budgetServiceInTransaction } from "./budgets.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { parseHeartbeatPolicy } from "./heartbeat/timer-policy.js";
import { attributeBlock, latestBlockEntry } from "./interruption-block-release.js";
import {
  applyIssueExecutionPolicyTransition, assigneePrincipal, normalizeIssueExecutionPolicy, parseIssueExecutionState, stageParticipantKey,
} from "./issue-execution-policy.js";
import { issueService } from "./issues.js";
import { issueTreeControlService } from "./issue-tree-control.js";
import { assertEnteredReviewStageHasActiveParticipants } from "./review-stage-participants.js";
import { loadStageParticipantLoads } from "./stage-participant-loads.js";

type Row = typeof issues.$inferSelect;
type Result = PluginIssueEnterReviewStageResult;
type Refusal = Omit<Extract<Result, { outcome: "refused" }>, "issue">;
type Transition = Refusal | { outcome: "already_in_review" } | Omit<Extract<Result, { outcome: "entered" }>, "issue">;
type Host = {
  pluginId: string;
  readable: (issue: Row, tx: Db) => Promise<boolean>;
  activityDetails: (details: Record<string, unknown>) => Record<string, unknown>;
  wake: (issue: Issue, agentId: string, reason: string, source: string) => Promise<string | null>;
};

async function findHold(tx: Db, issue: Row): Promise<Refusal["refusalCode"] | null> {
  const { companyId, id } = issue;
  if (issue.assigneeUserId !== null) return "human_assigned";
  if (await issueTreeControlService(tx).getActivePauseHoldGate(companyId, id)) return "subtree_pause_hold";

  // Do not use plugin-visible summaries. A private dependency still blocks entry.
  const [blocker] = await tx.select({ id: issueRelations.id }).from(issueRelations)
    .innerJoin(issues, eq(issues.id, issueRelations.issueId))
    .where(and(eq(issueRelations.companyId, companyId), eq(issues.companyId, companyId),
      eq(issueRelations.relatedIssueId, id), eq(issueRelations.type, "blocks"), ne(issues.status, "done"))).limit(1);
  if (blocker) return "unresolved_dependencies";
  const [interaction] = await tx.select({ id: issueThreadInteractions.id }).from(issueThreadInteractions)
    .where(and(eq(issueThreadInteractions.companyId, companyId), eq(issueThreadInteractions.issueId, id),
      eq(issueThreadInteractions.status, "pending"), eq(issueThreadInteractions.effectiveResolverPolicy, "human_only"))).limit(1);
  if (interaction) return "human_hold_pending_interaction";
  const [request] = await tx.select({ id: toolActionRequests.id }).from(toolActionRequests)
    .where(and(eq(toolActionRequests.companyId, companyId), eq(toolActionRequests.issueId, id),
      inArray(toolActionRequests.status, ["pending", "approved", "executing"]))).limit(1);
  if (request) return "human_hold_pending_interaction";
  const [approval] = await tx.select({ id: approvals.id }).from(issueApprovals)
    .innerJoin(approvals, eq(approvals.id, issueApprovals.approvalId))
    .where(and(eq(issueApprovals.companyId, companyId), eq(issueApprovals.issueId, id),
      eq(approvals.companyId, companyId), eq(approvals.status, "pending"))).limit(1);
  if (approval) return "human_hold_pending_approval";
  const runIds = [issue.executionRunId, issue.checkoutRunId].filter((id): id is string => id !== null);
  if (runIds.length) {
    const [live] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, runIds),
        inArray(heartbeatRuns.status, ["queued", "running"]))).limit(1);
    if (live) return "active_execution_in_progress";
  }
  if (issue.status === "blocked" && issue.unblockDescriptor) {
    const owner = issue.unblockDescriptor.owner;
    return owner === "board" || (owner && typeof owner === "object" &&
      ("userId" in owner || ("kind" in owner && owner.kind === "user"))) ? "human_hold" : "explicit_blocker_hold";
  }
  return null;
}

async function enterLocked(tx: Db, input: PluginIssueEnterReviewStageInput, host: Host,
  reason: string, publications: ActivityPublication[]): Promise<Transition> {
  const { companyId, issueId } = input;
  const where = and(eq(issues.id, issueId), eq(issues.companyId, companyId));
  const [issue] = await tx.select().from(issues).where(where).for("update");
  if (!issue || !await host.readable(issue, tx)) throw new Error("Issue not found");
  const existing = parseIssueExecutionState(issue.executionState);
  const refuse = (refusalCode: Refusal["refusalCode"], message = refusalCode.replaceAll("_", " ")): Refusal => ({
    outcome: "refused", refusalCode, message,
    owner: {
      assigneeAgentId: issue.assigneeAgentId, assigneeUserId: issue.assigneeUserId,
      returnAssigneeAgentId: existing?.returnAssignee?.agentId ?? null,
    },
  });
  if (issue.status === "done" || issue.status === "cancelled") return refuse("terminal_status");
  if (issue.status === "in_review") return { outcome: "already_in_review" };
  let policy;
  try {
    policy = normalizeIssueExecutionPolicy(issue.executionPolicy);
  } catch (err) {
    if (err instanceof HttpError && err.status === 422) return refuse("no_review_stage", err.message);
    throw err;
  }
  if (!policy?.stages.some(stage => stage.type === "review")) return refuse("no_review_stage");
  if (issue.executionState && !existing) return refuse("no_eligible_reviewer", "Invalid execution state");
  if (existing?.status === "changes_requested" && input.allowFromChangesRequested !== true) {
    return refuse("changes_requested_active");
  }
  if (existing?.status === "pending" && existing.currentStageType === "approval") return refuse("pending_approval_stage");

  const hold = await findHold(tx, issue);
  if (hold) return refuse(hold);
  const actions = issue.status === "blocked"
    ? await tx.select().from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId),
      inArray(issueRecoveryActions.status, ["active", "escalated"]),
    )).orderBy(issueRecoveryActions.id).for("update")
    : [];
  if (await getExecutionBlocker(tx, companyId, issueId, { recoveryHoldOnly: true, lockedIssue: issue })) {
    return refuse("execution_recovery_reconciliation_hold");
  }
  if (issue.status === "blocked") {
    if (attributeBlock(await latestBlockEntry(tx, issue), issue.assigneeAgentId) === "user") return refuse("human_hold");
    // An eligible action cannot authorize lifting a different, concurrent hold.
    if (!actions.length || actions.some(action =>
      !["stranded_assigned_issue", "missing_disposition"].includes(action.kind) ||
      !["stranded_assigned_issue", "environment_provider_unavailable", "execution_review_participant_recovery"].includes(action.cause)
    )) return refuse("blocked_non_recovery_hold");
  }
  const recoveryIds = actions.map(action => action.id);

  const lookup = async (id: string) => (await tx.select().from(agents)
    .where(and(eq(agents.id, id), eq(agents.companyId, companyId))).for("share"))[0] ?? null;
  let patch: Record<string, unknown> = { executionState: issue.executionState };
  let stageId: string;
  let participantAgentId: string;
  try {
    if (existing?.status !== "pending" || existing.currentStageType !== "review") {
      const transition = applyIssueExecutionPolicyTransition({
        issue, policy, requestedStatus: "in_review", requestedAssigneePatch: {},
        actor: { agentId: null, userId: null }, ...await loadStageParticipantLoads(tx, companyId, policy),
      });
      if (transition.decision || transition.patch.status !== "in_review") return refuse("no_eligible_reviewer");
      patch = transition.patch;
    }
    const state = parseIssueExecutionState(patch.executionState);
    if (state?.currentStageType === "approval") return refuse("pending_approval_stage");
    const participant = state?.currentParticipant;
    if (state?.status !== "pending" || state.currentStageType !== "review" || !state.currentStageId ||
        participant?.type !== "agent" || !participant.agentId) return refuse("no_eligible_reviewer");
    const expected = existing?.returnAssignee ?? assigneePrincipal(issue);
    if (existing?.status !== "pending" && expected &&
        (!state.returnAssignee || stageParticipantKey(expected) !== stageParticipantKey(state.returnAssignee))) {
      return refuse("no_eligible_reviewer", "Review would replace the return assignee");
    }
    stageId = state.currentStageId;
    participantAgentId = participant.agentId;
    const stage = policy.stages.find(stage => stage.id === stageId && stage.type === "review");
    if (!stage?.participants.some(p => p.type === "agent" && p.agentId === participantAgentId) ||
        state.returnAssignee?.agentId === participantAgentId) return refuse("no_eligible_reviewer");
    await assertEnteredReviewStageHasActiveParticipants(lookup, {
      companyId, policy, stageId, executorAgentId: state.returnAssignee?.agentId,
    });
  } catch (err) {
    if (err instanceof HttpError && err.status === 422) return refuse("no_eligible_reviewer", err.message);
    throw err;
  }
  const reviewer = await lookup(participantAgentId);
  if (!reviewer || reviewer.status === "terminated") return refuse("no_eligible_reviewer");
  if (reviewer.status === "paused") return refuse("reviewer_paused");
  const eligibility = await evaluateAgentInvokabilityFromDb(tx, reviewer);
  if (!eligibility.invokable || !parseHeartbeatPolicy(reviewer).wakeOnDemand) return refuse("reviewer_not_invokable");
  const budget = await budgetServiceInTransaction(tx).getInvocationBlock(companyId, participantAgentId, {
    issueId, projectId: issue.projectId,
  });
  if (budget) return refuse("budget_blocked", budget.reason);

  const now = new Date();
  const [updated] = await tx.update(issues).set({
    ...patch, status: "in_review", assigneeAgentId: participantAgentId, assigneeUserId: null,
    blockedTransitionAt: null, blockedOwnerNotifiedAt: null, executionRunId: null, checkoutRunId: null,
    executionAgentNameKey: null, executionLockedAt: null, updatedAt: now,
  }).where(where).returning();
  if (recoveryIds.length) {
    await tx.update(issueRecoveryActions).set({
      status: "resolved", outcome: "handed_back", resolvedAt: now, updatedAt: now,
      resolutionNote: "Automatic review-stage entry handed the issue to its configured reviewer.",
    }).where(and(eq(issueRecoveryActions.companyId, companyId), inArray(issueRecoveryActions.id, recoveryIds)));
  }
  const settledRecoveryActionId = recoveryIds[0] ?? null;
  await logActivity(tx, {
    companyId, actorType: "plugin", actorId: host.pluginId, action: "issue.updated", entityType: "issue", entityId: issueId,
    details: host.activityDetails({
      status: updated.status, assigneeAgentId: participantAgentId, stageId, reason, settledRecoveryActionId,
      metadata: input.metadata, _previous: { status: issue.status, assigneeAgentId: issue.assigneeAgentId },
    }),
  }, publications);
  return { outcome: "entered", stageId, participantAgentId,
    settledRecoveryActionId, wakeQueued: false, runId: null };
}

export async function enterReviewStage(db: Db, input: PluginIssueEnterReviewStageInput, host: Host): Promise<Result> {
  const reason = input.reason ?? "plugin_enter_review_stage";
  const publications: ActivityPublication[] = [];
  const result = await db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const result = await enterLocked(tx, input, host, reason, publications);
    // Use the public projection, including labels and excluding internal claim material.
    const issue = await issueService(tx).getById(input.issueId);
    if (!issue) throw new Error("Issue not found");
    return { ...result, issue: issue as Issue };
  });
  if (result.outcome !== "entered") return result;
  for (const publication of publications) publishActivity(publication);
  try {
    const runId = await host.wake(result.issue, result.participantAgentId, reason,
      input.contextSource ?? "plugin.issue.enterReviewStage");
    return { ...result, wakeQueued: Boolean(runId), runId };
  } catch (err) {
    logger.warn({ err, issueId: input.issueId }, "Review stage committed but reviewer wake failed");
    return result;
  }
}
