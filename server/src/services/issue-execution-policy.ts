import { randomUUID } from "node:crypto";
import type {
  IssueExecutionDecision,
  IssueExecutionDecisionInput,
  IssueExecutionMonitorClearReason,
  IssueExecutionMonitorPolicy,
  IssueExecutionMonitorState,
  IssueExecutionPolicy,
  IssueExecutionStage,
  IssueExecutionStageAddedBy,
  IssueExecutionStagePrincipal,
  IssueExecutionState,
  IssueMonitorScheduledBy,
} from "@paperclipai/shared";
import {
  REVIEWED_SHA_TRAILER_KEY,
  issueExecutionPolicySchema,
  issueExecutionStateSchema,
  parseReviewedSha,
} from "@paperclipai/shared";
import { conflict, unprocessable } from "../errors.js";
import { REVIEWED_TARGET_NO_PR_HINT, waivesReviewedShaWithoutPullRequest } from "./reviewed-target-no-pr.js";
import {
  restoreAgentReturnAssigneePatch,
  withChangesReturnAssignee,
} from "./issue-execution-return-assignee.js";

type AssigneeLike = {
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
};

type IssueLike = AssigneeLike & {
  status: string;
  responsibleUserId?: string | null;
  createdByUserId?: string | null;
  executionPolicy?: IssueExecutionPolicy | Record<string, unknown> | null;
  executionState?: IssueExecutionState | Record<string, unknown> | null;
  monitorNextCheckAt?: Date | null;
  monitorWakeRequestedAt?: Date | null;
  monitorLastTriggeredAt?: Date | null;
  monitorAttemptCount?: number | null;
  monitorNotes?: string | null;
  monitorScheduledBy?: string | null;
};

type ActorLike = {
  agentId?: string | null;
  userId?: string | null;
};

type RequestedAssigneePatch = {
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
};

type TransitionInput = {
  issue: IssueLike;
  policy: IssueExecutionPolicy | null;
  previousPolicy?: IssueExecutionPolicy | null;
  requestedStatus?: string;
  decision?: IssueExecutionDecisionInput;
  requestedAssigneePatch: RequestedAssigneePatch;
  actor: ActorLike;
  allowBoardOverride?: boolean;
  commentBody?: string | null;
  reviewRequest?: IssueExecutionState["reviewRequest"] | null;
  monitorExplicitlyUpdated?: boolean;
  /**
   * Board administrative close (`skipExecutionPolicy`): close directly to the
   * requested terminal status without starting or advancing any stage. The
   * caller owns authorization; this only defines the transition.
   */
  administrativeClose?: boolean;
  /**
   * Current open work per stage participant, keyed by `stageParticipantKey`.
   * When present, multi-participant stages pick the least-loaded eligible
   * participant instead of always the first one.
   */
  participantLoads?: ReadonlyMap<string, number>;
  /** Participants (by `stageParticipantKey`) that cannot be woken right now. */
  ineligibleParticipants?: ReadonlySet<string>;
  /**
   * Pull requests the server found linked to the issue (work products and
   * GitHub PR references on the issue and in this request's comment). A
   * `requireReviewedSha` stage waives `Reviewed-SHA` only when this is an
   * empty list. Left undefined (not checked) it fails closed like a linked PR.
   */
  linkedPullRequests?: readonly string[];
  /**
   * The return assignee's manager (`reportsTo`), resolved by the caller when
   * it is an agent that can be woken (not paused, terminated or pending
   * approval). When an agent review stage exhausts its changes-requested
   * rounds, the issue is handed to this agent before falling back to the
   * responsible human. Left undefined, rounds escalate to the human.
   */
  reviewEscalationManager?: IssueExecutionStagePrincipal | null;
};

export type ExecutionPolicyDecisionLike = {
  id?: string | null;
  stageId: string;
  outcome: "approved" | "changes_requested" | string;
  createdAt?: Date | string | null;
};

export type UnsatisfiedExecutionStageSummary = {
  stageId: string;
  stageType: "review" | "approval";
  approvalsNeeded: number;
  approvalsRecorded: number;
  lastOutcome: "approved" | "changes_requested" | null;
};

type TransitionResult = {
  patch: Record<string, unknown>;
  decision?: Pick<IssueExecutionDecision, "stageId" | "stageType" | "outcome" | "body">;
  workflowControlledAssignment?: boolean;
  /**
   * The patch blocks the issue and names its unblock owner itself (an
   * exhausted review loop with no agent manager). Callers accept that
   * `unblockDescriptor` without the requester-identity checks a caller-supplied
   * descriptor gets.
   */
  workflowBlocked?: true;
};

/** Unblock action recorded when an exhausted review loop blocks on a human. */
export const REVIEW_LOOP_UNBLOCK_ACTION =
  "Agent review rounds ran out with changes still requested. Re-scope the issue, " +
  "reassign it to the implementer to resubmit (review rounds restart), or cancel it.";

/**
 * Consecutive agent-initiated changes-requested rounds tolerated on one stage
 * before the review loop escalates: to the return assignee's agent manager
 * when one can be woken, otherwise the issue is blocked on the responsible
 * human. Policies can override via `maxReviewRounds`; human decisions and
 * escalations reset the counter.
 */
export const DEFAULT_MAX_REVIEW_ROUNDS = 3;

const COMPLETED_STATUS: IssueExecutionState["status"] = "completed";
const PENDING_STATUS: IssueExecutionState["status"] = "pending";
const CHANGES_REQUESTED_STATUS: IssueExecutionState["status"] = "changes_requested";
const MONITOR_INVALID_MESSAGE = "Monitor can only be scheduled on issues assigned to an agent in in_progress or in_review";
const MONITOR_BOUNDS_EXHAUSTED_MESSAGE = "Monitor bounds are already exhausted";
/** Monitor deferral reason recorded while the monitor's assignee cannot be invoked. */
export const ISSUE_MONITOR_AGENT_HOLD_DEFERRAL_REASON = "agent_not_invokable";
const REVIEWED_SHA_REQUIRED_MESSAGE =
  `This review stage requires the reviewed commit. Add a line \`${REVIEWED_SHA_TRAILER_KEY}: <sha>\` to the ` +
  "approval comment, where <sha> is the full 40-character lowercase hexadecimal commit id you reviewed " +
  `(for example \`${REVIEWED_SHA_TRAILER_KEY}: 0123456789abcdef0123456789abcdef01234567\`), on a line of its own. ` +
  "Include it in the same request as the approval; prior comments are not considered.";
const STAGE_DECISION_COMMENT_HINT = "Include the decision comment in the same PATCH request; prior comments are not considered.";
const STRUCTURED_DECISION_GUIDANCE =
  'Submit a structured review decision (decision: "approve" or "request_changes" with a comment including Reviewed-SHA) instead of patching status directly.';
export const REDACTED_ISSUE_MONITOR_EXTERNAL_REF = "[redacted]";

