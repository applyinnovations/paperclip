import { and, eq, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, agents, heartbeatRuns, issueWorkProducts } from "@paperclipai/db";
import type {
  IssueExecutionPolicy,
  IssueExecutionStage,
  IssueExecutionStagePrincipal,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { findIssueOwnedPullRequests } from "./issue-linked-pull-requests.js";

/**
 * A manager relaxing `requireReviewedSha` on an issue that is not a PR build
 * (APP-3751).
 *
 * The `Reviewed-SHA` waiver for issues with no linked PR fails closed on any
 * PR URL in the issue's text, so an issue that only *mentions* a PR (a
 * verification of someone else's PR, say) can never satisfy its SHA-flagged
 * review stage, and agents cannot edit protected stages. This is the one
 * narrow, audited way out: an agent above the assignee in the chain of
 * command, who is neither implementer nor stage participant, may turn
 * `requireReviewedSha` off on otherwise unchanged stages, with a reason, when
 * the issue owns no pull request.
 */

export const REVIEWED_SHA_RELAXED_ACTIVITY_ACTION = "issue.execution_policy_reviewed_sha_relaxed";

const NOT_MANAGER_MESSAGE =
  "Only an agent above the issue's assignee in the chain of command, who is not the assignee, an implementer of the " +
  "issue or a participant in the stage, can relax requireReviewedSha on an unsatisfied review stage.";

const REASON_REQUIRED_MESSAGE =
  "Relaxing requireReviewedSha on an unsatisfied review stage needs a reason: send it as the comment in the same request.";

const PR_OWNED_MESSAGE =
  "This issue owns a pull request (a pull request work product, or a structured pull request link), so its review " +
  "must name the reviewed commit. requireReviewedSha cannot be relaxed.";

function participantKey(participant: IssueExecutionStagePrincipal): string | null {
  if (participant.type === "agent" && participant.agentId) return `agent:${participant.agentId}`;
  if (participant.type === "user" && participant.userId) return `user:${participant.userId}`;
  return null;
}

function sameParticipants(left: IssueExecutionStage, right: IssueExecutionStage): boolean {
  const leftKeys = left.participants.map(participantKey);
  const rightKeys = right.participants.map(participantKey);
  if (leftKeys.length !== rightKeys.length) return false;
  const rightSet = new Set(rightKeys);
  return leftKeys.every((key) => rightSet.has(key));
}

/**
 * The ids of the stages whose `requireReviewedSha` goes from `true` to off,
 * when that is the only stage change between the two policies: same stages in
 * the same order, each with the same `id`, `type`, `approvalsNeeded` and
 * participants. Null for any other stage change, or when nothing is relaxed.
 */
export function reviewedShaRelaxedStageIds(
  previousPolicy: IssueExecutionPolicy | null | undefined,
  nextPolicy: IssueExecutionPolicy | null | undefined,
): string[] | null {
  if (!previousPolicy || !nextPolicy) return null;
  if (previousPolicy.stages.length !== nextPolicy.stages.length) return null;
  const relaxed: string[] = [];
  for (let index = 0; index < previousPolicy.stages.length; index += 1) {
    const previous = previousPolicy.stages[index]!;
    const next = nextPolicy.stages[index]!;
    if (
      next.id !== previous.id ||
      next.type !== previous.type ||
      (next.approvalsNeeded ?? 1) !== (previous.approvalsNeeded ?? 1) ||
      !sameParticipants(previous, next)
    ) {
      return null;
    }
    const previousRequires = previous.requireReviewedSha === true;
    const nextRequires = next.requireReviewedSha === true;
    if (previousRequires && !nextRequires) relaxed.push(previous.id);
    else if (previousRequires !== nextRequires) return null;
  }
  return relaxed.length > 0 ? relaxed : null;
}

/** True when `managerAgentId` is somewhere above `agentId` in the company's reporting chain. */
async function isAboveInChainOfCommand(
  db: Pick<Db, "select">,
  input: { companyId: string; managerAgentId: string; agentId: string },
): Promise<boolean> {
  const visited = new Set<string>([input.agentId]);
  let currentId: string | null = input.agentId;
  while (currentId && visited.size <= 50) {
    const [row]: Array<{ reportsTo: string | null }> = await db
      .select({ reportsTo: agents.reportsTo })
      .from(agents)
      .where(and(eq(agents.companyId, input.companyId), eq(agents.id, currentId)));
    const managerId: string | null = row?.reportsTo ?? null;
    if (!managerId || visited.has(managerId)) return false;
    if (managerId === input.managerAgentId) return true;
    visited.add(managerId);
    currentId = managerId;
  }
  return false;
}

/**
 * True when the issue's durable history shows `agentId` implementing it, even
 * if it has since been reassigned: the activity log records the agent as the
 * issue's assignee (before or after an update) or as the agent that checked it
 * out, or one of the agent's runs created a work product on the issue. The
 * current assignee and return assignee are mutable, so they alone cannot rule
 * out a manager who built the work and then handed the issue down.
 */
export async function hasImplementedIssue(
  db: Pick<Db, "select">,
  input: { companyId: string; issueId: string; agentId: string },
): Promise<boolean> {
  const [assignment] = await db
    .select({ id: activityLog.id })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.companyId, input.companyId),
        eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, input.issueId),
        or(
          sql`${activityLog.details}->>'assigneeAgentId' = ${input.agentId}`,
          sql`${activityLog.details}->'_previous'->>'assigneeAgentId' = ${input.agentId}`,
          sql`${activityLog.details}->'changes'->'assigneeAgentId'->>'from' = ${input.agentId}`,
          sql`${activityLog.details}->'changes'->'assigneeAgentId'->>'to' = ${input.agentId}`,
          and(eq(activityLog.action, "issue.checked_out"), sql`${activityLog.details}->>'agentId' = ${input.agentId}`),
        ),
      ),
    )
    .limit(1);
  if (assignment) return true;

  const [workProduct] = await db
    .select({ id: issueWorkProducts.id })
    .from(issueWorkProducts)
    .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, issueWorkProducts.createdByRunId))
    .where(
      and(
        eq(issueWorkProducts.companyId, input.companyId),
        eq(issueWorkProducts.issueId, input.issueId),
        eq(heartbeatRuns.agentId, input.agentId),
      ),
    )
    .limit(1);
  return Boolean(workProduct);
}

