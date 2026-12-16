import { unprocessable } from "../errors.js";

/**
 * A `review` stage nobody can work strands the task: it enters `in_review`
 * with no reviewer, its review path is lost, and recovery can only escalate.
 * These checks reject such a stage when a policy is saved and when the stage
 * is about to be entered.
 */
export const REVIEW_STAGE_NO_ACTIVE_PARTICIPANTS_CODE = "review_stage_no_active_participants";

type RawParticipant = { type?: unknown; agentId?: unknown; userId?: unknown };
type RawStage = { id?: unknown; type?: unknown; participants?: unknown };

export type ReviewStageParticipantGap = {
  stageIndex: number;
  stageId: string | null;
  reason: "no_participants" | "no_active_participants";
  inactiveAgentIds: string[];
};

function nonEmpty(value: unknown) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function reviewStages(policy: unknown): Array<{ index: number; stage: RawStage }> {
  if (!policy || typeof policy !== "object") return [];
  const stages = (policy as { stages?: unknown }).stages;
  if (!Array.isArray(stages)) return [];
  return stages.flatMap((stage, index) =>
    stage && typeof stage === "object" && (stage as RawStage).type === "review"
      ? [{ index, stage: stage as RawStage }]
      : []);
}

function principals(stage: RawStage) {
  const participants = Array.isArray(stage.participants) ? stage.participants as RawParticipant[] : [];
  const agentIds: string[] = [];
  let users = 0;
  for (const participant of participants) {
    if (!participant || typeof participant !== "object") continue;
    if (participant.type === "agent" && nonEmpty(participant.agentId)) agentIds.push(nonEmpty(participant.agentId)!);
    if (participant.type === "user" && nonEmpty(participant.userId)) users += 1;
  }
  return { agentIds: [...new Set(agentIds)], users };
}

/**
 * Finds the first `review` stage in a requested policy (raw request body or
 * normalized) that has no participant, or whose participants are all agents
 * that are terminated or not in the company. `agentStatuses` holds the
 * company's agents by id; an agent absent from it does not exist there.
 */
export function findReviewStageWithoutActiveParticipants(
  policy: unknown,
  agentStatuses: ReadonlyMap<string, string>,
  opts?: { excludeAgentId?: string | null },
): ReviewStageParticipantGap | null {
  for (const { index, stage } of reviewStages(policy)) {
    const { agentIds, users } = principals(stage);
    const stageId = nonEmpty(stage.id);
    if (agentIds.length === 0 && users === 0) {
      return { stageIndex: index, stageId, reason: "no_participants", inactiveAgentIds: [] };
    }
    if (users > 0) continue;
    const candidates = agentIds.filter((agentId) => agentId !== opts?.excludeAgentId);
    if (candidates.length === 0) continue; // separation of duties reports this case itself
    const inactive = candidates.filter((agentId) => {
      const status = agentStatuses.get(agentId);
      return status === undefined || status === "terminated";
    });
    if (inactive.length === candidates.length) {
      return { stageIndex: index, stageId, reason: "no_active_participants", inactiveAgentIds: inactive };
    }
  }
  return null;
}

export function reviewStageParticipantAgentIds(policy: unknown) {
  return [...new Set(reviewStages(policy).flatMap(({ stage }) => principals(stage).agentIds))];
}

export function reviewStageWithoutActiveParticipantsError(gap: ReviewStageParticipantGap, prefix?: string) {
  const stageName = `review stage ${gap.stageIndex + 1}`;
  const message = gap.reason === "no_participants"
    ? `Execution ${stageName} has no participants, so nobody could ever review this task. Add an active reviewer to that stage, or remove the stage.`
    : `Every participant of execution ${stageName} is terminated or is not an agent in this company, so nobody could ever review this task. Add an active reviewer to that stage, or remove the stage.`;
  return unprocessable(prefix ? `${prefix}: ${message}` : message, {
    code: REVIEW_STAGE_NO_ACTIVE_PARTICIPANTS_CODE,
    stageIndex: gap.stageIndex,
    stageId: gap.stageId,
    reason: gap.reason,
    inactiveAgentIds: gap.inactiveAgentIds,
  });
}

/** Resolves an agent by id; the issue routes pass their agent service. */
export type ReviewStageAgentLookup = (agentId: string) => Promise<{ companyId: string; status: string } | null>;

async function loadAgentStatuses(lookup: ReviewStageAgentLookup, companyId: string, agentIds: readonly string[]) {
  const statuses = new Map<string, string>();
  await Promise.all(agentIds.map(async (agentId) => {
    const agent = await lookup(agentId);
    // An agent of another company is treated as absent here.
    if (agent && agent.companyId === companyId) statuses.set(agentId, agent.status ?? "idle");
  }));
  return statuses;
}

/**
 * Rejects a requested execution policy (HTTP 422) when one of its `review`
 * stages has no participant or only terminated or unknown agents.
 */
export async function assertReviewStagesHaveActiveParticipants(
  lookup: ReviewStageAgentLookup,
  input: { companyId: string; policy: unknown },
) {
  if (reviewStages(input.policy).length === 0) return;
  const statuses = await loadAgentStatuses(lookup, input.companyId, reviewStageParticipantAgentIds(input.policy));
  const gap = findReviewStageWithoutActiveParticipants(input.policy, statuses);
  if (gap) throw reviewStageWithoutActiveParticipantsError(gap);
}

/**
 * Stage-entry guard: refuses to enter a `review` stage whose participants
 * (other than the executor) have all been terminated or removed since the
 * policy was saved, instead of parking the task in a dead `in_review`.
 */
export async function assertEnteredReviewStageHasActiveParticipants(
  lookup: ReviewStageAgentLookup,
  input: {
    companyId: string;
    policy: { stages: ReadonlyArray<{ id: string; type: string; participants: ReadonlyArray<{ type: string; agentId?: string | null; userId?: string | null }> }> } | null;
    stageId: string;
    executorAgentId?: string | null;
  },
) {
  const stage = input.policy?.stages.find((candidate) => candidate.id === input.stageId);
  if (!stage || stage.type !== "review") return;
  const single = { stages: [stage] };
  const statuses = await loadAgentStatuses(lookup, input.companyId, reviewStageParticipantAgentIds(single));
  const gap = findReviewStageWithoutActiveParticipants(single, statuses, { excludeAgentId: input.executorAgentId ?? null });
  if (!gap) return;
  const stageIndex = input.policy!.stages.findIndex((candidate) => candidate.id === input.stageId);
  throw reviewStageWithoutActiveParticipantsError(
    { ...gap, stageIndex: stageIndex >= 0 ? stageIndex : gap.stageIndex },
    "Cannot enter review",
  );
}
