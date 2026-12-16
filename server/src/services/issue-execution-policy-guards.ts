import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { approvals, issueExecutionDecisions } from "@paperclipai/db";
import type {
  IssueExecutionDecision,
  IssueExecutionPolicy,
  IssueExecutionStage,
  IssueExecutionState,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import {
  evaluateExecutionPolicyStageSatisfaction,
  getRequiredExecutionStages,
  hasRemovedRequiredExecutionStages,
  hydrateLegacyCycleDecisionIds,
  isBoardApprovalStage,
  stagePreserved,
  type ExecutionPolicyDecisionLike,
} from "./issue-execution-policy.js";
import {
  evaluateExecutionPolicyStageWaiver,
  type ExecutionPolicyStageWaiverRequest,
} from "./execution-policy-stage-waiver.js";
import {
  assertReviewedShaRelaxAllowed,
  reviewedShaRelaxedStageIds,
  type ReviewedShaRelaxRequest,
} from "./reviewed-sha-relax.js";

const UNSATISFIED_EXECUTION_POLICY_STAGES_MESSAGE =
  "Cannot transition this issue to done or complete its execution policy while required review or approval stages " +
  "lack a recorded approved decision for the current review cycle. Submit a structured review decision " +
  '(decision: "approve" or "request_changes" with a comment including Reviewed-SHA) instead of patching status: "done" directly.';

const PROTECTED_EXECUTION_POLICY_STAGES_MESSAGE =
  "Agents cannot remove or replace unsatisfied review or approval stages in executionPolicy. " +
  'Submit a structured review decision (decision: "approve" or "request_changes" with a comment including Reviewed-SHA) instead. ' +
  "The one exception: an agent above the assignee in the chain of command (not the assignee, an implementer or a stage " +
  "participant) may turn requireReviewedSha off, changing nothing else, on an issue that owns no pull request, with " +
  "the reason as the comment in the same request.";

const BOARD_APPROVAL_STAGE_NOT_ALLOWED_MESSAGE =
  "Agents cannot add a Board approval stage (user participants) directly to executionPolicy. " +
  "Let paperclip-plugin-github add it automatically for sensitive paths, or set boardDecisionRef " +
  "on the stage to the id of an approved approval in this company.";

const INVALID_BOARD_DECISION_REF_MESSAGE =
  "boardDecisionRef must reference an approved approval in this company.";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type WaivedExecutionPolicyStage = {
  id: string;
  type: IssueExecutionStage["type"];
  addedBy: IssueExecutionStage["addedBy"] | null;
};

async function loadRecordedStageDecisions(
  db: Db,
  input: { companyId: string; issueId: string },
): Promise<ExecutionPolicyDecisionLike[]> {
  const rows = await db
    .select({
      id: issueExecutionDecisions.id,
      stageId: issueExecutionDecisions.stageId,
      outcome: issueExecutionDecisions.outcome,
      createdAt: issueExecutionDecisions.createdAt,
    })
    .from(issueExecutionDecisions)
    .where(
      and(
        eq(issueExecutionDecisions.companyId, input.companyId),
        eq(issueExecutionDecisions.issueId, input.issueId),
      ),
    );
  if (!Array.isArray(rows)) return [];
  const decisions: ExecutionPolicyDecisionLike[] = [];
  for (const row of rows) {
    if (
      row &&
      typeof row.stageId === "string" &&
      (row.outcome === "approved" || row.outcome === "changes_requested")
    ) {
      decisions.push({
        id: row.id ?? null,
        stageId: row.stageId,
        outcome: row.outcome,
        createdAt: row.createdAt ?? null,
      });
    }
  }
  return decisions;
}

/**
 * Hydrate current-cycle decision IDs from `issue_execution_decisions` when
 * upgrading a pre-deploy `executionState` that has `completedStageIds` but no
 * `cycleDecisionIds` yet. Returns `undefined` when no hydration is needed.
 */
export async function loadHydratedLegacyCycleDecisionIds(
  db: Db,
  input: {
    companyId: string;
    issueId: string;
    executionState: IssueExecutionState | null;
    policy: IssueExecutionPolicy | null;
  },
): Promise<string[] | undefined> {
  if (
    !input.executionState ||
    input.executionState.status === "idle" ||
    input.executionState.cycleDecisionIds !== undefined ||
    input.executionState.completedStageIds.length === 0
  ) {
    return undefined;
  }

  const recorded = await loadRecordedStageDecisions(db, {
    companyId: input.companyId,
    issueId: input.issueId,
  });

  return hydrateLegacyCycleDecisionIds({
    executionState: input.executionState,
    decisions: recorded,
    policy: input.policy,
  });
}

/**
 * Enforce that a non-board actor (agent) cannot move a stage-gated issue to `done`
 * or `executionState.status = "completed"` unless every required review/approval
 * stage has its required count of recorded `approved` rows in
 * `issue_execution_decisions` for the current review cycle.
 */
export async function assertAgentExecutionPolicyStagesSatisfied(
  db: Db,
  input: {
    companyId: string;
    issueId: string;
    policy: IssueExecutionPolicy | null;
    executionState: IssueExecutionState | null;
    pendingDecision?: Pick<IssueExecutionDecision, "stageId" | "stageType" | "outcome"> | null;
  },
): Promise<void> {
  if (getRequiredExecutionStages(input.policy).length === 0) return;

  const recorded = await loadRecordedStageDecisions(db, {
    companyId: input.companyId,
    issueId: input.issueId,
  });

  const evaluation = evaluateExecutionPolicyStageSatisfaction({
    policy: input.policy,
    decisions: recorded,
    executionState: input.executionState,
    pendingDecision: input.pendingDecision ?? null,
  });

  if (!evaluation.satisfied) {
    throw unprocessable(UNSATISFIED_EXECUTION_POLICY_STAGES_MESSAGE, {
      code: "unsatisfied_execution_policy_stages",
      unsatisfiedStages: evaluation.unsatisfiedStages,
    });
  }
}

/**
 * Enforce that an agent cannot add a new Board `approval` stage (with any
 * `user` participant) unless that stage carries `boardDecisionRef` pointing to
 * an approved approval in the same company. Also validates any newly set or
 * changed `boardDecisionRef` on agent-written stages.
 */
export async function assertAgentBoardApprovalStagesAllowed(
  db: Pick<Db, "select">,
  input: {
    companyId: string;
    previousPolicy: IssueExecutionPolicy | null | undefined;
    nextPolicy: IssueExecutionPolicy | null | undefined;
  },
): Promise<void> {
  if (!input.nextPolicy || input.nextPolicy.stages.length === 0) return;
  const previousById = new Map(
    (input.previousPolicy?.stages ?? []).map((stage) => [stage.id, stage]),
  );
  const refsToValidate: Array<{ stageId: string; boardDecisionRef: string }> = [];

  for (const stage of input.nextPolicy.stages) {
    const previousStage = previousById.get(stage.id);
    const isExistingBoardApprovalStage =
      Boolean(previousStage) &&
      isBoardApprovalStage(previousStage!) &&
      stagePreserved(previousStage!, stage);

    if (isBoardApprovalStage(stage) && !isExistingBoardApprovalStage) {
      const ref = stage.boardDecisionRef?.trim();
      if (!ref) {
        throw unprocessable(BOARD_APPROVAL_STAGE_NOT_ALLOWED_MESSAGE, {
          code: "board_approval_stage_not_allowed",
          stageId: stage.id,
        });
      }
      refsToValidate.push({ stageId: stage.id, boardDecisionRef: ref });
      continue;
    }

    const ref = stage.boardDecisionRef?.trim();
    if (ref && ref !== previousStage?.boardDecisionRef) {
      refsToValidate.push({ stageId: stage.id, boardDecisionRef: ref });
    }
  }

  if (refsToValidate.length === 0) return;

  for (const entry of refsToValidate) {
    if (!UUID_RE.test(entry.boardDecisionRef)) {
      throw unprocessable(INVALID_BOARD_DECISION_REF_MESSAGE, {
        code: "invalid_board_decision_ref",
        stageId: entry.stageId,
        boardDecisionRef: entry.boardDecisionRef,
      });
    }
  }

  const uniqueIds = [...new Set(refsToValidate.map((entry) => entry.boardDecisionRef))];
  const approvedRows = await db
    .select({ id: approvals.id })
    .from(approvals)
    .where(
      and(
        eq(approvals.companyId, input.companyId),
        inArray(approvals.id, uniqueIds),
        eq(approvals.status, "approved"),
      ),
    );
  const approvedIds = new Set(approvedRows.map((row) => row.id));
  for (const entry of refsToValidate) {
    if (!approvedIds.has(entry.boardDecisionRef)) {
      throw unprocessable(INVALID_BOARD_DECISION_REF_MESSAGE, {
        code: "invalid_board_decision_ref",
        stageId: entry.stageId,
        boardDecisionRef: entry.boardDecisionRef,
      });
    }
  }
}

/**
 * Enforce that an agent cannot bypass required review/approval stages by stripping
 * or replacing unsatisfied stages from `executionPolicy`.
 *
 * With `stageWaiver`, the company's CTO may drop unsatisfied SHA-flagged review
 * stages on an issue with no pull request (APP-3779), or misrouted agent-added
 * Board approval stages without `boardDecisionRef` even on issues with a pull
 * request (APP-4682), with a recorded reason (`execution-policy-stage-waiver.ts`).
 *
 * With `reviewedShaRelax` (APP-3751), when the only change is turning
 * `requireReviewedSha` off, the relax rules in `reviewed-sha-relax.ts` decide,
 * and the relaxed stage ids are returned for the caller's activity entry.
 */
export async function assertAgentExecutionPolicyStagesNotRemoved(
  db: Db,
  input: {
    companyId: string;
    issueId: string;
    previousPolicy: IssueExecutionPolicy | null;
    nextPolicy: IssueExecutionPolicy | null;
    executionState: IssueExecutionState | null;
    stageWaiver?: ExecutionPolicyStageWaiverRequest;
    reviewedShaRelax?: ReviewedShaRelaxRequest;
  },
): Promise<{ waivedStages: WaivedExecutionPolicyStage[]; relaxedStageIds: string[] | null }> {
  const removedStages = hasRemovedRequiredExecutionStages(
    input.previousPolicy,
    input.nextPolicy,
  );
  if (removedStages.length === 0 || !input.previousPolicy) {
    return { waivedStages: [], relaxedStageIds: null };
  }

  const recorded = await loadRecordedStageDecisions(db, {
    companyId: input.companyId,
    issueId: input.issueId,
  });

  const evaluation = evaluateExecutionPolicyStageSatisfaction({
    policy: { ...input.previousPolicy, stages: removedStages },
    decisions: recorded,
    executionState: input.executionState,
  });

  if (evaluation.satisfied) return { waivedStages: [], relaxedStageIds: null };

  const relaxedStageIds = reviewedShaRelaxedStageIds(input.previousPolicy, input.nextPolicy);
  if (relaxedStageIds && input.reviewedShaRelax) {
    await assertReviewedShaRelaxAllowed(db, {
      companyId: input.companyId,
      issueId: input.issueId,
      stages: input.previousPolicy.stages.filter((stage) => relaxedStageIds.includes(stage.id)),
      request: input.reviewedShaRelax,
    });
    return { waivedStages: [], relaxedStageIds };
  }

  const unsatisfiedIds = new Set(evaluation.unsatisfiedStages.map((stage) => stage.stageId));
  const unsatisfiedStages = removedStages.filter((stage) => unsatisfiedIds.has(stage.id));
  const waiver = input.stageWaiver
    ? await evaluateExecutionPolicyStageWaiver(db, {
        ...input.stageWaiver,
        companyId: input.companyId,
        issueId: input.issueId,
        stages: unsatisfiedStages,
      })
    : null;
  if (waiver?.allowed) {
    return {
      waivedStages: unsatisfiedStages.map((stage) => ({
        id: stage.id,
        type: stage.type,
        addedBy: stage.addedBy ?? null,
      })),
      relaxedStageIds: null,
    };
  }

  throw unprocessable(PROTECTED_EXECUTION_POLICY_STAGES_MESSAGE, {
    code: "execution_policy_stages_protected",
    unsatisfiedStages: evaluation.unsatisfiedStages,
    ...(waiver ? { reason: waiver.reason } : {}),
  });
}
