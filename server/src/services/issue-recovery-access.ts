import type { Db, issues } from "@paperclipai/db";
import type { ExecutionProjection, IssueRecoveryAction } from "@paperclipai/shared";
import type { accessService } from "./access.js";
import { agentHasRetryCapacity, ownedAgentRun, agentTaskRetryActor } from "./agent-task-retry.js";
import { checkCrossIssueInfluence } from "./cross-issue-influence-limit.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { resolveActorSourceTrustStateForIssue } from "./source-trust.js";
import { loadLatestAttemptRunIdsForIssues } from "./task-retry-eligibility.js";
import { isReconciliationHold } from "./stranded-recovery.js";

type Access = ReturnType<typeof accessService>;

export function decideIssueAccessForActor(
  access: Access, actor: Express.Request["actor"],
  issue: {
    id: string;
    companyId: string;
    projectId: string | null;
    parentId: string | null;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
    status: string;
    originKind?: string | null;
    originId?: string | null;
    responsibleUserId?: string | null;
  },
  action: "issue:comment" | "issue:read" | "issue:mutate",
) {
  return access.decide({
    actor,
    action,
    resource: {
      type: "issue",
      companyId: issue.companyId,
      issueId: issue.id,
      projectId: issue.projectId,
      parentIssueId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
      originKind: issue.originKind,
      originId: issue.originId,
      responsibleUserId: issue.responsibleUserId,
      status: issue.status,
    },
    scope: {
      issueId: issue.id,
      projectId: issue.projectId,
      parentIssueId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
    },
  });
}

export async function managesCheckout(
  access: Access,
  actorAgentId: string,
  companyId: string,
  assigneeAgentId: string,
) {
  const decision = await access.decide({
    actor: { type: "agent", agentId: actorAgentId, companyId },
    action: "tasks:manage_active_checkouts",
    resource: { type: "issue", companyId, assigneeAgentId },
  });
  return decision.allowed;
}

export async function canResolveRecovery(
  access: Access, agentId: string,
  issue: { companyId: string; assigneeAgentId: string | null },
  recovery: Pick<IssueRecoveryAction, "ownerAgentId">,
) {
  for (const ownerId of [issue.assigneeAgentId, recovery.ownerAgentId]) {
    if (ownerId && (ownerId === agentId || await managesCheckout(access, agentId, issue.companyId, ownerId))) return true;
  }
  return false;
}

// Only the issue endpoint has both the caller and the source-scoped card.
// Never cache these permissions in a shared run projection or consume a grant.
export async function addAgentRecoveryActions(
  db: Db, access: Access, actor: Express.Request["actor"], issue: typeof issues.$inferSelect,
  run: { id: string; agentId: string }, recovery: IssueRecoveryAction | null, execution: ExecutionProjection | null,
) {
  if (!execution || actor.type !== "agent" || actor.companyId !== issue.companyId ||
      !actor.agentId || !actor.runId || (actor.keyScope && actor.keyScope.kind !== "standard") ||
      recovery?.kind !== "stranded_assigned_issue" || issue.conversationAgentId ||
      issue.status === "done" || issue.status === "cancelled" ||
      isReconciliationHold(recovery.cause) || isReconciliationHold(execution.cause)) return;
  const { agentId, runId } = actor;
  const input = { companyId: issue.companyId, agentId, runId, issueId: issue.id };
  const callerRun = await ownedAgentRun(db, input);
  if (!callerRun) return;
  const mayWrite = async (principal: Express.Request["actor"]) =>
    (await decideIssueAccessForActor(access, principal, issue, "issue:read")).allowed &&
    (await decideIssueAccessForActor(access, principal, issue, "issue:mutate")).allowed;
  if (!await mayWrite(actor)) return;
  const hold = await getExecutionBlocker(db, issue.companyId, issue.id, { recoveryHoldOnly: true });
  if (hold?.recoveryActionId) return;

  const grantor = await agentTaskRetryActor(db, input);
  if (grantor && issue.assigneeAgentId === run.agentId && await mayWrite(grantor) && await agentHasRetryCapacity(db, input)) {
    const latest = await loadLatestAttemptRunIdsForIssues(db, issue.companyId, [issue.id]);
    if (latest.get(issue.id) === run.id) execution.permittedActions.push("retry");
  }
  if (await canResolveRecovery(access, agentId, issue, recovery)) {
    const trust = await resolveActorSourceTrustStateForIssue({
      db, issue, actor: { actorType: "agent", actorId: agentId, agentId, runId },
    });
    if (trust.kind !== "standard") return;
    const allowance = await checkCrossIssueInfluence(db, callerRun.contextSnapshot, {
      companyId: issue.companyId, runId, targetIssueId: issue.id, targetIssueIdentifier: issue.identifier,
    });
    if (allowance?.allowed !== false) execution.permittedActions.push("resolve");
  }
}
