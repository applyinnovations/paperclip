import {
  ISSUE_EXECUTION_STAGE_APPROVAL_ID_PREFIX,
  type ApprovalStatus,
  type ApprovalType,
  type IssueExecutionDecisionOutcome,
  type IssueExecutionStageType,
  type IssuePriority,
  type IssueStatus,
} from "../constants.js";

export interface IssueExecutionStageApprovalPullRequest {
  title: string;
  url: string;
  repository: string | null;
  number: number | null;
  status: string | null;
  reviewState: string | null;
  /**
   * Live provider state from the cached GitHub snapshot (external_objects),
   * or null/absent when no snapshot exists yet. Readiness treats a missing
   * snapshot as unknown CI/mergeability.
   */
  live?: IssueExecutionStageApprovalPullRequestLive | null;
}

export interface IssueExecutionStageApprovalPullRequestLive {
  /** `open` | `closed` | `merged` | `draft` | provider-specific. */
  state: string | null;
  /** GitHub `mergeable`: false means merge conflicts; null means not computed. */
  mergeable: boolean | null;
  /**
   * GitHub `mergeable_state`: `clean` / `has_hooks` (mergeable, checks green),
   * `unstable` (checks failing or pending), `blocked` (required checks or
   * reviews missing), `dirty` (conflicts), `behind`, `draft`, `unknown`.
   */
  mergeableState: string | null;
  /**
   * Current-head CI results, projected separately from aggregate merge
   * eligibility. The Paperclip approval gate (commit status `approval`) is
   * excluded from the CI verdict and reported on its own in `approvalGate`.
   * Null/absent when the snapshot predates check capture or the check APIs
   * could not be read.
   */
  checks?: IssueExecutionStageApprovalPullRequestChecks | null;
  /** Current PR head commit per the cached snapshot. */
  headSha?: string | null;
  /**
   * True when the cached CI / mergeability was captured for an older head than
   * `headSha` (e.g. a push webhook advanced the head before checks refreshed).
   * `checks`, `mergeable` and `mergeableState` are nulled in that case; the PR
   * must not be treated as Ready until the current head's checks are captured.
   */
  headChecksStale?: boolean;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  lastResolvedAt: string | null;
}

export type IssueExecutionStageApprovalCiVerdict = "passing" | "failing" | "pending" | "none";
export type IssueExecutionStageApprovalGateState = "success" | "failure" | "pending" | "missing";

export interface IssueExecutionStageApprovalPullRequestChecks {
  /** Head commit the checks were read for. */
  headSha: string | null;
  /**
   * CI verdict over non-gate check runs and commit statuses: `failing` if any
   * failed, `pending` if any are running or a required check has not reported,
   * `none` if no CI reported at all, otherwise `passing`.
   */
  state: IssueExecutionStageApprovalCiVerdict;
  passed: number;
  failed: number;
  pending: number;
  /** Names of failing / pending (incl. required-but-missing) non-gate checks. */
  failedNames: string[];
  pendingNames: string[];
  /**
   * Required status-check contexts for the base branch (gate excluded), or
   * null when the branch rules could not be read.
   */
  requiredContexts: string[] | null;
  /** Approving reviews required by the base branch rules, or null if unknown. */
  requiredApprovingReviewCount: number | null;
  /** State of the Paperclip approval gate, or null when the repo has no gate. */
  approvalGate: IssueExecutionStageApprovalGateState | null;
  /** True when the base branch rules require the approval gate to merge. */
  approvalGateRequired: boolean;
}

export interface IssueExecutionStageApprovalReviewSummary {
  decisionId: string;
  stageType: IssueExecutionStageType;
  outcome: IssueExecutionDecisionOutcome;
  actorAgentId: string | null;
  actorAgentName: string | null;
  actorUserId: string | null;
  body: string;
  reviewedSha: string | null;
  createdAt: string;
}

export interface IssueExecutionStageApprovalActor {
  type: "agent" | "user";
  id: string;
  name: string | null;
}

export interface IssueExecutionStageApprovalPayload {
  issueId: string;
  identifier: string | null;
  title: string;
  description: string | null;
  priority: IssuePriority;
  issueStatus: IssueStatus;
  projectId: string | null;
  projectName: string | null;
  stageId: string;
  /** Rotates whenever a pending stage enters pending, resubmits, or changes active participant. */
  stageAttemptId?: string | null;
  stageType: IssueExecutionStageType;
  stageIndex: number | null;
  totalStages: number;
  participantUserId: string;
  canRequestChanges: boolean;
  returnAssignee: IssueExecutionStageApprovalActor | null;
  requestedBy: IssueExecutionStageApprovalActor | null;
  latestReview: IssueExecutionStageApprovalReviewSummary | null;
  pullRequests: IssueExecutionStageApprovalPullRequest[];
  nextStepSummary: string;
}

export function formatIssueExecutionStageApprovalId(issueId: string, stageId: string): string {
  return `${ISSUE_EXECUTION_STAGE_APPROVAL_ID_PREFIX}${issueId}:${stageId}`;
}

export function parseIssueExecutionStageApprovalId(
  id: string,
): { issueId: string; stageId: string } | null {
  if (!id.startsWith(ISSUE_EXECUTION_STAGE_APPROVAL_ID_PREFIX)) return null;
  const rest = id.slice(ISSUE_EXECUTION_STAGE_APPROVAL_ID_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep === rest.length - 1) return null;
  const issueId = rest.slice(0, sep);
  const stageId = rest.slice(sep + 1);
  if (!issueId || !stageId) return null;
  return { issueId, stageId };
}

export function isIssueExecutionStageApprovalPayload(
  payload: Record<string, unknown> | null | undefined,
): payload is IssueExecutionStageApprovalPayload & Record<string, unknown> {
  return Boolean(
    payload &&
      typeof payload.issueId === "string" &&
      typeof payload.stageId === "string" &&
      typeof payload.title === "string" &&
      typeof payload.participantUserId === "string",
  );
}

export interface Approval {
  id: string;
  companyId: string;
  type: ApprovalType;
  requestedByAgentId: string | null;
  requestedByUserId: string | null;
  status: ApprovalStatus;
  payload: Record<string, unknown>;
  decisionNote: string | null;
  decidedByUserId: string | null;
  decidedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /**
   * Highest priority among issues linked to this approval (`critical` > `high` >
   * `medium` > `low`), or `null` when unlinked.
   */
  linkedIssuePriority?: IssuePriority | null;
}

export interface ApprovalComment {
  id: string;
  companyId: string;
  approvalId: string;
  authorAgentId: string | null;
  authorUserId: string | null;
  body: string;
  createdAt: Date;
  updatedAt: Date;
}
