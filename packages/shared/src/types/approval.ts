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
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  lastResolvedAt: string | null;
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