function normalizeMonitorNotes(notes: string | null | undefined) {
  if (typeof notes !== "string") return null;
  const trimmed = notes.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeMonitorText(value: string | null | undefined) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function redactIssueMonitorExternalRef(value: string | null | undefined) {
  return normalizeMonitorText(value) ? REDACTED_ISSUE_MONITOR_EXTERNAL_REF : null;
}

function monitorMetadataFromPolicy(monitor: IssueExecutionMonitorPolicy) {
  return {
    kind: monitor.kind ?? null,
    serviceName: normalizeMonitorText(monitor.serviceName),
    externalRef: redactIssueMonitorExternalRef(monitor.externalRef),
    timeoutAt: monitor.timeoutAt ?? null,
    maxAttempts: monitor.maxAttempts ?? null,
    recoveryPolicy: monitor.recoveryPolicy ?? null,
  };
}

function monitorMetadataFromState(state: IssueExecutionMonitorState | null | undefined) {
  return {
    kind: state?.kind ?? null,
    serviceName: normalizeMonitorText(state?.serviceName),
    externalRef: redactIssueMonitorExternalRef(state?.externalRef),
    timeoutAt: state?.timeoutAt ?? null,
    maxAttempts: state?.maxAttempts ?? null,
    recoveryPolicy: state?.recoveryPolicy ?? null,
  };
}

function blankExecutionState(): IssueExecutionState {
  return {
    status: "idle",
    currentStageId: null,
    currentStageAttemptId: null,
    currentStageIndex: null,
    currentStageType: null,
    currentParticipant: null,
    returnAssignee: null,
    reviewRequest: null,
    completedStageIds: [],
    lastDecisionId: null,
    lastDecisionOutcome: null,
    monitor: null,
    cycleDecisionIds: [],
  };
}

/**
 * Starts a new review cycle on top of a completed execution state: no stage is
 * completed, no decision belongs to the new cycle and the round counter
 * resets, while the executor (return assignee), the last recorded decision and
 * any monitor carry over.
 */
function buildFreshReviewCycleState(
  previous: IssueExecutionState,
  currentAssignee: IssueExecutionStagePrincipal | null,
  preferCurrentAssignee = false,
): IssueExecutionState {
  return {
    ...previous,
    status: "idle",
    currentStageId: null,
    currentStageIndex: null,
    currentStageType: null,
    currentParticipant: null,
    returnAssignee: preferCurrentAssignee
      ? (currentAssignee ?? previous.returnAssignee)
      : (previous.returnAssignee ?? currentAssignee),
    reviewRequest: null,
    completedStageIds: [],
    changesRequestedCount: 0,
    reviewReplayUntilStageId: undefined,
    completionRequested: false,
    cycleDecisionIds: [],
  };
}

function resolveReviewResubmission(
  policy: IssueExecutionPolicy,
  state: IssueExecutionState,
  currentStage: IssueExecutionStage,
): { stage: IssueExecutionStage; state: IssueExecutionState } {
  const completed = new Set(state.completedStageIds);
  const retained: string[] = [];
  for (const stage of policy.stages) {
    if (stage.id === currentStage.id) break;
    if (!completed.has(stage.id)) continue;
    if (!stage.requireReviewedSha) {
      retained.push(stage.id);
      continue;
    }

    // A resubmission can change the head. Replay every stage from the first
    // SHA review. With a retained prefix, let the existing hydration path
    // recover its decisions by stage ID (decision IDs alone have no stage).
    return {
      stage,
      state: {
        ...state,
        completedStageIds: retained,
        cycleDecisionIds: retained.length ? undefined : [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        reviewReplayUntilStageId: state.changesRequestedCount
          ? state.reviewReplayUntilStageId ?? currentStage.id
          : undefined,
      },
    };
  }
  return { stage: currentStage, state };
}

function inheritCycleDecisionIds(previous: IssueExecutionState | null): string[] | undefined {
  if (!previous || previous.status === "idle") return [];
  if (previous.cycleDecisionIds !== undefined) return [...previous.cycleDecisionIds];
  if (previous.completedStageIds.length === 0) {
    return previous.lastDecisionId ? [previous.lastDecisionId] : [];
  }
  return undefined;
}

export function hydrateLegacyCycleDecisionIds(input: {
  executionState: IssueExecutionState | null;
  decisions: ReadonlyArray<ExecutionPolicyDecisionLike>;
  policy?: IssueExecutionPolicy | null;
}): string[] {
  const state = input.executionState;
  if (!state || state.status === "idle") return [];
  if (state.cycleDecisionIds !== undefined) return [...state.cycleDecisionIds];
  if (state.completedStageIds.length === 0) {
    return state.lastDecisionId ? [state.lastDecisionId] : [];
  }

  const ordered = sortExecutionDecisionsChronologically(input.decisions);
  const stageById = new Map(
    (input.policy?.stages ?? []).map((stage) => [stage.id, stage]),
  );
  const hydratedIds = new Set<string>();

  for (const stageId of state.completedStageIds) {
    const stageDecisions = ordered.filter(
      (decision) =>
        decision.stageId === stageId &&
        typeof decision.id === "string" &&
        decision.id.length > 0,
    );
    let lastChangesRequestedIndex = -1;
    for (let i = stageDecisions.length - 1; i >= 0; i -= 1) {
      if (stageDecisions[i]!.outcome === "changes_requested") {
        lastChangesRequestedIndex = i;
        break;
      }
    }
    const trailingApprovals = stageDecisions
      .slice(lastChangesRequestedIndex + 1)
      .filter((decision) => decision.outcome === "approved");
    if (trailingApprovals.length > 0) {
      const configuredStage = stageById.get(stageId);
      const selectedApprovals = configuredStage
        ? trailingApprovals.slice(-Math.max(1, configuredStage.approvalsNeeded ?? 1))
        : trailingApprovals;
      for (const decision of selectedApprovals) {
        if (typeof decision.id === "string") {
          hydratedIds.add(decision.id);
        }
      }
    } else if (lastChangesRequestedIndex >= 0) {
      const latestChangesRequested = stageDecisions[lastChangesRequestedIndex];
      if (typeof latestChangesRequested?.id === "string") {
        hydratedIds.add(latestChangesRequested.id);
      }
    }
  }

  if (
    state.lastDecisionId &&
    ordered.some((decision) => decision.id === state.lastDecisionId)
  ) {
    hydratedIds.add(state.lastDecisionId);
  }

  return Array.from(hydratedIds);
}

export function withRecordedExecutionDecision(
  state: IssueExecutionState,
  decisionId: string,
  hydratedCycleDecisionIds?: ReadonlyArray<string>,
): IssueExecutionState {
  const baseCycleDecisionIds =
    state.cycleDecisionIds !== undefined
      ? state.cycleDecisionIds
      : hydratedCycleDecisionIds !== undefined
        ? hydratedCycleDecisionIds
        : state.completedStageIds.length === 0
          ? state.lastDecisionId
            ? [state.lastDecisionId]
            : []
          : undefined;
  const cycleDecisionIds =
    baseCycleDecisionIds !== undefined
      ? Array.from(new Set([...baseCycleDecisionIds, decisionId]))
      : undefined;
  return {
    ...state,
    lastDecisionId: decisionId,
    ...(cycleDecisionIds !== undefined ? { cycleDecisionIds } : {}),
  };
}

function isoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return value;
}

function monitorStatesEqual(left: IssueExecutionMonitorState | null, right: IssueExecutionMonitorState | null): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function executionStateWithMonitor(
  stageState: IssueExecutionState | null,
  monitorState: IssueExecutionMonitorState | null,
): IssueExecutionState | null {
  if (!stageState && !monitorState) return null;
  const base = stageState ? { ...stageState } : blankExecutionState();
  return {
    ...base,
    monitor: monitorState,
  };
}

function derivePersistedMonitorState(input: {
  issue: IssueLike;
  state: IssueExecutionState | null;
  policy: IssueExecutionPolicy | null;
}): IssueExecutionMonitorState | null {
  const fromState = input.state?.monitor ?? null;
  const scheduledMonitor = input.policy?.monitor ?? null;
  const nextCheckAt = isoString(input.issue.monitorNextCheckAt) ?? scheduledMonitor?.nextCheckAt ?? fromState?.nextCheckAt ?? null;
  const lastTriggeredAt = isoString(input.issue.monitorLastTriggeredAt) ?? fromState?.lastTriggeredAt ?? null;
  const attemptCount = input.issue.monitorAttemptCount ?? fromState?.attemptCount ?? 0;
  const notes = scheduledMonitor?.notes ?? normalizeMonitorNotes(input.issue.monitorNotes) ?? fromState?.notes ?? null;
  const scheduledByRaw = input.issue.monitorScheduledBy ?? scheduledMonitor?.scheduledBy ?? fromState?.scheduledBy ?? null;
  const scheduledBy =
    scheduledByRaw === "assignee" || scheduledByRaw === "board" ? scheduledByRaw : null;
  const metadata = scheduledMonitor ? monitorMetadataFromPolicy(scheduledMonitor) : monitorMetadataFromState(fromState);

  if (nextCheckAt) {
    return {
      status: "scheduled",
      nextCheckAt,
      lastTriggeredAt,
      attemptCount,
      notes,
      scheduledBy,
      ...metadata,
      clearedAt: null,
      clearReason: null,
    };
  }

  if (fromState?.status === "cleared") {
    return {
      ...fromState,
      notes,
      scheduledBy,
      attemptCount,
      lastTriggeredAt,
      ...metadata,
    };
  }

  if (fromState?.status === "triggered" || lastTriggeredAt || attemptCount > 0) {
    return {
      status: "triggered",
      nextCheckAt: null,
      lastTriggeredAt,
      attemptCount,
      notes,
      scheduledBy,
      ...metadata,
      clearedAt: null,
      clearReason: null,
    };
  }

  return null;
}

function buildScheduledMonitorState(
  previous: IssueExecutionMonitorState | null,
  monitor: IssueExecutionMonitorPolicy,
): IssueExecutionMonitorState {
  return {
    status: "scheduled",
    nextCheckAt: monitor.nextCheckAt,
    lastTriggeredAt: previous?.lastTriggeredAt ?? null,
    attemptCount: previous?.attemptCount ?? 0,
    notes: monitor.notes ?? null,
    scheduledBy: monitor.scheduledBy,
    ...monitorMetadataFromPolicy(monitor),
    clearedAt: null,
    clearReason: null,
  };
}

function buildTriggeredMonitorState(input: {
  previous: IssueExecutionMonitorState | null;
  triggeredAt: Date;
}): IssueExecutionMonitorState {
  return {
    status: "triggered",
    nextCheckAt: null,
    lastTriggeredAt: input.triggeredAt.toISOString(),
    attemptCount: (input.previous?.attemptCount ?? 0) + 1,
    notes: input.previous?.notes ?? null,
    scheduledBy: input.previous?.scheduledBy ?? null,
    ...monitorMetadataFromState(input.previous),
    clearedAt: null,
    clearReason: null,
  };
}

function buildClearedMonitorState(input: {
  previous: IssueExecutionMonitorState | null;
  clearReason: IssueExecutionMonitorClearReason;
  clearedAt: Date;
}): IssueExecutionMonitorState {
  return {
    status: "cleared",
    nextCheckAt: null,
    lastTriggeredAt: input.previous?.lastTriggeredAt ?? null,
    attemptCount: input.previous?.attemptCount ?? 0,
    notes: input.previous?.notes ?? null,
    scheduledBy: input.previous?.scheduledBy ?? null,
    ...monitorMetadataFromState(input.previous),
    clearedAt: input.clearedAt.toISOString(),
    clearReason: input.clearReason,
  };
}

function issueAllowsMonitor(status: string, assigneeAgentId: string | null, assigneeUserId: string | null) {
  return Boolean(assigneeAgentId) && !assigneeUserId && (status === "in_progress" || status === "in_review");
}

function monitorClearReasonForIssue(
  status: string,
  assigneeAgentId: string | null,
  assigneeUserId: string | null,
): IssueExecutionMonitorClearReason | null {
  if (status === "done") return "done";
  if (status === "cancelled") return "cancelled";
  if (!issueAllowsMonitor(status, assigneeAgentId, assigneeUserId)) {
    if (assigneeUserId || !assigneeAgentId) return "invalid_assignee";
    return "invalid_status";
  }
  return null;
}

function parseMonitorDate(value: string | null | undefined) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function exhaustedMonitorClearReason(input: {
  monitor: IssueExecutionMonitorPolicy;
  attemptCount: number;
  now: Date;
}): IssueExecutionMonitorClearReason | null {
  const timeoutAt = parseMonitorDate(input.monitor.timeoutAt ?? null);
  if (timeoutAt && input.now.getTime() >= timeoutAt.getTime()) {
    return "timeout_exceeded";
  }
  const maxAttempts = input.monitor.maxAttempts ?? null;
  if (maxAttempts !== null && input.attemptCount >= maxAttempts) {
    return "max_attempts_exhausted";
  }
  return null;
}

function nextAssigneeIds(input: {
  issue: IssueLike;
  requestedAssigneePatch: RequestedAssigneePatch;
  stagePatch: Record<string, unknown>;
}) {
  const assigneeAgentId =
    input.stagePatch.assigneeAgentId !== undefined
      ? (input.stagePatch.assigneeAgentId as string | null)
      : input.requestedAssigneePatch.assigneeAgentId !== undefined
        ? input.requestedAssigneePatch.assigneeAgentId ?? null
        : input.issue.assigneeAgentId ?? null;
  const assigneeUserId =
    input.stagePatch.assigneeUserId !== undefined
      ? (input.stagePatch.assigneeUserId as string | null)
      : input.requestedAssigneePatch.assigneeUserId !== undefined
        ? input.requestedAssigneePatch.assigneeUserId ?? null
        : input.issue.assigneeUserId ?? null;
  return { assigneeAgentId, assigneeUserId };
}

export function stripMonitorFromExecutionPolicy(policy: IssueExecutionPolicy | null): IssueExecutionPolicy | null {
  if (!policy) return null;
  if (!policy.monitor) return policy;
  const { monitor: _monitor, ...remainingPolicy } = policy;
  return normalizeIssueExecutionPolicy(remainingPolicy);
}

export function setIssueExecutionPolicyMonitorScheduledBy(
  policy: IssueExecutionPolicy | null,
  scheduledBy: IssueMonitorScheduledBy,
): IssueExecutionPolicy | null {
  if (!policy?.monitor) return policy;
  return {
    ...policy,
    monitor: {
      ...policy.monitor,
      scheduledBy,
    },
  };
}

export function normalizeIssueExecutionPolicy(input: unknown): IssueExecutionPolicy | null {
  if (input == null) return null;
  const parsed = issueExecutionPolicySchema.safeParse(input);
  if (!parsed.success) {
    throw unprocessable("Invalid execution policy", parsed.error.flatten());
  }

  const stages = parsed.data.stages
    .map((stage) => {
      const participants: IssueExecutionStage["participants"] = stage.participants
        .map((participant) => ({
          id: participant.id ?? randomUUID(),
          type: participant.type,
          agentId: participant.type === "agent" ? participant.agentId ?? null : null,
          userId: participant.type === "user" ? participant.userId ?? null : null,
        }))
        .filter((participant) => (participant.type === "agent" ? Boolean(participant.agentId) : Boolean(participant.userId)));

      const dedupedParticipants: IssueExecutionStage["participants"] = [];
      const seen = new Set<string>();
      for (const participant of participants) {
        const key = participant.type === "agent" ? `agent:${participant.agentId}` : `user:${participant.userId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        dedupedParticipants.push(participant);
      }

      if (dedupedParticipants.length === 0) return null;
      const boardDecisionRef = stage.boardDecisionRef?.trim();
      return {
        id: stage.id ?? randomUUID(),
        type: stage.type,
        approvalsNeeded: 1 as const,
        participants: dedupedParticipants,
        ...(stage.requireReviewedSha ? { requireReviewedSha: true } : {}),
        ...(stage.addedBy ? { addedBy: { type: stage.addedBy.type, id: stage.addedBy.id } } : {}),
        ...(boardDecisionRef ? { boardDecisionRef } : {}),
      };
    })
    .filter((stage): stage is NonNullable<typeof stage> => stage !== null);

  const monitor = parsed.data.monitor
    ? {
      nextCheckAt: parsed.data.monitor.nextCheckAt,
      notes: normalizeMonitorNotes(parsed.data.monitor.notes),
      scheduledBy: parsed.data.monitor.scheduledBy,
      kind: parsed.data.monitor.kind ?? null,
      serviceName: normalizeMonitorText(parsed.data.monitor.serviceName),
      externalRef: redactIssueMonitorExternalRef(parsed.data.monitor.externalRef),
      timeoutAt: parsed.data.monitor.timeoutAt ?? null,
      maxAttempts: parsed.data.monitor.maxAttempts ?? null,
      recoveryPolicy: parsed.data.monitor.recoveryPolicy ?? null,
    }
    : null;

  const reviewPreset = parsed.data.reviewPreset;
  const authorizationPolicy = parsed.data.authorizationPolicy;

  if (stages.length === 0 && !monitor && !reviewPreset && !authorizationPolicy
    && parsed.data.maxReviewRounds == null && !parsed.data.requiredQualityReview) return null;

  return {
    mode: parsed.data.mode ?? "normal",
    commentRequired: true,
    stages,
    ...(parsed.data.requiredQualityReview ? { requiredQualityReview: parsed.data.requiredQualityReview } : {}),
    ...(monitor ? { monitor } : {}),
    ...(reviewPreset ? { reviewPreset } : {}),
    ...(authorizationPolicy ? { authorizationPolicy } : {}),
    ...(parsed.data.maxReviewRounds != null ? { maxReviewRounds: parsed.data.maxReviewRounds } : {}),
  };
}

export function parseIssueExecutionState(input: unknown): IssueExecutionState | null {
  if (input == null) return null;
  const parsed = issueExecutionStateSchema.safeParse(input);
  if (!parsed.success) return null;
  return parsed.data;
}

export function assigneePrincipal(input: AssigneeLike): IssueExecutionStagePrincipal | null {
  if (input.assigneeAgentId) {
    return { type: "agent", agentId: input.assigneeAgentId, userId: null };
  }
  if (input.assigneeUserId) {
    return { type: "user", userId: input.assigneeUserId, agentId: null };
  }
  return null;
}

function actorPrincipal(actor: ActorLike): IssueExecutionStagePrincipal | null {
  if (actor.agentId) return { type: "agent", agentId: actor.agentId, userId: null };
  if (actor.userId) return { type: "user", userId: actor.userId, agentId: null };
  return null;
}

function principalsEqual(a: IssueExecutionStagePrincipal | null, b: IssueExecutionStagePrincipal | null): boolean {
  if (!a || !b) return false;
  if (a.type !== b.type) return false;
  return a.type === "agent" ? a.agentId === b.agentId : a.userId === b.userId;
}

function resolveMaxReviewRounds(policy: IssueExecutionPolicy | null): number {
  const configured = policy?.maxReviewRounds;
  return typeof configured === "number" && configured > 0 ? configured : DEFAULT_MAX_REVIEW_ROUNDS;
}

/**
 * The human an issue is blocked on when agents exhaust their changes-requested
 * rounds and no agent manager can take it. Without one the loop keeps handing
 * back to the return assignee (pre-existing behavior) rather than stalling.
 */
function reviewEscalationUserId(issue: IssueLike): string | null {
  const responsible = issue.responsibleUserId?.trim();
  if (responsible) return responsible;
  const creator = issue.createdByUserId?.trim();
  if (creator) return creator;
  return null;
}

/**
 * The agent manager a review loop escalates to, when the caller resolved one
 * that is neither the reviewer making the decision nor the implementer the
 * loop keeps returning to.
 */
function reviewEscalationManager(
  input: TransitionInput,
  reviewer: IssueExecutionStagePrincipal | null,
  returnAssignee: IssueExecutionStagePrincipal,
): IssueExecutionStagePrincipal | null {
  const manager = input.reviewEscalationManager;
  if (manager?.type !== "agent" || !manager.agentId) return null;
  if (returnAssignee.type !== "agent") return null;
  if (principalsEqual(manager, reviewer) || principalsEqual(manager, returnAssignee)) return null;
  return { type: "agent", agentId: manager.agentId, userId: null };
}

function findStageById(policy: IssueExecutionPolicy, stageId: string | null | undefined) {
  if (!stageId) return null;
  return policy.stages.find((stage) => stage.id === stageId) ?? null;
}

function nextPendingStage(policy: IssueExecutionPolicy, state: IssueExecutionState | null) {
  const completed = new Set(state?.completedStageIds ?? []);
  return policy.stages.find((stage) => !completed.has(stage.id)) ?? null;
}

function nextPendingStageAfter(
  policy: IssueExecutionPolicy,
  completedStage: IssueExecutionStage,
  state: IssueExecutionState | null,
) {
  const completed = new Set(state?.completedStageIds ?? []);
  const completedIndex = policy.stages.findIndex((stage) => stage.id === completedStage.id);
  return policy.stages.find((stage, index) => index > completedIndex && !completed.has(stage.id)) ?? null;
}

export function stageParticipantKey(principal: Pick<IssueExecutionStagePrincipal, "type" | "agentId" | "userId">): string {
  return principal.type === "agent" ? `agent:${principal.agentId ?? ""}` : `user:${principal.userId ?? ""}`;
}

export type StageParticipantSelectionOptions = {
  preferred?: IssueExecutionStagePrincipal | null;
  exclude?: IssueExecutionStagePrincipal | null;
  loads?: ReadonlyMap<string, number> | null;
  ineligible?: ReadonlySet<string> | null;
};

/**
 * Picks who works a stage next. `preferred` wins when it is a participant (so a
 * review returns to the same reviewer after changes are requested). Otherwise
 * ineligible participants are skipped while an eligible one remains, and the
 * lowest load wins, with ties going to the order in `stage.participants`.
 * Without loads or ineligibility data this is the first non-excluded participant.
 */
export function selectStageParticipant(
  stage: IssueExecutionStage,
  opts?: StageParticipantSelectionOptions,
): IssueExecutionStagePrincipal | null {
  const participants = stage.participants.filter((participant) => !principalsEqual(participant, opts?.exclude ?? null));
  if (participants.length === 0) return null;
  if (opts?.preferred) {
    const preferred = participants.find((participant) => principalsEqual(participant, opts.preferred ?? null));
    if (preferred) return preferred;
  }
  const ineligible = opts?.ineligible;
  const eligible = ineligible && ineligible.size > 0
    ? participants.filter((participant) => !ineligible.has(stageParticipantKey(participant)))
    : participants;
  const candidates = eligible.length > 0 ? eligible : participants;
  const loads = opts?.loads;
  let chosen = candidates[0];
  if (loads && loads.size > 0) {
    let chosenLoad = loads.get(stageParticipantKey(chosen)) ?? 0;
    for (const candidate of candidates.slice(1)) {
      const load = loads.get(stageParticipantKey(candidate)) ?? 0;
      if (load < chosenLoad) {
        chosen = candidate;
        chosenLoad = load;
      }
    }
  }
  return chosen ? { type: chosen.type, agentId: chosen.agentId ?? null, userId: chosen.userId ?? null } : null;
}

function participantLoadOptions(input: TransitionInput): Pick<StageParticipantSelectionOptions, "loads" | "ineligible"> {
  return { loads: input.participantLoads ?? null, ineligible: input.ineligibleParticipants ?? null };
}

function stageHasParticipant(stage: IssueExecutionStage, participant: IssueExecutionStagePrincipal | null): boolean {
  if (!participant) return false;
  return stage.participants.some((candidate) => principalsEqual(candidate, participant));
}

export type UnreachableExecutionStage = {
  stageId: string;
  /** Zero-based position of the stage in `policy.stages`. */
  stageIndex: number;
  stageType: IssueExecutionStage["type"];
  /**
   * `executor_is_only_participant`: every participant is the executor, which
   * separation of duties excludes. `no_participants`: the stage lists nobody.
   */
  reason: "executor_is_only_participant" | "no_participants";
  executor: IssueExecutionStagePrincipal | null;
};

function principalLabel(principal: IssueExecutionStagePrincipal) {
  return principal.type === "agent" ? `agent ${principal.agentId ?? "(unknown)"}` : `user ${principal.userId ?? "(unknown)"}`;
}

/**
 * Explains why a stage has no eligible participant. Call it only for a stage
 * where `selectStageParticipant(stage, { exclude: executor })` returned null.
 */
export function describeUnreachableExecutionStage(input: {
  policy: IssueExecutionPolicy;
  stage: IssueExecutionStage;
  executor: IssueExecutionStagePrincipal | null;
}): UnreachableExecutionStage {
  return {
    stageId: input.stage.id,
    stageIndex: input.policy.stages.findIndex((candidate) => candidate.id === input.stage.id),
    stageType: input.stage.type,
    reason: input.stage.participants.length === 0 ? "no_participants" : "executor_is_only_participant",
    executor: input.executor,
  };
}

/**
 * Finds the first stage at or after `fromStageIndex` (default 0) that is not
 * completed and has no participant other than the executor.
 * Such a stage can never be approved, because the executor may not approve
 * their own work, so a review cycle that would reach it must not start.
 */
export function findUnreachableExecutionStage(input: {
  policy: IssueExecutionPolicy;
  fromStageIndex?: number;
  completedStageIds?: readonly string[] | null;
  executor: IssueExecutionStagePrincipal | null;
}): UnreachableExecutionStage | null {
  const completed = new Set(input.completedStageIds ?? []);
  const fromIndex = Math.max(input.fromStageIndex ?? 0, 0);
  for (const [index, stage] of input.policy.stages.entries()) {
    if (index < fromIndex || completed.has(stage.id)) continue;
    if (selectStageParticipant(stage, { exclude: input.executor })) continue;
    return describeUnreachableExecutionStage({ policy: input.policy, stage, executor: input.executor });
  }
  return null;
}

/**
 * Detects a pending review cycle that has already entered the deadlock: some
 * stage at or after the active one has no participant besides the executor.
 * Recovery uses it to name the cause instead of blaming the reviewer runtime.
 */
export function findUnreachableExecutionStageForIssue(issue: {
  executionPolicy?: unknown;
  executionState?: unknown;
}): UnreachableExecutionStage | null {
  const policy = normalizeIssueExecutionPolicy(issue.executionPolicy ?? null);
  const state = parseIssueExecutionState(issue.executionState);
  if (!policy || !state || state.status !== PENDING_STATUS || !state.returnAssignee) return null;
  const activeIndex = policy.stages.findIndex((stage) => stage.id === state.currentStageId);
  return findUnreachableExecutionStage({
    policy,
    fromStageIndex: activeIndex,
    completedStageIds: state.completedStageIds,
    executor: state.returnAssignee,
  });
}

export function formatUnreachableExecutionStage(gap: UnreachableExecutionStage): string {
  const stageName = `stage ${gap.stageIndex + 1} (${gap.stageType})`;
  if (gap.reason === "no_participants" || !gap.executor) {
    return `Execution ${stageName} has no participants, so it can never be completed. ` +
      "Add a participant to that stage in the execution policy.";
  }
  return `The executor (${principalLabel(gap.executor)}) is the only participant of execution ${stageName}, ` +
    "and the executor cannot approve their own work, so that stage can never be completed. " +
    "Add another participant to that stage in the execution policy, or hand the work to a different executor " +
    "before requesting review.";
}

export const UNREACHABLE_EXECUTION_STAGE_CODE = "execution_stage_unreachable";

function unreachableExecutionStageError(gap: UnreachableExecutionStage, prefix?: string) {
  const message = formatUnreachableExecutionStage(gap);
  return unprocessable(prefix ? `${prefix}: ${message}` : message, {
    code: UNREACHABLE_EXECUTION_STAGE_CODE,
    stageId: gap.stageId,
    stageIndex: gap.stageIndex,
    stageType: gap.stageType,
    reason: gap.reason,
  });
}

/** Keeps the historical message prefix and adds the cause and the fix. */
function noEligibleParticipantError(
  policy: IssueExecutionPolicy,
  stage: IssueExecutionStage,
  executor: IssueExecutionStagePrincipal | null,
) {
  return unreachableExecutionStageError(
    describeUnreachableExecutionStage({ policy, stage, executor }),
    `No eligible ${stage.type} participant is configured for this issue`,
  );
}

function assertLaterStagesReachable(input: {
  policy: IssueExecutionPolicy;
  stage: IssueExecutionStage;
  completedStageIds: readonly string[];
  executor: IssueExecutionStagePrincipal | null;
  action: string;
}) {
  const gap = findUnreachableExecutionStage({
    policy: input.policy,
    fromStageIndex: input.policy.stages.findIndex((candidate) => candidate.id === input.stage.id) + 1,
    completedStageIds: input.completedStageIds,
    executor: input.executor,
  });
  if (gap) {
    throw unreachableExecutionStageError(gap, input.action);
  }
}

function patchForPrincipal(principal: IssueExecutionStagePrincipal | null) {
  if (!principal) {
    return { assigneeAgentId: null, assigneeUserId: null };
  }
  return principal.type === "agent"
    ? { assigneeAgentId: principal.agentId ?? null, assigneeUserId: null }
    : { assigneeAgentId: null, assigneeUserId: principal.userId ?? null };
}

/** Actions an executor may take after a final approval handed delivery back to it. */
export const FINAL_APPROVAL_HAND_BACK_ALLOWED_ACTIONS = ["continue_delivery", "mark_done"] as const;

export type FinalStageApprovalOutcome =
  | { kind: "close"; status: "done" }
  | {
      kind: "hand_back";
      status: "in_progress" | "todo";
      returnAssignee: IssueExecutionStagePrincipal | null;
      assigneePatch: { assigneeAgentId: string | null; assigneeUserId: string | null };
    };

/**
 * What approving the last review/approval stage does to the task (fork APP-306).
 * When the executor explicitly marked the work complete (`completionRequested`)
 * the approval closes the task. Otherwise the executor only asked for review and
 * delivery (merge, release, verification, ...) is still theirs: the approval
 * clears the gate and hands the task back to them. The executor closes it later
 * with `done`, which a completed state lets through. The issue route and the
 * native finish path both decide from this function.
 */
export function finalStageApprovalOutcome(
  state: Pick<IssueExecutionState, "completionRequested" | "returnAssignee"> | null | undefined,
): FinalStageApprovalOutcome {
  if (state?.completionRequested === true) return { kind: "close", status: "done" };
  const returnAssignee = state?.returnAssignee ?? null;
  return {
    kind: "hand_back",
    status: returnAssignee ? "in_progress" : "todo",
    returnAssignee,
    assigneePatch: patchForPrincipal(returnAssignee),
  };
}

function buildCompletedState(previous: IssueExecutionState | null, currentStage: IssueExecutionStage): IssueExecutionState {
  const completedStageIds = Array.from(new Set([...(previous?.completedStageIds ?? []), currentStage.id]));
  const cycleDecisionIds = inheritCycleDecisionIds(previous);
  return {
    status: COMPLETED_STATUS,
    currentStageId: null,
    currentStageAttemptId: null,
    currentStageIndex: null,
    currentStageType: null,
    currentParticipant: null,
    returnAssignee: previous?.returnAssignee ?? null,
    reviewRequest: null,
    completedStageIds,
    lastDecisionId: previous?.lastDecisionId ?? null,
    lastDecisionOutcome: "approved",
    monitor: previous?.monitor ?? null,
    changesRequestedCount: 0,
    ...(previous?.completionRequested !== undefined ? { completionRequested: previous.completionRequested } : {}),
    ...(cycleDecisionIds !== undefined ? { cycleDecisionIds } : {}),
  };
}

function buildStateWithCompletedStages(input: {
  previous: IssueExecutionState | null;
  completedStageIds: string[];
  returnAssignee: IssueExecutionStagePrincipal | null;
}): IssueExecutionState {
  const cycleDecisionIds = inheritCycleDecisionIds(input.previous);
  return {
    status: input.previous?.status ?? PENDING_STATUS,
    currentStageId: input.previous?.currentStageId ?? null,
    currentStageAttemptId: input.previous?.currentStageAttemptId ?? null,
    currentStageIndex: input.previous?.currentStageIndex ?? null,
    currentStageType: input.previous?.currentStageType ?? null,
    currentParticipant: input.previous?.currentParticipant ?? null,
    returnAssignee: input.returnAssignee ?? input.previous?.returnAssignee ?? null,
    reviewRequest: input.previous?.reviewRequest ?? null,
    completedStageIds: input.completedStageIds,
    lastDecisionId: input.previous?.lastDecisionId ?? null,
    lastDecisionOutcome: input.previous?.lastDecisionOutcome ?? null,
    monitor: input.previous?.monitor ?? null,
    ...(cycleDecisionIds !== undefined ? { cycleDecisionIds } : {}),
  };
}

function buildSkippedStageCompletedState(input: {
  previous: IssueExecutionState | null;
  completedStageIds: string[];
  returnAssignee: IssueExecutionStagePrincipal | null;
}): IssueExecutionState {
  const cycleDecisionIds = inheritCycleDecisionIds(input.previous);
  return {
    status: COMPLETED_STATUS,
    currentStageId: null,
    currentStageAttemptId: null,
    currentStageIndex: null,
    currentStageType: null,
    currentParticipant: null,
    returnAssignee: input.returnAssignee ?? input.previous?.returnAssignee ?? null,
    reviewRequest: null,
    completedStageIds: input.completedStageIds,
    lastDecisionId: input.previous?.lastDecisionId ?? null,
    lastDecisionOutcome: input.previous?.lastDecisionOutcome ?? null,
    monitor: input.previous?.monitor ?? null,
    ...(cycleDecisionIds !== undefined ? { cycleDecisionIds } : {}),
  };
}

function buildPendingState(input: {
  previous: IssueExecutionState | null;
  stage: IssueExecutionStage;
  stageIndex: number;
  participant: IssueExecutionStagePrincipal;
  returnAssignee: IssueExecutionStagePrincipal | null;
  reviewRequest?: IssueExecutionState["reviewRequest"] | null;
  changesRequestedCount?: number;
  completionRequested?: boolean;
  preserveAttemptId?: boolean;
}): IssueExecutionState {
  const completionRequested = input.completionRequested ?? input.previous?.completionRequested;
  const cycleDecisionIds = inheritCycleDecisionIds(input.previous);
  const preserveAttemptId =
    input.preserveAttemptId === true &&
    input.previous?.status === PENDING_STATUS &&
    input.previous.currentStageId === input.stage.id &&
    principalsEqual(input.previous.currentParticipant, input.participant);
  return {
    status: PENDING_STATUS,
    currentStageId: input.stage.id,
    currentStageAttemptId: preserveAttemptId
      ? (input.previous?.currentStageAttemptId ?? null)
      : randomUUID(),
    currentStageIndex: input.stageIndex,
    currentStageType: input.stage.type,
    currentParticipant: input.participant,
    returnAssignee: input.returnAssignee,
    reviewRequest: input.reviewRequest ?? null,
    completedStageIds: input.previous?.completedStageIds ?? [],
    lastDecisionId: input.previous?.lastDecisionId ?? null,
    lastDecisionOutcome: input.previous?.lastDecisionOutcome ?? null,
    monitor: input.previous?.monitor ?? null,
    changesRequestedCount: input.changesRequestedCount ?? input.previous?.changesRequestedCount ?? 0,
    ...(input.previous?.reviewReplayUntilStageId && input.previous.reviewReplayUntilStageId !== input.stage.id
      ? { reviewReplayUntilStageId: input.previous.reviewReplayUntilStageId }
      : {}),
    ...(completionRequested !== undefined ? { completionRequested } : {}),
    ...(cycleDecisionIds !== undefined ? { cycleDecisionIds } : {}),
  };
}

function buildChangesRequestedState(
  previous: IssueExecutionState,
  currentStage: IssueExecutionStage,
  changesRequestedCount: number,
): IssueExecutionState {
  const cycleDecisionIds = inheritCycleDecisionIds(previous);
  return {
    ...previous,
    status: CHANGES_REQUESTED_STATUS,
    currentStageId: currentStage.id,
    currentStageAttemptId: null,
    currentStageType: currentStage.type,
    reviewRequest: null,
    lastDecisionOutcome: "changes_requested",
    changesRequestedCount,
    reviewReplayUntilStageId: changesRequestedCount ? previous.reviewReplayUntilStageId : undefined,
    ...(cycleDecisionIds !== undefined ? { cycleDecisionIds } : {}),
  };
}

function buildPendingStagePatch(input: {
  patch: Record<string, unknown>;
  previous: IssueExecutionState | null;
  policy: IssueExecutionPolicy;
  stage: IssueExecutionStage;
  participant: IssueExecutionStagePrincipal;
  returnAssignee: IssueExecutionStagePrincipal | null;
  reviewRequest?: IssueExecutionState["reviewRequest"] | null;
  changesRequestedCount?: number;
  completionRequested?: boolean;
  preserveAttemptId?: boolean;
}) {
  input.patch.status = "in_review";
  Object.assign(input.patch, patchForPrincipal(input.participant));
  input.patch.executionState = buildPendingState({
    previous: input.previous,
    stage: input.stage,
    stageIndex: input.policy.stages.findIndex((candidate) => candidate.id === input.stage.id),
    participant: input.participant,
    returnAssignee: input.returnAssignee,
    reviewRequest: input.reviewRequest,
    changesRequestedCount: input.changesRequestedCount,
    completionRequested: input.completionRequested,
    preserveAttemptId: input.preserveAttemptId,
  });
}

function clearExecutionStatePatch(input: {
  patch: Record<string, unknown>;
  issueStatus: string;
  requestedStatus?: string;
  returnAssignee: IssueExecutionStagePrincipal | null;
}): boolean {
  input.patch.executionState = null;
  if (input.requestedStatus === undefined && input.issueStatus === "in_review" && input.returnAssignee) {
    input.patch.status = "in_progress";
    Object.assign(input.patch, patchForPrincipal(input.returnAssignee));
    return true;
  }
  return false;
}

export function getRequiredExecutionStages(
  policy: IssueExecutionPolicy | null | undefined,
): IssueExecutionStage[] {
  if (!policy) return [];
  return policy.stages.filter(
    (stage) =>
      (stage.type === "review" || stage.type === "approval") &&
      stage.participants.length > 0,
  );
}

function participantKeys(stage: IssueExecutionStage): Set<string> {
  const keys = new Set<string>();
  for (const participant of stage.participants) {
    if (participant.type === "agent" && participant.agentId) {
      keys.add(`agent:${participant.agentId}`);
    } else if (participant.type === "user" && participant.userId) {
      keys.add(`user:${participant.userId}`);
    }
  }
  return keys;
}

export function isBoardApprovalStage(
  stage: Pick<IssueExecutionStage, "type" | "participants">,
): boolean {
  return (
    stage.type === "approval" &&
    stage.participants.some((participant) => participant.type === "user" && Boolean(participant.userId))
  );
}

export function stagePreserved(
  previousStage: IssueExecutionStage,
  nextStage: IssueExecutionStage | undefined,
): boolean {
  if (!nextStage) return false;
  if (nextStage.type !== previousStage.type) return false;
  if ((nextStage.approvalsNeeded ?? 1) < (previousStage.approvalsNeeded ?? 1)) return false;
  // Dropping the Reviewed-SHA requirement weakens the stage just like
  // lowering approvalsNeeded does.
  if (previousStage.requireReviewedSha === true && nextStage.requireReviewedSha !== true) return false;
  // Dropping or altering a boardDecisionRef marker removes protection on a
  // board-authorized approval stage.
  if (previousStage.boardDecisionRef && nextStage.boardDecisionRef !== previousStage.boardDecisionRef) {
    return false;
  }
  const prevKeys = participantKeys(previousStage);
  const nextKeys = participantKeys(nextStage);
  if (prevKeys.size !== nextKeys.size) return false;
  for (const key of prevKeys) {
    if (!nextKeys.has(key)) return false;
  }
  return true;
}

/**
 * Stamp server-side stage provenance (`addedBy`) onto a normalized policy.
 * Client-supplied `addedBy` values are always stripped/ignored: preserved
 * existing stages keep their stored `addedBy` (including `undefined` for
 * pre-existing or project-default stages), while new or replaced stages
 * record the acting principal.
 */
export function applyExecutionPolicyStageProvenance(input: {
  previousPolicy: IssueExecutionPolicy | null | undefined;
  nextPolicy: IssueExecutionPolicy | null;
  actor: IssueExecutionStageAddedBy | null;
}): IssueExecutionPolicy | null {
  if (!input.nextPolicy) return null;
  const previousById = new Map(
    (input.previousPolicy?.stages ?? []).map((stage) => [stage.id, stage]),
  );
  const stampedActor = input.actor
    ? { type: input.actor.type, id: input.actor.id }
    : null;
  const stages = input.nextPolicy.stages.map((stage) => {
    const { addedBy: _ignoredClientAddedBy, ...rest } = stage;
    const previousStage = previousById.get(stage.id);
    if (previousStage && stagePreserved(previousStage, stage)) {
      return previousStage.addedBy
        ? { ...rest, addedBy: { type: previousStage.addedBy.type, id: previousStage.addedBy.id } }
        : rest;
    }
    return stampedActor ? { ...rest, addedBy: stampedActor } : rest;
  });
  return {
    ...input.nextPolicy,
    stages,
  };
}

export function hasRemovedRequiredExecutionStages(
  previousPolicy: IssueExecutionPolicy | null | undefined,
  nextPolicy: IssueExecutionPolicy | null | undefined,
): IssueExecutionStage[] {
  const previousRequired = getRequiredExecutionStages(previousPolicy);
  if (previousRequired.length === 0) return [];
  const nextById = new Map(
    getRequiredExecutionStages(nextPolicy).map((stage) => [stage.id, stage]),
  );
  return previousRequired.filter((stage) => !stagePreserved(stage, nextById.get(stage.id)));
}

function decisionTimestampMs(value: Date | string | null | undefined): number {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? 0 : ms;
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? 0 : ms;
  }
  return 0;
}

function sortExecutionDecisionsChronologically(
  decisions: ReadonlyArray<ExecutionPolicyDecisionLike>,
): ExecutionPolicyDecisionLike[] {
  return decisions
    .map((decision, index) => ({ decision, index }))
    .sort((left, right) => {
      const timeDiff =
        decisionTimestampMs(left.decision.createdAt) -
        decisionTimestampMs(right.decision.createdAt);
      if (timeDiff !== 0) return timeDiff;
      const leftId = left.decision.id ?? "";
      const rightId = right.decision.id ?? "";
      if (leftId !== rightId) return leftId.localeCompare(rightId);
      return left.index - right.index;
    })
    .map((entry) => entry.decision);
}

export function evaluateExecutionPolicyStageSatisfaction(input: {
  policy: IssueExecutionPolicy | null | undefined;
  decisions: ReadonlyArray<ExecutionPolicyDecisionLike>;
  executionState?: IssueExecutionState | null;
  pendingDecision?: Pick<IssueExecutionDecision, "stageId" | "outcome"> | null;
}): {
  satisfied: boolean;
  unsatisfiedStages: UnsatisfiedExecutionStageSummary[];
} {
  const requiredStages = getRequiredExecutionStages(input.policy);
  if (requiredStages.length === 0) {
    return { satisfied: true, unsatisfiedStages: [] };
  }

  let scopedPersistedDecisions: ReadonlyArray<ExecutionPolicyDecisionLike>;
  if (input.executionState === undefined) {
    scopedPersistedDecisions = input.decisions;
  } else if (input.executionState === null || input.executionState.status === "idle") {
    // No stages have been completed in the current review cycle (for example a
    // fresh issue or an issue reopened from done/cancelled). Historical rows in
    // `issue_execution_decisions` from previous cycles must not satisfy it.
    scopedPersistedDecisions = [];
  } else if (Array.isArray(input.executionState.cycleDecisionIds)) {
    const cycleDecisionIds = new Set(input.executionState.cycleDecisionIds);
    scopedPersistedDecisions = input.decisions.filter(
      (decision) => typeof decision.id === "string" && cycleDecisionIds.has(decision.id),
    );
  } else {
    // Legacy state persisted before `cycleDecisionIds` existed: only stages
    // recorded as completed in this execution state may draw on persisted rows.
    const completedStageIds = new Set(input.executionState.completedStageIds);
    scopedPersistedDecisions = input.decisions.filter((decision) =>
      completedStageIds.has(decision.stageId),
    );
  }

  const orderedPersisted = sortExecutionDecisionsChronologically(scopedPersistedDecisions);

  const orderedAll: ExecutionPolicyDecisionLike[] = input.pendingDecision
    ? [
        ...orderedPersisted,
        {
          stageId: input.pendingDecision.stageId,
          outcome: input.pendingDecision.outcome,
        },
      ]
    : orderedPersisted;

  const unsatisfiedStages: UnsatisfiedExecutionStageSummary[] = [];

  for (const stage of requiredStages) {
    const approvalsNeeded = stage.approvalsNeeded ?? 1;
    let approvalsRecorded = 0;
    let lastOutcome: "approved" | "changes_requested" | null = null;
    for (const decision of orderedAll) {
      if (decision.stageId !== stage.id) continue;
      if (decision.outcome === "changes_requested") {
        approvalsRecorded = 0;
        lastOutcome = "changes_requested";
      } else if (decision.outcome === "approved") {
        approvalsRecorded += 1;
        lastOutcome = "approved";
      }
    }
    if (approvalsRecorded < approvalsNeeded || lastOutcome !== "approved") {
      unsatisfiedStages.push({
        stageId: stage.id,
        stageType: stage.type,
        approvalsNeeded,
        approvalsRecorded,
        lastOutcome,
      });
    }
  }

  return {
    satisfied: unsatisfiedStages.length === 0,
    unsatisfiedStages,
  };
}

function canAutoSkipPendingStage(input: {
  stage: IssueExecutionStage;
  returnAssignee: IssueExecutionStagePrincipal | null;
  requestedStatus?: string;
  existingState?: IssueExecutionState | null;
}) {
  if (
    input.existingState?.status === CHANGES_REQUESTED_STATUS ||
    input.existingState?.lastDecisionOutcome === "changes_requested"
  ) {
    return false;
  }
  if (input.requestedStatus !== "done" || input.stage.type !== "review" || !input.returnAssignee) {
    return false;
  }
  return input.stage.participants.length > 0 &&
    input.stage.participants.every((participant) => principalsEqual(participant, input.returnAssignee));
}

export function assertExpectedExecutionStageMatch(input: {
  executionState: unknown;
  expectedStageId: string;
  expectedStageAttemptId?: string | null;
  actor: ActorLike;
}): void {
  const state = parseIssueExecutionState(input.executionState);
  const currentStageAttemptId = state?.currentStageAttemptId ?? null;
  if (
    !state ||
    state.status !== PENDING_STATUS ||
    state.currentStageId !== input.expectedStageId ||
    (input.expectedStageAttemptId !== undefined && currentStageAttemptId !== input.expectedStageAttemptId)
  ) {
    throw conflict("This review or approval stage has changed. Refresh the task to see its current state.", {
      code: "execution_stage_changed",
      expectedExecutionStageId: input.expectedStageId,
      ...(input.expectedStageAttemptId !== undefined
        ? { expectedExecutionStageAttemptId: input.expectedStageAttemptId }
        : {}),
      currentStageId: state?.currentStageId ?? null,
      currentStageAttemptId,
      currentStageStatus: state?.status ?? null,
    });
  }
  const actor = actorPrincipal(input.actor);
  if (!state.currentParticipant || !principalsEqual(state.currentParticipant, actor)) {
    throw conflict("You are no longer the active reviewer or approver for this stage.", {
      code: "execution_stage_participant_mismatch",
      expectedExecutionStageId: input.expectedStageId,
      ...(input.expectedStageAttemptId !== undefined
        ? { expectedExecutionStageAttemptId: input.expectedStageAttemptId }
        : {}),
    });
  }
}

function applyIssueExecutionStageTransition(input: TransitionInput): TransitionResult {
  const patch: Record<string, unknown> = {};
  const existingState = parseIssueExecutionState(input.issue.executionState);
  const currentAssignee = assigneePrincipal(input.issue);
  const actor = actorPrincipal(input.actor);
  const requestedAssigneePatchProvided =
    input.requestedAssigneePatch.assigneeAgentId !== undefined || input.requestedAssigneePatch.assigneeUserId !== undefined;
  const explicitAssignee = assigneePrincipal(input.requestedAssigneePatch);
  const currentStage = input.policy ? findStageById(input.policy, existingState?.currentStageId) : null;
  const requestedStatus = input.requestedStatus;
  const requestedDecision = input.decision;
  const activeStage = currentStage && existingState?.status === PENDING_STATUS ? currentStage : null;
  const effectiveReviewRequest = input.reviewRequest === undefined
    ? existingState?.reviewRequest ?? null
    : input.reviewRequest;
  const maybeRestoreAgentReturnAssignee = (leavingStage: boolean) =>
    restoreAgentReturnAssigneePatch({
      requestedStatus,
      currentStatus: input.issue.status,
      currentAssignee,
      requestedAssigneePatch: input.requestedAssigneePatch,
      existingState,
      issue: input.issue,
      leavingStage,
    });

  if (requestedDecision !== undefined) {
    if (!activeStage) {
      throw unprocessable(
        "Submitting a structured review decision requires an active review or approval stage",
        { code: "no_active_execution_stage" },
      );
    }
    if (requestedDecision === "approve" && requestedStatus !== undefined && requestedStatus !== "done") {
      throw unprocessable(
        'decision "approve" cannot be combined with a non-done status',
        { code: "conflicting_execution_decision" },
      );
    }
    if (requestedDecision === "request_changes" && requestedStatus === "done") {
      throw unprocessable(
        'decision "request_changes" cannot be combined with status "done"',
        { code: "conflicting_execution_decision" },
      );
    }
  }

  if (!input.policy) {
    if (existingState) {
      patch.executionState = null;
      const restored = maybeRestoreAgentReturnAssignee(true);
      if (restored) {
        Object.assign(patch, restored);
        return { patch, workflowControlledAssignment: true };
      }
      if (input.issue.status === "in_review" && existingState.returnAssignee) {
        patch.status = "in_progress";
        Object.assign(patch, patchForPrincipal(existingState.returnAssignee));
      }
    }
    return { patch };
  }

  const issueClosed = input.issue.status === "done" || input.issue.status === "cancelled";
  // Reopening a closed issue straight into review (e.g. its PR gained a new
  // head after the earlier approval) starts a fresh review cycle below instead
  // of dropping the stage state and leaving nobody to review it (APP-1401).
  const reopeningClosedIssueForReview = issueClosed && requestedStatus === "in_review";
  if (
    issueClosed &&
    !reopeningClosedIssueForReview &&
    requestedStatus &&
    requestedStatus !== "done" &&
    requestedStatus !== "cancelled"
  ) {
    patch.executionState = null;
    const restored = maybeRestoreAgentReturnAssignee(false);
    if (restored) {
      Object.assign(patch, restored);
      return { patch, workflowControlledAssignment: true };
    }
    return { patch };
  }

  if (existingState?.currentStageId && !currentStage) {
    // The stored stage id no longer resolves against the (possibly just
    // replaced) policy — e.g. the caller PATCHed a brand-new executionPolicy
    // in the same request that regenerated stage ids. When a review cycle is
    // genuinely live (pending, or awaiting the assignee's response to
    // changes requested), letting `done` ride along on that request would
    // silently drop the cycle and mark the issue complete through a review
    // that never ran — so `done` is rejected. Every other requested status,
    // including a board cancellation that deliberately abandons the cycle,
    // keeps the established clear/return-to-executor behavior below, exactly
    // like a bare policy edit with no requested status.
    const hasLiveReviewCycle =
      existingState.status === PENDING_STATUS || existingState.status === CHANGES_REQUESTED_STATUS;
    if (hasLiveReviewCycle && requestedStatus === "done") {
      throw unprocessable(
        "This issue has an unexecuted review stage from a live review cycle. Resolve the review before marking it done.",
        { code: "unexecuted_review_stage" },
      );
    }
    const clearedAssignee = clearExecutionStatePatch({
      patch,
      issueStatus: input.issue.status,
      requestedStatus,
      returnAssignee: existingState.returnAssignee,
    });
    const restored = maybeRestoreAgentReturnAssignee(true);
    if (restored) {
      Object.assign(patch, restored);
      return { patch, workflowControlledAssignment: true };
    }
    return clearedAssignee ? { patch, workflowControlledAssignment: true } : { patch };
  }

  if (activeStage) {
    // While a stage is active the issue is held by a stage participant, so
    // the current assignee and the actor are reviewers/approvers, never the
    // executor. Every re-pend or stage advance in this block therefore keeps
    // the stored returnAssignee as-is — including null, for issues created
    // directly in review — instead of falling back to `currentAssignee` or
    // `actor`, which would record a reviewer as the executor and hand the
    // issue back to (and wake) them on final approval.
    const currentParticipant =
      existingState?.currentParticipant ??
      selectStageParticipant(activeStage, {
        ...participantLoadOptions(input),
        exclude: existingState?.returnAssignee ?? null,
      });
    if (!currentParticipant) {
      throw noEligibleParticipantError(input.policy, activeStage, existingState?.returnAssignee ?? null);
    }
    // A re-pend that a caller's status or assignee change triggers must not
    // put the issue back into a cycle that a later stage can never finish.
    const requestCanRepend = requestedStatus !== undefined || requestedAssigneePatchProvided;
    const assertRependReachable = () => {
      if (!requestCanRepend) return;
      assertLaterStagesReachable({
        policy: input.policy!,
        stage: activeStage,
        completedStageIds: existingState?.completedStageIds ?? [],
        executor: existingState?.returnAssignee ?? null,
        action: "Cannot re-open this review",
      });
    };

    // An escalated review is deliberately held by a human who is not in the
    // stage's configured participants. Re-selecting a configured (agent)
    // participant would silently undo the escalation on the next unrelated
    // PATCH, so the hold is sticky until the escalated human decides — their
    // own decisions fall through to the participant decision branch below.
    const escalatedHold =
      currentParticipant.type === "user" &&
      !stageHasParticipant(activeStage, currentParticipant) &&
      (existingState?.changesRequestedCount ?? 0) >= resolveMaxReviewRounds(input.policy);
    if (escalatedHold && !principalsEqual(currentParticipant, actor)) {
      // An empty patch would not override the caller's own requested fields,
      // so a status or assignee change from a non-escalated actor must be
      // rejected outright — mirroring the "only the active participant can
      // advance" rule below — and a drifted assignee must be re-asserted
      // rather than left pointing away from the escalated human.
      const attemptedAdvanceDuringHold =
        requestedDecision !== undefined ||
        (requestedStatus !== undefined && requestedStatus !== "in_review") ||
        (requestedAssigneePatchProvided && !principalsEqual(explicitAssignee, currentParticipant));
      if (attemptedAdvanceDuringHold) {
        throw unprocessable("Only the escalated reviewer can advance the current execution stage");
      }
      const holdDrifted =
        input.issue.status !== "in_review" ||
        !principalsEqual(currentAssignee, currentParticipant);
      if (holdDrifted) {
        patch.status = "in_review";
        Object.assign(patch, patchForPrincipal(currentParticipant));
        patch.executionState = buildPendingState({
          previous: existingState,
          stage: activeStage,
          stageIndex: input.policy.stages.findIndex((candidate) => candidate.id === activeStage.id),
          participant: currentParticipant,
          returnAssignee: existingState?.returnAssignee ?? null,
          reviewRequest: effectiveReviewRequest,
          preserveAttemptId: true,
        });
      }
      return { patch };
    }
    if (!escalatedHold && !stageHasParticipant(activeStage, currentParticipant)) {
      const participant = selectStageParticipant(activeStage, {
        ...participantLoadOptions(input),
        preferred: explicitAssignee ?? existingState?.currentParticipant ?? null,
        exclude: existingState?.returnAssignee ?? null,
      });
      if (!participant) {
        const clearedAssignee = clearExecutionStatePatch({
          patch,
          issueStatus: input.issue.status,
          requestedStatus,
          returnAssignee: existingState?.returnAssignee ?? null,
        });
        return clearedAssignee ? { patch, workflowControlledAssignment: true } : { patch };
      }

      assertRependReachable();
      buildPendingStagePatch({
        patch,
        previous: existingState,
        policy: input.policy,
        stage: activeStage,
        participant,
        returnAssignee: existingState?.returnAssignee ?? null,
        reviewRequest: effectiveReviewRequest,
      });
      return {
        patch,
        workflowControlledAssignment: true,
      };
    }

    if (principalsEqual(currentParticipant, actor)) {
      if (requestedDecision === "approve" || requestedStatus === "done") {
        // A flagged review stage reports the missing Reviewed-SHA line first,
        // so an omitted comment gets the specific error and the line format.
        if (
          activeStage.type === "review" &&
          activeStage.requireReviewedSha === true &&
          parseReviewedSha(input.commentBody) === null &&
          !waivesReviewedShaWithoutPullRequest(activeStage, input.commentBody, input.linkedPullRequests)
        ) {
          throw unprocessable(`${REVIEWED_SHA_REQUIRED_MESSAGE} ${REVIEWED_TARGET_NO_PR_HINT}`, {
            code: "reviewed_sha_required",
            stageId: activeStage.id,
            stageType: activeStage.type,
          });
        }
        if (!input.commentBody?.trim()) {
          throw unprocessable(
            `Approving a review or approval stage requires a comment. ${STAGE_DECISION_COMMENT_HINT} ${STRUCTURED_DECISION_GUIDANCE}`,
            { code: "structured_review_decision_required", stageId: activeStage.id, stageType: activeStage.type },
          );
        }
        const approvedState = buildCompletedState(existingState, activeStage);
        // Only stages after the stage being approved are advance candidates.
        // Scanning the whole policy could wrap back to the first stage when
        // earlier completedStageIds no longer match the policy (e.g. stage ids
        // were regenerated by a mid-flow policy edit), turning a final-stage
        // approval into an endless re-review loop (#7893).
        const nextStage = nextPendingStageAfter(input.policy, activeStage, approvedState);

        const decision = {
          stageId: activeStage.id,
          stageType: activeStage.type,
          outcome: "approved" as const,
          body: input.commentBody.trim(),
        };

        if (!nextStage) {
          patch.executionState = approvedState;
          const outcome = finalStageApprovalOutcome(existingState);
          if (outcome.kind === "close") {
            if (requestedStatus === undefined) {
              patch.status = "done";
            }
            if (!existingState?.returnAssignee) {
              // No executor to hand back to: don't leave the closed issue
              // assigned to the final reviewer.
              Object.assign(patch, patchForPrincipal(null));
              return { patch, decision, workflowControlledAssignment: true };
            }
            return { patch, decision };
          }
          patch.status = outcome.status;
          Object.assign(patch, outcome.assigneePatch);
          return { patch, decision, workflowControlledAssignment: true };
        }

        const participant = selectStageParticipant(nextStage, {
          ...participantLoadOptions(input),
          preferred: explicitAssignee,
          exclude: existingState?.returnAssignee ?? null,
        });
        if (!participant) {
          throw noEligibleParticipantError(input.policy, nextStage, existingState?.returnAssignee ?? null);
        }

        buildPendingStagePatch({
          patch,
          // Re-approving an earlier stage must not give the requesting agent
          // a fresh round budget each time it asks for changes.
          previous: actor?.type === "agent" && existingState?.reviewReplayUntilStageId
            ? {
                ...approvedState,
                reviewReplayUntilStageId: existingState.reviewReplayUntilStageId,
                changesRequestedCount: existingState.changesRequestedCount,
              }
            : approvedState,
          policy: input.policy,
          stage: nextStage,
          participant,
          returnAssignee: existingState?.returnAssignee ?? null,
          reviewRequest: input.reviewRequest ?? null,
        });
        return {
          patch,
          decision,
          workflowControlledAssignment: true,
        };
      }

      if (
        input.allowBoardOverride &&
        requestedDecision === undefined &&
        requestedStatus &&
        requestedStatus !== "in_review" &&
        requestedStatus !== "in_progress"
      ) {
        patch.executionState = null;
        const restored = maybeRestoreAgentReturnAssignee(true);
        if (restored) {
          Object.assign(patch, restored);
          return { patch, workflowControlledAssignment: true };
        }
        return { patch };
      }

      if (
        !input.allowBoardOverride &&
        requestedDecision === undefined &&
        requestedStatus !== undefined &&
        requestedStatus !== "in_review" &&
        requestedStatus !== "in_progress"
      ) {
        throw unprocessable(
          `Cannot patch status to "${requestedStatus}" while an active ${activeStage.type} stage is pending. ${STRUCTURED_DECISION_GUIDANCE}`,
          { code: "structured_review_decision_required", stageId: activeStage.id, stageType: activeStage.type },
        );
      }

      if (requestedDecision === "request_changes" || (requestedStatus && requestedStatus !== "in_review")) {
        if (!input.commentBody?.trim()) {
          throw unprocessable(
            `Requesting changes requires a comment. ${STAGE_DECISION_COMMENT_HINT} ${STRUCTURED_DECISION_GUIDANCE}`,
            { code: "structured_review_decision_required", stageId: activeStage.id, stageType: activeStage.type },
          );
        }
        if (!existingState) {
          throw unprocessable("This execution stage has no execution state to request changes on");
        }
        // APP-3503: a null return assignee falls back to the issue creator.
        // APP-651: if there is still no return assignee (e.g. legacy or integration-opened
        // review issue with no executor or creator), allow request_changes and move to unassigned todo.
        const changesState = withChangesReturnAssignee(existingState, input.issue) ?? existingState;
        const returnAssignee = changesState.returnAssignee ?? null;
        const decision = {
          stageId: activeStage.id,
          stageType: activeStage.type,
          outcome: "changes_requested" as const,
          body: input.commentBody.trim(),
        };
        // Human decisions reset the round counter: the cap exists to stop
        // unattended agent↔agent ping-pong, not to limit human review.
        const actorIsHuman = actor?.type === "user";
        const nextRounds = actorIsHuman ? 0 : (changesState.changesRequestedCount ?? 0) + 1;
        if (!actorIsHuman && nextRounds >= resolveMaxReviewRounds(input.policy)) {
          const manager = returnAssignee ? reviewEscalationManager(input, actor, returnAssignee) : null;
          if (manager) {
            // Rounds exhausted: hand the issue to the implementer's manager
            // rather than the Board. The stage stays in changes_requested
            // with the implementer as return assignee, so the manager can
            // re-scope, reassign back (the implementer's resubmission
            // re-pends the review), or cancel. The counter restarts here so a
            // handed-back loop gets its full rounds again.
            patch.status = "in_progress";
            Object.assign(patch, patchForPrincipal(manager));
            patch.executionState = buildChangesRequestedState(changesState, activeStage, 0);
            return {
              patch,
              decision,
              workflowControlledAssignment: true,
            };
          }
          const escalationUserId = reviewEscalationUserId(input.issue);
          if (escalationUserId) {
            // Rounds exhausted and no agent manager: block the issue on the
            // responsible human, mirroring the manager hand-off. The stage
            // stays in changes_requested (not pending), so no approve card or
            // action exists until the reviewer approves a resubmission. The
            // human re-scopes, reassigns to the implementer (whose
            // resubmission re-pends the review with full rounds), or cancels.
            patch.status = "blocked";
            Object.assign(patch, patchForPrincipal({ type: "user", agentId: null, userId: escalationUserId }));
            patch.executionState = buildChangesRequestedState(changesState ?? existingState, activeStage, 0);
            patch.unblockDescriptor = {
              owner: { userId: escalationUserId },
              action: REVIEW_LOOP_UNBLOCK_ACTION,
            };
            return {
              patch,
              decision,
              workflowControlledAssignment: true,
              workflowBlocked: true,
            };
          }
        }
        patch.status = returnAssignee ? "in_progress" : "todo";
        Object.assign(patch, patchForPrincipal(returnAssignee));
        patch.executionState = buildChangesRequestedState(changesState ?? existingState, activeStage, nextRounds);
        return {
          patch,
          decision,
          workflowControlledAssignment: true,
        };
      }
    }

    const attemptedStageAdvance =
      requestedDecision !== undefined ||
      (requestedStatus !== undefined && requestedStatus !== "in_review") ||
      (requestedAssigneePatchProvided && !principalsEqual(explicitAssignee, currentParticipant));
    const stageStateDrifted =
      input.issue.status !== "in_review" ||
      !principalsEqual(currentAssignee, currentParticipant) ||
      !principalsEqual(existingState?.currentParticipant ?? null, currentParticipant);

    if (input.allowBoardOverride && attemptedStageAdvance) {
      if (requestedStatus !== undefined && requestedStatus !== "in_review") {
        patch.executionState = null;
        const restored = maybeRestoreAgentReturnAssignee(true);
        if (restored) {
          Object.assign(patch, restored);
          return { patch, workflowControlledAssignment: true };
        }
        return { patch };
      }
      // Assignee-only override: the issue stays in_review, so clearing the
      // execution state would strand it with no participant or return
      // assignment. Re-pend the stage when the board's chosen assignee is an
      // eligible stage participant; otherwise (unassign or a non-participant)
      // dissolve the review — storing an ineligible participant would be
      // silently replaced by the stage-membership repair on the next
      // transition.
      if (explicitAssignee && stageHasParticipant(activeStage, explicitAssignee)) {
        // Re-pending keeps the same returnAssignee, so the board must not be
        // able to restore a cycle that a later stage can never finish.
        assertRependReachable();
        buildPendingStagePatch({
          patch,
          previous: existingState,
          policy: input.policy,
          stage: activeStage,
          participant: explicitAssignee,
          returnAssignee: existingState?.returnAssignee ?? null,
          reviewRequest: effectiveReviewRequest,
        });
        return { patch };
      }
      patch.executionState = null;
      if (input.issue.status === "in_review") {
        patch.status = "in_progress";
      }
      return { patch };
    }

    if ((attemptedStageAdvance && !stageStateDrifted) || requestedStatus === "done" || requestedDecision !== undefined) {
      throw unprocessable(
        `Only the active reviewer or approver can advance the current execution stage. ${STRUCTURED_DECISION_GUIDANCE}`,
        { code: "active_reviewer_required", stageId: activeStage.id, stageType: activeStage.type },
      );
    }

    if (stageStateDrifted) {
      assertRependReachable();
      buildPendingStagePatch({
        patch,
        previous: existingState,
        policy: input.policy,
        stage: activeStage,
        participant: currentParticipant,
        returnAssignee: existingState?.returnAssignee ?? null,
        reviewRequest: effectiveReviewRequest,
        preserveAttemptId: true,
      });
      return {
        patch,
        workflowControlledAssignment: true,
      };
    }

    return { patch };
  }

  const shouldStartWorkflow =
    requestedStatus === "done" ||
    requestedStatus === "in_review";

  if (!shouldStartWorkflow) {
    const restored = maybeRestoreAgentReturnAssignee(false);
    if (restored) {
      Object.assign(patch, restored);
      return { patch, workflowControlledAssignment: true };
    }
    return { patch };
  }

  // A workflow whose execution already completed is terminal for approve/done:
  // closing the issue must not restart the chain at the first stage (#7893).
  if (requestedStatus === "done" && existingState?.status === COMPLETED_STATUS) {
    return { patch };
  }

  // Asking for review again after the chain already completed (typically the
  // executor pushed a new PR head after approval and needs a fresh exact-SHA
  // review) starts a new review cycle from the first stage. Without this, every
  // stage still reads as completed, no reviewer is assigned, and an agent's
  // `in_review` hand-off is rejected for having no review path (APP-1401).
  const freshCycleState =
    requestedStatus === "in_review" &&
    (reopeningClosedIssueForReview || existingState?.status === COMPLETED_STATUS)
      ? buildFreshReviewCycleState(
          existingState ?? blankExecutionState(),
          currentAssignee,
          !issueClosed && input.issue.status !== "in_review",
        )
      : null;
  const resubmission = !freshCycleState && existingState?.status === CHANGES_REQUESTED_STATUS && currentStage
    ? resolveReviewResubmission(input.policy, existingState, currentStage)
    : null;
  const cycleState = freshCycleState ?? resubmission?.state ?? existingState;
  let pendingStage = resubmission?.stage ?? nextPendingStage(input.policy, cycleState);
  if (!pendingStage) return { patch };

  // APP-3503: a missing return assignee falls back to the current assignee, then the actor.
  // APP-4214: after changes were requested the issue is back with its executor, so if
  // it has since been reassigned, whoever holds it now is the executor resubmitting the
  // work. Keeping the previous executor would exclude the wrong principal and can leave
  // a later stage unreachable (e.g. a Board submitter who is also the only approver).
  const reassignedAfterChangesRequested =
    cycleState?.status === CHANGES_REQUESTED_STATUS &&
    currentAssignee !== null &&
    !principalsEqual(currentAssignee, cycleState.returnAssignee);
  const returnAssignee = reassignedAfterChangesRequested
    ? currentAssignee
    : cycleState?.returnAssignee ?? currentAssignee ?? actor;
  const skippedStageIds = [...(cycleState?.completedStageIds ?? [])];
  let participant = selectStageParticipant(pendingStage, {
    ...participantLoadOptions(input),
    preferred: explicitAssignee ?? (pendingStage === currentStage ? resubmission?.state.currentParticipant : null),
    exclude: returnAssignee,
  });
  while (!participant && canAutoSkipPendingStage({ stage: pendingStage, returnAssignee, requestedStatus, existingState: cycleState })) {
    skippedStageIds.push(pendingStage.id);
    pendingStage = nextPendingStage(
      input.policy,
      buildStateWithCompletedStages({
        previous: cycleState,
        completedStageIds: skippedStageIds,
        returnAssignee,
      }),
    );
    if (!pendingStage) {
      patch.executionState = buildSkippedStageCompletedState({
        previous: cycleState,
        completedStageIds: skippedStageIds,
        returnAssignee,
      });
      return { patch };
    }
    participant = selectStageParticipant(pendingStage, {
      ...participantLoadOptions(input),
      preferred: explicitAssignee,
      exclude: returnAssignee,
    });
  }
  if (!participant) {
    throw noEligibleParticipantError(input.policy, pendingStage, returnAssignee);
  }
  // Reject up front, before the reviewer does any work, when a later stage
  // would have nobody left once the executor is excluded.
  assertLaterStagesReachable({
    policy: input.policy,
    stage: pendingStage,
    completedStageIds: skippedStageIds,
    executor: returnAssignee,
    action: "Cannot start this review",
  });

  buildPendingStagePatch({
    patch,
    previous:
      skippedStageIds.length === (cycleState?.completedStageIds ?? []).length
        ? cycleState
        : buildStateWithCompletedStages({
            previous: cycleState,
            completedStageIds: skippedStageIds,
            returnAssignee,
          }),
    policy: input.policy,
    stage: pendingStage,
    participant,
    returnAssignee,
    reviewRequest: input.reviewRequest ?? null,
    // Recomputed on every executor hand-off (including resubmission after
    // changes requested): only an explicit `done` counts as completion.
    completionRequested: requestedStatus === "done",
  });
  return {
    patch,
    workflowControlledAssignment: true,
  };
}

function applyMonitorTransition(input: TransitionInput, stagePatch: Record<string, unknown>) {
  const patch: Record<string, unknown> = {};
  const previousPolicy = input.previousPolicy ?? normalizeIssueExecutionPolicy(input.issue.executionPolicy ?? null);
  const existingState = parseIssueExecutionState(input.issue.executionState);
  const currentMonitorState = derivePersistedMonitorState({
    issue: input.issue,
    state: existingState,
    policy: previousPolicy,
  });
  const nextStatus =
    typeof stagePatch.status === "string"
      ? (stagePatch.status as string)
      : input.requestedStatus ?? input.issue.status;
  const { assigneeAgentId, assigneeUserId } = nextAssigneeIds({
    issue: input.issue,
    requestedAssigneePatch: input.requestedAssigneePatch,
    stagePatch,
  });
  const stageState =
    stagePatch.executionState !== undefined
      ? parseIssueExecutionState(stagePatch.executionState)
      : existingState;
  const invalidReason = input.policy?.monitor
    ? monitorClearReasonForIssue(nextStatus, assigneeAgentId, assigneeUserId)
    : null;

  let targetMonitorState = currentMonitorState;

  if (input.policy?.monitor) {
    if (invalidReason) {
      if (input.monitorExplicitlyUpdated) {
        throw unprocessable(MONITOR_INVALID_MESSAGE);
      }
      patch.executionPolicy = stripMonitorFromExecutionPolicy(input.policy);
      patch.monitorNextCheckAt = null;
      patch.monitorWakeRequestedAt = null;
      targetMonitorState = buildClearedMonitorState({
        previous: currentMonitorState,
        clearReason: invalidReason,
        clearedAt: new Date(),
      });
    } else {
      const exhaustedReason = exhaustedMonitorClearReason({
        monitor: input.policy.monitor,
        attemptCount: currentMonitorState?.attemptCount ?? 0,
        now: new Date(),
      });
      if (exhaustedReason) {
        if (input.monitorExplicitlyUpdated) {
          throw unprocessable(MONITOR_BOUNDS_EXHAUSTED_MESSAGE, { clearReason: exhaustedReason });
        }
        patch.executionPolicy = stripMonitorFromExecutionPolicy(input.policy);
        patch.monitorNextCheckAt = null;
        patch.monitorWakeRequestedAt = null;
        targetMonitorState = buildClearedMonitorState({
          previous: currentMonitorState,
          clearReason: exhaustedReason,
          clearedAt: new Date(),
        });
      } else {
        patch.monitorNextCheckAt = new Date(input.policy.monitor.nextCheckAt);
        patch.monitorWakeRequestedAt = null;
        patch.monitorNotes = input.policy.monitor.notes ?? null;
        patch.monitorScheduledBy = input.policy.monitor.scheduledBy;
        targetMonitorState = buildScheduledMonitorState(currentMonitorState, input.policy.monitor);
      }
    }
  } else if (previousPolicy?.monitor) {
    patch.monitorNextCheckAt = null;
    patch.monitorWakeRequestedAt = null;
    targetMonitorState = buildClearedMonitorState({
      previous: currentMonitorState,
      clearReason:
        input.monitorExplicitlyUpdated
          ? "manual"
          : monitorClearReasonForIssue(nextStatus, assigneeAgentId, assigneeUserId) ?? "manual",
      clearedAt: new Date(),
    });
  }

  // A deferral for an assignee that could not run belongs to that assignee; a
  // new assignee starts from the saved schedule, without the old backoff.
  const rawExecutionState =
    input.issue.executionState && typeof input.issue.executionState === "object" && !Array.isArray(input.issue.executionState)
      ? (input.issue.executionState as Record<string, unknown>)
      : null;
  const rawDeferral = rawExecutionState?.monitorDeferral;
  const dropAgentHoldDeferral =
    assigneeAgentId !== (input.issue.assigneeAgentId ?? null) &&
    Boolean(rawDeferral) && typeof rawDeferral === "object" &&
    (rawDeferral as Record<string, unknown>).reason === ISSUE_MONITOR_AGENT_HOLD_DEFERRAL_REASON;

  if (stagePatch.executionState !== undefined || !monitorStatesEqual(currentMonitorState, targetMonitorState)) {
    const nextExecutionState = executionStateWithMonitor(stageState, targetMonitorState);
    const previousDeferral =
      !dropAgentHoldDeferral &&
      !input.monitorExplicitlyUpdated &&
      targetMonitorState?.status === "scheduled" &&
      currentMonitorState?.status === "scheduled" &&
      currentMonitorState.nextCheckAt === targetMonitorState.nextCheckAt &&
      input.issue.executionState &&
      typeof input.issue.executionState === "object" &&
      !Array.isArray(input.issue.executionState) &&
      "monitorDeferral" in input.issue.executionState
        ? (input.issue.executionState as Record<string, unknown>).monitorDeferral
        : undefined;
    patch.executionState =
      nextExecutionState && previousDeferral !== undefined
        ? { ...nextExecutionState, monitorDeferral: previousDeferral }
        : nextExecutionState;
  } else if (dropAgentHoldDeferral && rawExecutionState) {
    const { monitorDeferral: _staleDeferral, ...withoutDeferral } = rawExecutionState;
    patch.executionState = withoutDeferral;
  }

  return patch;
}

export function buildInitialIssueMonitorFields(input: {
  policy: IssueExecutionPolicy | null;
  status: string;
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
}) {
  if (!input.policy?.monitor) return {};
  if (!issueAllowsMonitor(input.status, input.assigneeAgentId ?? null, input.assigneeUserId ?? null)) {
    throw unprocessable(MONITOR_INVALID_MESSAGE);
  }
  const exhaustedReason = exhaustedMonitorClearReason({
    monitor: input.policy.monitor,
    attemptCount: 0,
    now: new Date(),
  });
  if (exhaustedReason) {
    throw unprocessable(MONITOR_BOUNDS_EXHAUSTED_MESSAGE, { clearReason: exhaustedReason });
  }

  const monitorState = buildScheduledMonitorState(null, input.policy.monitor);
  return {
    monitorNextCheckAt: new Date(input.policy.monitor.nextCheckAt),
    monitorWakeRequestedAt: null,
    monitorNotes: input.policy.monitor.notes ?? null,
    monitorScheduledBy: input.policy.monitor.scheduledBy,
    executionState: executionStateWithMonitor(null, monitorState) as Record<string, unknown> | null,
  };
}

export function buildIssueMonitorTriggeredPatch(input: {
  issue: IssueLike;
  policy: IssueExecutionPolicy | null;
  triggeredAt: Date;
}) {
  const existingState = parseIssueExecutionState(input.issue.executionState);
  const currentMonitorState = derivePersistedMonitorState({
    issue: input.issue,
    state: existingState,
    policy: input.policy,
  });
  const nextMonitorState = buildTriggeredMonitorState({
    previous: currentMonitorState,
    triggeredAt: input.triggeredAt,
  });

  return {
    executionPolicy: stripMonitorFromExecutionPolicy(input.policy) as Record<string, unknown> | null,
    executionState: executionStateWithMonitor(existingState, nextMonitorState) as Record<string, unknown> | null,
    monitorNextCheckAt: null,
    monitorWakeRequestedAt: null,
    monitorLastTriggeredAt: input.triggeredAt,
    monitorAttemptCount: nextMonitorState.attemptCount,
    monitorNotes: nextMonitorState.notes,
    monitorScheduledBy: nextMonitorState.scheduledBy,
  };
}

export function buildIssueMonitorClearedPatch(input: {
  issue: IssueLike;
  policy: IssueExecutionPolicy | null;
  clearReason: IssueExecutionMonitorClearReason;
  clearedAt?: Date;
}) {
  const existingState = parseIssueExecutionState(input.issue.executionState);
  const currentMonitorState = derivePersistedMonitorState({
    issue: input.issue,
    state: existingState,
    policy: input.policy,
  });
  const nextMonitorState = buildClearedMonitorState({
    previous: currentMonitorState,
    clearReason: input.clearReason,
    clearedAt: input.clearedAt ?? new Date(),
  });

  return {
    executionPolicy: stripMonitorFromExecutionPolicy(input.policy) as Record<string, unknown> | null,
    executionState: executionStateWithMonitor(existingState, nextMonitorState) as Record<string, unknown> | null,
    monitorNextCheckAt: null,
    monitorWakeRequestedAt: null,
  };
}

export function applyIssueExecutionPolicyTransition(input: TransitionInput): TransitionResult {
  if (input.administrativeClose) {
    if (input.requestedStatus !== "done" && input.requestedStatus !== "cancelled") {
      throw unprocessable('skipExecutionPolicy requires status "done" or "cancelled"', {
        code: "administrative_close_status_required",
      });
    }
    if (input.decision !== undefined) {
      throw unprocessable("skipExecutionPolicy cannot be combined with a review decision", {
        code: "conflicting_execution_decision",
      });
    }
    // Monitor bookkeeping still runs (a closed task keeps no wait), but no
    // stage state survives: the close is not a review outcome.
    const patch = applyMonitorTransition(input, { executionState: null });
    patch.executionState = null;
    return { patch };
  }
  const stageResult = applyIssueExecutionStageTransition(input);
  const monitorPatch = applyMonitorTransition(input, stageResult.patch);
  Object.assign(stageResult.patch, monitorPatch);
  return stageResult;
}

/** Status decision reason when verified native work enters a configured review stage. */
export const COMPLETION_REVIEW_STAGE_REASON = "execution_stage_review_required";
/**
 * Status decision reason when a native run's own final-stage approval hands
 * delivery back to the executor (fork APP-306) instead of closing the task.
 */
export const EXECUTION_STAGE_HAND_BACK_REASON = "execution_stage_approved_hand_back";
/** Status decision reason when the configured review policy refuses the completion, as the route would. */
export const COMPLETION_REVIEW_STAGE_REJECTED_REASON = "execution_stage_transition_rejected";

export type CompletionReviewStageEntry =
  | { kind: "none" }
  | { kind: "starts"; patch: Record<string, unknown>; state: IssueExecutionState }
  | { kind: "rejected"; message: string };

/**
 * What a worker's completion does to the task's configured execution policy,
 * exactly as the issue route would apply `status: "done"`: start the next
 * pending stage (with the monitor transition for the new assignee), leave the
 * task free to close, or refuse the transition. Refusals fail closed.
 */
export function completionReviewStageEntry(issue: IssueLike, actorAgentId: string): CompletionReviewStageEntry {
  let patch: Record<string, unknown>;
  try {
    const policy = normalizeIssueExecutionPolicy(issue.executionPolicy ?? null);
    if (!policy) return { kind: "none" };
    ({ patch } = applyIssueExecutionPolicyTransition({
      issue, policy, previousPolicy: policy, requestedStatus: "done",
      requestedAssigneePatch: {}, actor: { agentId: actorAgentId, userId: null },
    }));
  } catch (error) {
    return { kind: "rejected", message: error instanceof Error ? error.message : String(error) };
  }
  const state = patch.executionState as IssueExecutionState | null | undefined;
  if (patch.status !== "in_review" || state?.status !== "pending" || !state.currentParticipant) return { kind: "none" };
  return { kind: "starts", patch, state };
}

/**
 * Whether approving the active pending stage would start another required
 * stage instead of completing the policy. Uses the same advancement predicate
 * as the stage transition, so decision guidance cannot drift from enforcement.
 */
export function isActiveIntermediateExecutionStage(policyInput: unknown, stateInput: unknown): boolean {
  const policy = normalizeIssueExecutionPolicy(policyInput ?? null);
  const state = parseIssueExecutionState(stateInput);
  if (!policy || state?.status !== PENDING_STATUS) return false;
  const currentStage = findStageById(policy, state.currentStageId);
  if (!currentStage) return false;
  return nextPendingStageAfter(policy, currentStage, buildCompletedState(state, currentStage)) !== null;
}

export function applyIssueMonitorPolicyTransition(input: TransitionInput): TransitionResult {
  return { patch: applyMonitorTransition(input, {}) };
}

/**
 * True when an issue is in `in_review` and its active pending execution stage
 * is a read-only `review` stage owned by `agentId`. Unlike an implementation
 * task parked in `in_review` waiting on a human reviewer, an interrupted or
 * blocked run here belongs to the active agent reviewer.
 */
export function isActiveAgentReviewStage(
  issue: Pick<IssueLike, "status" | "assigneeAgentId" | "assigneeUserId" | "executionState">,
  agentId: string | null | undefined,
): boolean {
  if (issue.status !== "in_review" || !agentId || issue.assigneeUserId || issue.assigneeAgentId !== agentId) {
    return false;
  }
  const state = parseIssueExecutionState(issue.executionState);
  return (
    state?.status === "pending" &&
    state.currentStageType === "review" &&
    state.currentParticipant?.type === "agent" &&
    state.currentParticipant.agentId === agentId
  );
}

/** Reason recorded when a recovery path restores a pending agent review/approval stage to `in_review`. */
export const REVIEW_STAGE_RECOVERY_RESTORED = "review_stage_recovery_restored";

/**
 * True when `agentId` is the assigned agent participant of the issue's
 * currently pending `review` or `approval` execution stage, regardless of
 * the issue's workflow status. Recovery paths use this to restore a stage
 * that a blocked recovery hold parked back to `in_review` instead of
 * downgrading it to `todo`/`in_progress`.
 */
export function hasPendingAgentExecutionStage(
  issue: Pick<IssueLike, "assigneeAgentId" | "assigneeUserId" | "executionState" | "executionPolicy">,
  agentId: string | null | undefined,
): boolean {
  if (!agentId || issue.assigneeUserId || issue.assigneeAgentId !== agentId) return false;
  const state = parseIssueExecutionState(issue.executionState);
  if (
    state?.status !== PENDING_STATUS ||
    (state.currentStageType !== "review" && state.currentStageType !== "approval") ||
    state.currentParticipant?.type !== "agent" ||
    state.currentParticipant.agentId !== agentId
  ) {
    return false;
  }
  let policy: IssueExecutionPolicy | null;
  try {
    policy = normalizeIssueExecutionPolicy(issue.executionPolicy ?? null);
  } catch {
    return false;
  }
  const stage = policy ? findStageById(policy, state.currentStageId) : null;
  return stage?.type === "review" || stage?.type === "approval";
}