export interface ReviewedShaRelaxRequest {
  actorAgentId: string;
  /** The request's comment, which records why the stage is relaxed. */
  reason: string | null | undefined;
  assigneeAgentId: string | null;
  returnAssignee: IssueExecutionStagePrincipal | null;
}

/**
 * Throws 422 unless the relax of `stages` is allowed (see the module comment).
 * Run under the issue row lock with the locked issue's assignee and state.
 */
export async function assertReviewedShaRelaxAllowed(
  db: Pick<Db, "select">,
  input: {
    companyId: string;
    issueId: string;
    stages: IssueExecutionStage[];
    request: ReviewedShaRelaxRequest;
  },
): Promise<void> {
  const stageIds = input.stages.map((stage) => stage.id);
  if (!input.request.reason?.trim()) {
    throw unprocessable(REASON_REQUIRED_MESSAGE, { code: "reviewed_sha_relax_reason_required", stageIds });
  }

  const actorAgentId = input.request.actorAgentId;
  const returnAssigneeAgentId =
    input.request.returnAssignee?.type === "agent" ? input.request.returnAssignee.agentId ?? null : null;
  const excluded = new Set<string>(
    [input.request.assigneeAgentId, returnAssigneeAgentId].filter((id): id is string => Boolean(id)),
  );
  for (const stage of input.stages) {
    for (const participant of stage.participants) {
      if (participant.type === "agent" && participant.agentId) excluded.add(participant.agentId);
    }
  }
  const chainRootAgentId = input.request.assigneeAgentId ?? returnAssigneeAgentId;
  const isManager =
    !excluded.has(actorAgentId) &&
    chainRootAgentId !== null &&
    !(await hasImplementedIssue(db, {
      companyId: input.companyId,
      issueId: input.issueId,
      agentId: actorAgentId,
    })) &&
    (await isAboveInChainOfCommand(db, {
      companyId: input.companyId,
      managerAgentId: actorAgentId,
      agentId: chainRootAgentId,
    }));
  if (!isManager) {
    throw unprocessable(NOT_MANAGER_MESSAGE, { code: "reviewed_sha_relax_not_manager", stageIds });
  }

  const ownedPullRequests = await findIssueOwnedPullRequests(db, {
    companyId: input.companyId,
    issueId: input.issueId,
  });
  if (ownedPullRequests.length > 0) {
    throw unprocessable(PR_OWNED_MESSAGE, {
      code: "reviewed_sha_relax_pr_owned",
      stageIds,
      pullRequests: ownedPullRequests,
    });
  }
}
