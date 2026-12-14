import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, ilike, inArray, isNull, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  externalObjects,
  issueComments,
  issueExecutionDecisions,
  issueWorkProducts,
  issues,
  projectWorkspaces,
  projects,
} from "@paperclipai/db";
import {
  formatIssueExecutionStageApprovalId,
  parseReviewedSha,
  type Approval,
  type IssueExecutionDecisionOutcome,
  type IssueExecutionStageApprovalActor,
  type IssueExecutionStageApprovalPayload,
  type IssueExecutionStageApprovalPullRequest,
  type IssueExecutionStageApprovalPullRequestLive,
  type IssueExecutionStageApprovalPullRequestChecks,
  type IssueExecutionStageApprovalCiVerdict,
  type IssueExecutionStageApprovalGateState,
  type IssueExecutionStageApprovalReviewSummary,
  type IssueExecutionStageType,
  type IssueExecutionState,
  type IssuePriority,
  type IssueStatus,
} from "@paperclipai/shared";
import { conflict, notFound, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { runAfterResponse } from "./run-after-response.js";
import {
  persistActivity,
  publishActivity,
  type ActivityPublication,
} from "./activity-log.js";
import {
  ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
  buildIssueBlockersResolvedWakeStateKey,
  findExistingIssueBlockersResolvedWakeForReadyState,
} from "./issue-dependency-wakeups.js";
import {
  listIssueExecutionDecisions,
  recordIssueExecutionDecision,
} from "./issue-execution-decisions.js";
import {
  applyIssueExecutionPolicyTransition,
  assertExpectedExecutionStageMatch,
  hydrateLegacyCycleDecisionIds,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
  withRecordedExecutionDecision,
} from "./issue-execution-policy.js";
import { executionIssueCondition } from "./issue-visibility.js";
import { linkedPullRequestsForReviewedShaWaiver } from "./issue-linked-pull-requests.js";
import {
  executeIssuePostCommitActions,
  issueService,
  type IssuePostCommitAction,
} from "./issues.js";
import { loadStageParticipantLoads } from "./stage-participant-loads.js";
import { sortApprovalsForList } from "./approvals.js";
import type { heartbeatService } from "./heartbeat.js";

const GITHUB_PR_URL_RE =
  /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)\b/g;

/**
 * Shorthand PR refs: `owner/repo#123` or `repo#123`. The lookbehind keeps it
 * from matching inside URLs and paths (`.../pull/42#issuecomment`).
 */
const GITHUB_PR_SHORTHAND_RE =
  /(?<![A-Za-z0-9_.\-/#:])(?:([A-Za-z0-9_.-]+)\/)?([A-Za-z0-9_.-]+)#(\d+)\b/g;

/** Newest PR-bearing comments considered per issue. */
const MAX_PR_COMMENTS_PER_ISSUE = 50;

function normalizePrUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

function parseGitHubPrRef(url: string): { repository: string; number: number } | null {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/i.exec(
    url.trim(),
  );
  if (!match) return null;
  const num = Number(match[2]);
  if (!Number.isInteger(num) || num <= 0) return null;
  return { repository: match[1]!.toLowerCase(), number: num };
}

function githubPullExternalId(pr: Pick<IssueExecutionStageApprovalPullRequest, "repository" | "number">) {
  return pr.repository && pr.number ? `${pr.repository.toLowerCase()}#pull/${pr.number}` : null;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

const CI_VERDICTS = new Set<IssueExecutionStageApprovalCiVerdict>(["passing", "failing", "pending", "none"]);
const GATE_STATES = new Set<IssueExecutionStageApprovalGateState>(["success", "failure", "pending", "missing"]);

/** Validate the cached current-head CI summary; anything malformed reads as unknown. */
export function toPullRequestChecks(value: unknown): IssueExecutionStageApprovalPullRequestChecks | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!CI_VERDICTS.has(raw.state as IssueExecutionStageApprovalCiVerdict)) return null;
  return {
    headSha: typeof raw.headSha === "string" ? raw.headSha : null,
    state: raw.state as IssueExecutionStageApprovalCiVerdict,
    passed: nullableNumber(raw.passed) ?? 0,
    failed: nullableNumber(raw.failed) ?? 0,
    pending: nullableNumber(raw.pending) ?? 0,
    failedNames: stringList(raw.failedNames),
    pendingNames: stringList(raw.pendingNames),
    requiredContexts: Array.isArray(raw.requiredContexts) ? stringList(raw.requiredContexts) : null,
    requiredApprovingReviewCount: nullableNumber(raw.requiredApprovingReviewCount),
    approvalGate: GATE_STATES.has(raw.approvalGate as IssueExecutionStageApprovalGateState)
      ? (raw.approvalGate as IssueExecutionStageApprovalGateState)
      : null,
    approvalGateRequired: raw.approvalGateRequired === true,
  };
}

/**
 * Project the cached GitHub snapshot (external_objects.data) into the approval
 * payload. Mergeability comes from GitHub's `mergeable` / `mergeable_state`;
 * CI comes from the separately captured current-head `checks` summary.
 */
export function toPullRequestLiveState(row: {
  statusKey: string | null;
  data: Record<string, unknown> | null;
  lastResolvedAt: Date | null;
}): IssueExecutionStageApprovalPullRequestLive {
  const data = row.data ?? {};
  const headSha = typeof data.headSha === "string" && data.headSha ? data.headSha : null;
  const checks = toPullRequestChecks(data.checks);
  // Checks, `mergeable` and `mergeable_state` are captured together for one
  // head. If that head is not provably the current one (a push webhook can
  // advance `headSha` before checks refresh), none of them may vouch for it.
  const headChecksStale =
    checks !== null &&
    (!headSha || !checks.headSha || checks.headSha.toLowerCase() !== headSha.toLowerCase());
  return {
    state: row.statusKey ?? (typeof data.state === "string" ? data.state : null),
    mergeable: !headChecksStale && typeof data.mergeable === "boolean" ? data.mergeable : null,
    mergeableState: !headChecksStale && typeof data.mergeableState === "string" ? data.mergeableState : null,
    checks: headChecksStale ? null : checks,
    headSha,
    headChecksStale,
    additions: nullableNumber(data.additions),
    deletions: nullableNumber(data.deletions),
    changedFiles: nullableNumber(data.changedFiles),
    lastResolvedAt: row.lastResolvedAt ? row.lastResolvedAt.toISOString() : null,
  };
}

export function extractPullRequestsFromText(
  texts: ReadonlyArray<string | null | undefined>,
): IssueExecutionStageApprovalPullRequest[] {
  const seen = new Set<string>();
  const results: IssueExecutionStageApprovalPullRequest[] = [];
  for (const text of texts) {
    if (!text) continue;
    for (const match of text.matchAll(GITHUB_PR_URL_RE)) {
      const repo = match[1]!;
      const num = Number(match[2]);
      if (!Number.isInteger(num) || num <= 0) continue;
      const url = `https://github.com/${repo}/pull/${num}`;
      const key = normalizePrUrl(url);
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        title: `${repo}#${num}`,
        url,
        repository: repo.toLowerCase(),
        number: num,
        status: null,
        reviewState: null,
      });
    }
  }
  return results;
}

function pullRequestFromRef(repository: string, num: number): IssueExecutionStageApprovalPullRequest {
  return {
    title: `${repository}#${num}`,
    url: `https://github.com/${repository}/pull/${num}`,
    repository: repository.toLowerCase(),
    number: num,
    status: null,
    reviewState: null,
  };
}

/** `owner/repo` from a GitHub remote (`https://github.com/o/r(.git)`, `git@github.com:o/r.git`). */
export function parseGitHubRepository(repoUrl: string | null | undefined): string | null {
  if (!repoUrl) return null;
  const match = /github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(repoUrl.trim());
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

export interface PullRequestRefContext {
  /** Fully qualified `owner/repo` names known for this issue (project repos, PR URLs). */
  knownRepositories: ReadonlyArray<string>;
  /** Owners that a bare `repo#123` may resolve against (the project's GitHub org). */
  defaultOwners: ReadonlyArray<string>;
}

/**
 * Full PR URLs plus shorthand `owner/repo#123` / `repo#123` refs, in the order
 * they appear in the text. A bare `repo#123` resolves only against a known
 * repository of that name or a single unambiguous default owner.
 */
export function extractPullRequestRefsFromText(
  text: string | null | undefined,
  context: PullRequestRefContext,
): IssueExecutionStageApprovalPullRequest[] {
  if (!text) return [];
  const known = new Map<string, string>();
  for (const repository of context.knownRepositories) {
    const lower = repository.toLowerCase();
    const name = lower.split("/")[1];
    if (!name) continue;
    // A repo name shared by two owners is ambiguous: do not guess.
    known.set(name, known.has(name) && known.get(name) !== lower ? "" : lower);
  }
  const owners = [...new Set(context.defaultOwners.map((owner) => owner.toLowerCase()))];

  const found: Array<{ index: number; pr: IssueExecutionStageApprovalPullRequest }> = [];
  for (const match of text.matchAll(GITHUB_PR_URL_RE)) {
    const num = Number(match[2]);
    if (!Number.isInteger(num) || num <= 0) continue;
    found.push({ index: match.index ?? 0, pr: pullRequestFromRef(match[1]!, num) });
  }
  for (const match of text.matchAll(GITHUB_PR_SHORTHAND_RE)) {
    const num = Number(match[3]);
    if (!Number.isInteger(num) || num <= 0) continue;
    const owner = match[1]?.toLowerCase();
    const name = match[2]!.toLowerCase();
    let repository: string | null = null;
    if (owner) {
      repository = `${owner}/${name}`;
    } else if (known.has(name)) {
      // Known name: use it, or skip if it is ambiguous (""). Never fall back
      // to the default owner for a name we know belongs to several owners.
      repository = known.get(name) || null;
    } else if (owners.length === 1) {
      repository = `${owners[0]}/${name}`;
    }
    if (!repository) continue;
    found.push({ index: match.index ?? 0, pr: pullRequestFromRef(repository, num) });
  }
  found.sort((a, b) => a.index - b.index);

  const seen = new Set<string>();
  const results: IssueExecutionStageApprovalPullRequest[] = [];
  for (const { pr } of found) {
    const key = normalizePrUrl(pr.url);
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(pr);
  }
  return results;
}

function shaMatches(headSha: string | null | undefined, reviewedSha: string | null | undefined): boolean {
  if (!headSha || !reviewedSha) return false;
  const a = headSha.trim().toLowerCase();
  const b = reviewedSha.trim().toLowerCase();
  if (a.length < 7 || b.length < 7) return false;
  return a.startsWith(b) || b.startsWith(a);
}

export interface ApprovalPullRequestSources {
  /** Latest review / approval brief: names the PR actually being approved. */
  reviewBody: string | null | undefined;
  workProducts: ReadonlyArray<{
    title: string | null;
    url: string | null;
    status: string | null;
    reviewState: string | null;
    metadata?: Record<string, unknown> | null;
  }>;
  /** Issue comment bodies, newest first. */
  commentBodies: ReadonlyArray<string>;
  /** Issue description: background / related PRs only. */
  description: string | null | undefined;
  reviewedSha: string | null | undefined;
  refContext: PullRequestRefContext;
  liveByExternalId?: ReadonlyMap<string, IssueExecutionStageApprovalPullRequestLive>;
}

/** Repositories named by full PR URLs in any source, for resolving `repo#123`. */
export function collectKnownPullRequestRepositories(sources: {
  texts: ReadonlyArray<string | null | undefined>;
  workProductUrls: ReadonlyArray<string | null | undefined>;
}): string[] {
  const repos = new Set<string>();
  for (const url of sources.workProductUrls) {
    const parsed = url ? parseGitHubPrRef(url) : null;
    if (parsed) repos.add(parsed.repository);
  }
  for (const pr of extractPullRequestsFromText(sources.texts)) {
    if (pr.repository) repos.add(pr.repository);
  }
  return [...repos];
}

/**
 * The approval's PR list, target first. Priority: the PR whose live head SHA
 * equals the Reviewed-SHA, then PRs cited in the latest review, then work
 * products, then PRs posted in comments (newest first), and last the PRs the
 * description mentions as background. No source can drop another's PR.
 */
export function buildApprovalPullRequests(
  sources: ApprovalPullRequestSources,
): IssueExecutionStageApprovalPullRequest[] {
  const prMap = new Map<string, IssueExecutionStageApprovalPullRequest>();
  const add = (pr: IssueExecutionStageApprovalPullRequest) => {
    const key = normalizePrUrl(pr.url);
    const existing = prMap.get(key);
    if (!existing) {
      prMap.set(key, pr);
      return;
    }
    // Keep the earlier (higher-priority) position but prefer tracked work-product data.
    if (existing.status === null && pr.status !== null) prMap.set(key, { ...pr });
  };

  for (const pr of extractPullRequestRefsFromText(sources.reviewBody, sources.refContext)) add(pr);
  const workProductHeadShas = new Map<string, string>();
  for (const wp of sources.workProducts) {
    if (!wp.url) continue;
    const parsed = parseGitHubPrRef(wp.url);
    const pr: IssueExecutionStageApprovalPullRequest = {
      title: wp.title || (parsed ? `${parsed.repository}#${parsed.number}` : wp.url),
      url: parsed ? `https://github.com/${parsed.repository}/pull/${parsed.number}` : wp.url,
      repository: parsed?.repository ?? null,
      number: parsed?.number ?? null,
      status: wp.status ?? null,
      reviewState: wp.reviewState ?? null,
    };
    const headSha = wp.metadata?.headSha;
    if (typeof headSha === "string" && headSha) workProductHeadShas.set(normalizePrUrl(pr.url), headSha);
    add(pr);
  }
  for (const body of sources.commentBodies) {
    for (const pr of extractPullRequestsFromText([body])) add(pr);
  }
  for (const pr of extractPullRequestsFromText([sources.description])) add(pr);

  const withLive = [...prMap.values()].map((pr) => {
    const externalId = githubPullExternalId(pr);
    const live = externalId ? sources.liveByExternalId?.get(externalId) : undefined;
    return { ...pr, live: live ?? null };
  });

  if (sources.reviewedSha) {
    const targetIndex = withLive.findIndex(
      (pr) =>
        shaMatches(pr.live?.headSha, sources.reviewedSha) ||
        shaMatches(workProductHeadShas.get(normalizePrUrl(pr.url)), sources.reviewedSha),
    );
    if (targetIndex > 0) {
      const [target] = withLive.splice(targetIndex, 1);
      withLive.unshift(target!);
    }
  }
  return withLive;
}

/**
 * A review stage handed to a human after an agent requested changes. New
 * exhausted loops with no agent manager now block the issue instead (no
 * pending stage), so this matches holds escalated before that change, which
 * stay pending until their human decides. The reviewer did not approve, so
 * this is never a Board approval card; the human still sees it as an issue
 * assigned to them. A human's own changes request resets
 * `changesRequestedCount`, so a resubmission they asked for still shows.
 */
export function isChangesRequestedReviewHandoff(state: IssueExecutionState | null | undefined): boolean {
  return (
    state?.status === "pending" &&
    state.currentStageType === "review" &&
    state.lastDecisionOutcome === "changes_requested" &&
    (state.changesRequestedCount ?? 0) > 0
  );
}

export function isPendingHumanExecutionStage(
  issue: { status: string; executionState: unknown },
): {
  state: IssueExecutionState;
  stageId: string;
  stageType: IssueExecutionStageType;
  participantUserId: string;
} | null {
  if (issue.status !== "in_review") return null;
  const state = parseIssueExecutionState(issue.executionState);
  if (!state || state.status !== "pending") return null;
  if (!state.currentStageId) return null;
  if (state.currentStageType !== "approval" && state.currentStageType !== "review") {
    return null;
  }
  if (state.currentParticipant?.type !== "user" || !state.currentParticipant.userId) {
    return null;
  }
  if (isChangesRequestedReviewHandoff(state)) return null;
  return {
    state,
    stageId: state.currentStageId,
    stageType: state.currentStageType,
    participantUserId: state.currentParticipant.userId,
  };
}

function buildNextStepSummary(input: {
  policy: ReturnType<typeof normalizeIssueExecutionPolicy>;
  state: IssueExecutionState;
  pullRequests: IssueExecutionStageApprovalPullRequest[];
  latestReview: IssueExecutionStageApprovalReviewSummary | null;
  returnAssignee: IssueExecutionStageApprovalActor | null;
}): string {
  const stages = input.policy?.stages ?? [];
  const currentIndex = input.state.currentStageIndex ?? -1;
  if (currentIndex >= 0 && currentIndex + 1 < stages.length) {
    const nextStage = stages[currentIndex + 1]!;
    return nextStage.type === "approval"
      ? "Advances to the next approval stage."
      : "Advances to the next review stage.";
  }
  const trackedPullRequests = input.pullRequests.filter((pr) => pr.status !== null);
  if (
    trackedPullRequests.length > 0 &&
    trackedPullRequests.every((pr) => pr.status === "merged" || pr.status === "closed")
  ) {
    return "Closes leftover approval stage (PR already merged/closed).";
  }
  if (input.pullRequests.length > 0 || input.latestReview?.reviewedSha) {
    return "Completes Board approval and hands off to Release Manager to merge & roll out.";
  }
  if (input.state.completionRequested === false && input.returnAssignee) {
    return input.returnAssignee.name
      ? `Records approval and returns the task to ${input.returnAssignee.name} to finish.`
      : "Records approval and returns the task to the assignee to finish.";
  }
  return "Records approval and completes this issue.";
}

function toProjectedApproval(input: {
  companyId: string;
  issueId: string;
  stageId: string;
  payload: IssueExecutionStageApprovalPayload;
  createdAt: Date;
  updatedAt: Date;
  status?: Approval["status"];
  decisionNote?: string | null;
  decidedByUserId?: string | null;
  decidedAt?: Date | null;
}): Approval {
  return {
    id: formatIssueExecutionStageApprovalId(input.issueId, input.stageId),
    companyId: input.companyId,
    type: "issue_execution_stage",
    requestedByAgentId:
      input.payload.requestedBy?.type === "agent" ? input.payload.requestedBy.id : null,
    requestedByUserId:
      input.payload.requestedBy?.type === "user" ? input.payload.requestedBy.id : null,
    status: input.status ?? "pending",
    payload: input.payload as unknown as Record<string, unknown>,
    decisionNote: input.decisionNote ?? null,
    decidedByUserId: input.decidedByUserId ?? null,
    decidedAt: input.decidedAt ?? null,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
    linkedIssuePriority: input.payload.priority ?? null,
  };
}

export async function listPendingExecutionStageApprovals(
  db: Db,
  companyId: string,
  options: {
    readCondition?: SQL<boolean>;
    issueIds?: string[];
  } = {},
): Promise<Approval[]> {
  if (options.issueIds && options.issueIds.length === 0) return [];

  const rows = await db
    .select({
      id: issues.id,
      companyId: issues.companyId,
      identifier: issues.identifier,
      title: issues.title,
      description: issues.description,
      priority: issues.priority,
      status: issues.status,
      projectId: issues.projectId,
      createdByAgentId: issues.createdByAgentId,
      createdByUserId: issues.createdByUserId,
      executionPolicy: issues.executionPolicy,
      executionState: issues.executionState,
      createdAt: issues.createdAt,
      updatedAt: issues.updatedAt,
    })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        eq(issues.status, "in_review"),
        executionIssueCondition(),
        options.readCondition,
        options.issueIds ? inArray(issues.id, options.issueIds) : undefined,
      ),
    )
    .orderBy(desc(issues.updatedAt), desc(issues.id));

  const pending = rows
    .map((row) => {
      const stage = isPendingHumanExecutionStage(row);
      return stage ? { row, ...stage } : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  if (pending.length === 0) return [];

  const issueIds = pending.map((entry) => entry.row.id);
  const projectIds = [
    ...new Set(
      pending
        .map((entry) => entry.row.projectId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const [decisionRows, workProductRows, projectRows] = await Promise.all([
    db
      .select()
      .from(issueExecutionDecisions)
      .where(
        and(
          eq(issueExecutionDecisions.companyId, companyId),
          inArray(issueExecutionDecisions.issueId, issueIds),
        ),
      )
      .orderBy(asc(issueExecutionDecisions.createdAt), asc(issueExecutionDecisions.id)),
    db
      .select({
        issueId: issueWorkProducts.issueId,
        title: issueWorkProducts.title,
        url: issueWorkProducts.url,
        status: issueWorkProducts.status,
        reviewState: issueWorkProducts.reviewState,
        externalId: issueWorkProducts.externalId,
        metadata: issueWorkProducts.metadata,
      })
      .from(issueWorkProducts)
      .where(
        and(
          eq(issueWorkProducts.companyId, companyId),
          inArray(issueWorkProducts.issueId, issueIds),
          eq(issueWorkProducts.type, "pull_request"),
        ),
      )
      .orderBy(desc(issueWorkProducts.isPrimary), desc(issueWorkProducts.updatedAt)),
    projectIds.length > 0
      ? db
          .select({ id: projects.id, name: projects.name })
          .from(projects)
          .where(and(eq(projects.companyId, companyId), inArray(projects.id, projectIds)))
      : Promise.resolve([]),
  ]);

  const decisionsByIssueId = new Map<string, (typeof decisionRows)[number][]>();
  for (const row of decisionRows) {
    const existing = decisionsByIssueId.get(row.issueId);
    if (existing) existing.push(row);
    else decisionsByIssueId.set(row.issueId, [row]);
  }

  const workProductsByIssueId = new Map<string, (typeof workProductRows)[number][]>();
  for (const row of workProductRows) {
    const existing = workProductsByIssueId.get(row.issueId);
    if (existing) existing.push(row);
    else workProductsByIssueId.set(row.issueId, [row]);
  }

  const projectNameById = new Map(projectRows.map((row) => [row.id, row.name]));

  const agentIds = new Set<string>();
  for (const entry of pending) {
    if (entry.state.returnAssignee?.type === "agent" && entry.state.returnAssignee.agentId) {
      agentIds.add(entry.state.returnAssignee.agentId);
    }
    if (entry.row.createdByAgentId) agentIds.add(entry.row.createdByAgentId);
  }
  for (const row of decisionRows) {
    if (row.actorAgentId) agentIds.add(row.actorAgentId);
  }

  const agentRows =
    agentIds.size > 0
      ? await db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(and(eq(agents.companyId, companyId), inArray(agents.id, [...agentIds])))
      : [];
  const agentNameById = new Map(agentRows.map((row) => [row.id, row.name]));

  const policyByIssueId = new Map<
    string,
    ReturnType<typeof normalizeIssueExecutionPolicy>
  >();
  const selectedDecisionByIssueId = new Map<
    string,
    (typeof decisionRows)[number] | null
  >();
  for (const entry of pending) {
    const policy = normalizeIssueExecutionPolicy(entry.row.executionPolicy ?? null);
    policyByIssueId.set(entry.row.id, policy);
    const issueDecisions = decisionsByIssueId.get(entry.row.id) ?? [];
    const activeCycleIds = new Set(
      hydrateLegacyCycleDecisionIds({
        executionState: entry.state,
        decisions: issueDecisions,
        policy,
      }),
    );
    const activeCycleDecisions = issueDecisions.filter((d) =>
      activeCycleIds.has(d.id),
    );
    // Present the latest decision recorded in the active review cycle (including
    // escalated changes_requested rationale) instead of preferring older approvals.
    selectedDecisionByIssueId.set(
      entry.row.id,
      activeCycleDecisions.at(-1) ?? null,
    );
  }

  // Hydrate reviewedSha attestations only for issues whose selected active-cycle
  // approved decision has no Reviewed-SHA in its body.
  const attestedShaByDecisionId = new Map<string, string>();
  for (const entry of pending) {
    const selectedDecision = selectedDecisionByIssueId.get(entry.row.id) ?? null;
    if (
      !selectedDecision ||
      selectedDecision.outcome !== "approved" ||
      parseReviewedSha(selectedDecision.body) !== null
    ) {
      continue;
    }
    const enriched = await listIssueExecutionDecisions(db, {
      companyId,
      issueId: entry.row.id,
      issueIdentifier: entry.row.identifier ?? null,
    });
    for (const d of enriched) {
      if (d.reviewedSha) attestedShaByDecisionId.set(d.decisionId, d.reviewedSha);
    }
  }

  // Comments are where implementers, reviewers and the GitHub plugin post the
  // actual PR URL; only bodies that contain one are loaded.
  const commentRows = await db
    .select({ issueId: issueComments.issueId, body: issueComments.body })
    .from(issueComments)
    .where(
      and(
        eq(issueComments.companyId, companyId),
        inArray(issueComments.issueId, issueIds),
        isNull(issueComments.deletedAt),
        ilike(issueComments.body, "%github.com/%/pull/%"),
      ),
    )
    .orderBy(desc(issueComments.createdAt), desc(issueComments.id));
  const commentBodiesByIssueId = new Map<string, string[]>();
  for (const row of commentRows) {
    const existing = commentBodiesByIssueId.get(row.issueId);
    if (!existing) commentBodiesByIssueId.set(row.issueId, [row.body]);
    else if (existing.length < MAX_PR_COMMENTS_PER_ISSUE) existing.push(row.body);
  }

  // The project's GitHub repos resolve shorthand `repo#123` refs in a review.
  const projectRepoRows =
    projectIds.length > 0
      ? await db
          .select({ projectId: projectWorkspaces.projectId, repoUrl: projectWorkspaces.repoUrl })
          .from(projectWorkspaces)
          .where(
            and(
              eq(projectWorkspaces.companyId, companyId),
              inArray(projectWorkspaces.projectId, projectIds),
            ),
          )
      : [];
  const projectReposByProjectId = new Map<string, string[]>();
  for (const row of projectRepoRows) {
    const repository = parseGitHubRepository(row.repoUrl);
    if (!repository) continue;
    const existing = projectReposByProjectId.get(row.projectId);
    if (existing) existing.push(repository);
    else projectReposByProjectId.set(row.projectId, [repository]);
  }

  const reviewedShaByIssueId = new Map<string, string | null>();
  const prSourcesByIssueId = new Map<string, Omit<ApprovalPullRequestSources, "liveByExternalId">>();
  const prExternalIds = new Set<string>();
  for (const entry of pending) {
    const selectedDecision = selectedDecisionByIssueId.get(entry.row.id) ?? null;
    const reviewedSha = selectedDecision
      ? (parseReviewedSha(selectedDecision.body) ??
        attestedShaByDecisionId.get(selectedDecision.id) ??
        null)
      : null;
    reviewedShaByIssueId.set(entry.row.id, reviewedSha);
    const workProducts = workProductsByIssueId.get(entry.row.id) ?? [];
    const commentBodies = commentBodiesByIssueId.get(entry.row.id) ?? [];
    const projectRepos = entry.row.projectId
      ? (projectReposByProjectId.get(entry.row.projectId) ?? [])
      : [];
    const knownRepositories = [
      ...new Set([
        ...projectRepos,
        ...collectKnownPullRequestRepositories({
          texts: [selectedDecision?.body, ...commentBodies, entry.row.description],
          workProductUrls: workProducts.map((wp) => wp.url),
        }),
      ]),
    ];
    const sources: Omit<ApprovalPullRequestSources, "liveByExternalId"> = {
      reviewBody: selectedDecision?.body ?? null,
      workProducts,
      commentBodies,
      description: entry.row.description,
      reviewedSha,
      refContext: {
        knownRepositories,
        defaultOwners: projectRepos.map((repository) => repository.split("/")[0]!),
      },
    };
    prSourcesByIssueId.set(entry.row.id, sources);
    for (const pr of buildApprovalPullRequests(sources)) {
      const id = githubPullExternalId(pr);
      if (id) prExternalIds.add(id);
    }
  }

  // Live PR state (mergeability / CI) from cached GitHub snapshots. A PR without
  // a snapshot keeps live=null and is treated as unknown CI by readiness.
  const liveRows =
    prExternalIds.size > 0
      ? await db
          .select({
            externalId: externalObjects.externalId,
            statusKey: externalObjects.statusKey,
            data: externalObjects.data,
            lastResolvedAt: externalObjects.lastResolvedAt,
          })
          .from(externalObjects)
          .where(
            and(
              eq(externalObjects.companyId, companyId),
              eq(externalObjects.providerKey, "github"),
              eq(externalObjects.objectType, "pull_request"),
              inArray(externalObjects.externalId, [...prExternalIds]),
            ),
          )
      : [];
  const liveByExternalId = new Map<string, IssueExecutionStageApprovalPullRequestLive>();
  for (const row of liveRows) {
    const key = row.externalId.toLowerCase();
    if (!liveByExternalId.has(key)) liveByExternalId.set(key, toPullRequestLiveState(row));
  }

  const projected = pending.map((entry) => {
    const { row, state, stageId, stageType, participantUserId } = entry;
    const policy = policyByIssueId.get(row.id) ?? null;
    const selectedDecision = selectedDecisionByIssueId.get(row.id) ?? null;

    const latestReview: IssueExecutionStageApprovalReviewSummary | null = selectedDecision
      ? {
          decisionId: selectedDecision.id,
          stageType: selectedDecision.stageType as IssueExecutionStageType,
          outcome: selectedDecision.outcome as IssueExecutionDecisionOutcome,
          actorAgentId: selectedDecision.actorAgentId ?? null,
          actorAgentName: selectedDecision.actorAgentId
            ? (agentNameById.get(selectedDecision.actorAgentId) ?? null)
            : null,
          actorUserId: selectedDecision.actorUserId ?? null,
          body: selectedDecision.body,
          reviewedSha: reviewedShaByIssueId.get(row.id) ?? null,
          createdAt: selectedDecision.createdAt.toISOString(),
        }
      : null;

    const pullRequests = buildApprovalPullRequests({
      ...prSourcesByIssueId.get(row.id)!,
      liveByExternalId,
    });

    const returnAssignee: IssueExecutionStageApprovalActor | null = state.returnAssignee
      ? state.returnAssignee.type === "agent" && state.returnAssignee.agentId
        ? {
            type: "agent",
            id: state.returnAssignee.agentId,
            name: agentNameById.get(state.returnAssignee.agentId) ?? null,
          }
        : state.returnAssignee.type === "user" && state.returnAssignee.userId
          ? {
              type: "user",
              id: state.returnAssignee.userId,
              name: null,
            }
          : null
      : null;

    const requestedBy: IssueExecutionStageApprovalActor | null =
      returnAssignee ??
      (row.createdByAgentId
        ? {
            type: "agent",
            id: row.createdByAgentId,
            name: agentNameById.get(row.createdByAgentId) ?? null,
          }
        : row.createdByUserId
          ? { type: "user", id: row.createdByUserId, name: null }
          : latestReview?.actorAgentId
            ? {
                type: "agent",
                id: latestReview.actorAgentId,
                name: latestReview.actorAgentName,
              }
            : null);

    const payload: IssueExecutionStageApprovalPayload = {
      issueId: row.id,
      identifier: row.identifier ?? null,
      title: row.title,
      description: row.description ?? null,
      priority: row.priority as IssuePriority,
      issueStatus: row.status as IssueStatus,
      projectId: row.projectId ?? null,
      projectName: row.projectId ? (projectNameById.get(row.projectId) ?? null) : null,
      stageId,
      stageAttemptId: state.currentStageAttemptId ?? null,
      stageType,
      stageIndex: state.currentStageIndex ?? null,
      totalStages: policy?.stages.length ?? 0,
      participantUserId,
      canRequestChanges: Boolean(state.returnAssignee),
      returnAssignee,
      requestedBy,
      latestReview,
      pullRequests,
      nextStepSummary: buildNextStepSummary({
        policy,
        state,
        pullRequests,
        latestReview,
        returnAssignee,
      }),
    };

    const pendingSince = latestReview
      ? new Date(latestReview.createdAt)
      : row.updatedAt;

    return toProjectedApproval({
      companyId: row.companyId,
      issueId: row.id,
      stageId,
      payload,
      createdAt: Number.isFinite(pendingSince.getTime()) ? pendingSince : row.updatedAt,
      updatedAt: row.updatedAt,
    });
  });

  return sortApprovalsForList(projected, "pending");
}

export async function getPendingExecutionStageApproval(
  db: Db,
  issueId: string,
  stageId: string,
  readCondition?: SQL<boolean>,
): Promise<Approval | null> {
  const [row] = await db
    .select({ id: issues.id, companyId: issues.companyId })
    .from(issues)
    .where(and(eq(issues.id, issueId), executionIssueCondition(), readCondition))
    .limit(1);
  if (!row) return null;
  const list = await listPendingExecutionStageApprovals(db, row.companyId, {
    readCondition,
    issueIds: [row.id],
  });
  return list.find((item) => item.id === formatIssueExecutionStageApprovalId(issueId, stageId)) ?? null;
}

export async function getReadableExecutionStageIssueCompanyId(
  db: Db,
  issueId: string,
  readCondition?: SQL<boolean>,
): Promise<string | null> {
  const [row] = await db
    .select({ companyId: issues.companyId })
    .from(issues)
    .where(and(eq(issues.id, issueId), executionIssueCondition(), readCondition))
    .limit(1);
  return row?.companyId ?? null;
}

export async function countPendingExecutionStageApprovals(
  db: Db,
  companyId: string,
  options: {
    readCondition?: SQL<boolean>;
    dismissals?: ReadonlyMap<string, number>;
  } = {},
): Promise<number> {
  return (await listPendingExecutionStageApprovalIssueIds(db, companyId, options)).length;
}

/** Issues whose pending human stage the sidebar counts under `approvals`. */
export async function listPendingExecutionStageApprovalIssueIds(
  db: Db,
  companyId: string,
  options: {
    readCondition?: SQL<boolean>;
    dismissals?: ReadonlyMap<string, number>;
  } = {},
): Promise<string[]> {
  const rows = await db
    .select({
      id: issues.id,
      status: issues.status,
      executionState: issues.executionState,
      updatedAt: issues.updatedAt,
    })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        eq(issues.status, "in_review"),
        executionIssueCondition(),
        options.readCondition,
      ),
    );

  const issueIds: string[] = [];
  const dismissals = options.dismissals;
  for (const row of rows) {
    const stage = isPendingHumanExecutionStage(row);
    if (!stage) continue;
    if (dismissals && dismissals.size > 0) {
      const approvalKey = `approval:${formatIssueExecutionStageApprovalId(row.id, stage.stageId)}`;
      const dismissedAt = dismissals.get(approvalKey);
      if (dismissedAt != null && dismissedAt >= row.updatedAt.getTime()) continue;
    }
    issueIds.push(row.id);
  }
  return issueIds;
}

export interface ResolveExecutionStageApprovalInput {
  issueId: string;
  expectedStageId: string;
  expectedStageAttemptId?: string | null;
  /**
   * Enforce upstream's full `assertExpectedExecutionStageMatch` participant +
   * attempt fence (passed through to `issuesSvc.update` under the row lock).
   */
  enforceStageFence?: boolean;
  action: "approve" | "request_changes";
  decisionNote?: string | null;
  actor: {
    actorType: "user";
    actorId: string;
    agentId: null;
    runId: null;
  };
  allowBoardOverride: boolean;
  heartbeat: ReturnType<typeof heartbeatService>;
  /**
   * The pending projection the caller already loaded (the approvals route
   * resolves it while authorizing the request). Passing it skips a second
   * full projection read before the decision transaction.
   */
  beforeSnapshot?: Approval | null;
}

/**
 * Resolves a pending human execution-stage approval using the exact same
 * issue execution-policy transition, comment, `issue_execution_decisions` row,
 * `issue.execution_decision_recorded` plugin event, and wakeup semantics as
 * `PATCH /api/issues/:id`.
 */
export async function resolveExecutionStageApproval(
  db: Db,
  input: ResolveExecutionStageApprovalInput,
): Promise<{ approval: Approval; companyId: string }> {
  const issuesSvc = issueService(db);
  const trimmedNote = input.decisionNote?.trim() ?? "";
  if (input.action === "request_changes" && trimmedNote.length === 0) {
    throw unprocessable("A note is required when requesting changes.");
  }

  const beforeSnapshot = input.beforeSnapshot !== undefined
    ? input.beforeSnapshot
    : await getPendingExecutionStageApproval(db, input.issueId, input.expectedStageId);

  const postCommitPublications: ActivityPublication[] = [];
  const postCommitIssueActions: IssuePostCommitAction[] = [];

  const txResult = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(issues)
      .where(eq(issues.id, input.issueId))
      .for("update");
    if (!locked) throw notFound("Issue not found");

    const stage = isPendingHumanExecutionStage(locked);
    const currentState = parseIssueExecutionState(locked.executionState);
    const currentStageAttemptId = currentState?.currentStageAttemptId ?? null;
    if (
      !stage ||
      stage.stageId !== input.expectedStageId ||
      (input.expectedStageAttemptId !== undefined && currentStageAttemptId !== input.expectedStageAttemptId)
    ) {
      throw conflict("This review or approval stage has changed. Refresh the task to see its current state.", {
        code: "execution_stage_changed",
        expectedExecutionStageId: input.expectedStageId,
        ...(input.expectedStageAttemptId !== undefined
          ? { expectedExecutionStageAttemptId: input.expectedStageAttemptId }
          : {}),
        currentStageId: currentState?.currentStageId ?? null,
        currentStageAttemptId,
        currentStageStatus: currentState?.status ?? null,
      });
    }
    if (input.enforceStageFence) {
      assertExpectedExecutionStageMatch({
        executionState: locked.executionState,
        expectedStageId: input.expectedStageId,
        expectedStageAttemptId: input.expectedStageAttemptId,
        actor: { agentId: null, userId: input.actor.actorId },
      });
    }

    const policy = normalizeIssueExecutionPolicy(locked.executionPolicy ?? null);
    const commentBody =
      trimmedNote ||
      (stage.stageType === "approval" ? "Approved." : "Review approved.");

    const requestedStatus = input.action === "approve" ? "done" : "in_progress";
    const transition = applyIssueExecutionPolicyTransition({
      ...(await loadStageParticipantLoads(tx as unknown as Db, locked.companyId, policy)),
      issue: locked,
      policy,
      previousPolicy: policy,
      requestedStatus,
      decision: input.action,
      requestedAssigneePatch: {},
      actor: {
        agentId: null,
        userId: input.actor.actorId,
      },
      allowBoardOverride: input.allowBoardOverride,
      commentBody,
      linkedPullRequests:
        input.action === "approve"
          ? await linkedPullRequestsForReviewedShaWaiver(tx as unknown as Db, locked, commentBody)
          : undefined,
    });

    const updateFields: Record<string, unknown> = {
      status: requestedStatus,
      ...transition.patch,
      actorAgentId: null,
      actorUserId: input.actor.actorId,
      ...(input.enforceStageFence
        ? {
            expectedExecutionStageId: input.expectedStageId,
            ...(input.expectedStageAttemptId !== undefined
              ? { expectedExecutionStageAttemptId: input.expectedStageAttemptId }
              : {}),
          }
        : {}),
    };

    let decisionId: string | null = null;
    if (transition.decision) {
      decisionId = randomUUID();
      const nextExecutionState = updateFields.executionState as IssueExecutionState | undefined;
      if (!nextExecutionState || typeof nextExecutionState !== "object") {
        throw new Error("Execution policy decision patch is missing executionState");
      }
      let hydratedCycleDecisionIds: string[] | undefined;
      if (nextExecutionState.cycleDecisionIds === undefined) {
        const priorDecisions = await tx
          .select({
            id: issueExecutionDecisions.id,
            stageId: issueExecutionDecisions.stageId,
            outcome: issueExecutionDecisions.outcome,
            createdAt: issueExecutionDecisions.createdAt,
          })
          .from(issueExecutionDecisions)
          .where(
            and(
              eq(issueExecutionDecisions.companyId, locked.companyId),
              eq(issueExecutionDecisions.issueId, locked.id),
            ),
          );
        hydratedCycleDecisionIds = hydrateLegacyCycleDecisionIds({
          executionState: stage.state,
          decisions: priorDecisions,
          policy,
        });
      }
      updateFields.executionState = withRecordedExecutionDecision(
        nextExecutionState,
        decisionId,
        hydratedCycleDecisionIds,
      );
    }

    const updated = await issuesSvc.update(
      locked.id,
      updateFields,
      tx as unknown as Db,
      postCommitPublications,
      postCommitIssueActions,
    );
    if (!updated) throw notFound("Issue not found");

    const comment = await issuesSvc.addComment(
      updated.id,
      commentBody,
      { userId: input.actor.actorId },
      { mirrorToSlack: true },
      tx as unknown as Db,
    );

    if (transition.decision && decisionId) {
      await recordIssueExecutionDecision(
        tx as unknown as Db,
        {
          id: decisionId,
          companyId: updated.companyId,
          issueId: updated.id,
          issueIdentifier: updated.identifier ?? null,
          stageId: transition.decision.stageId,
          stageType: transition.decision.stageType,
          outcome: transition.decision.outcome,
          body: transition.decision.body,
          actor: input.actor,
        },
        postCommitPublications,
      );
    }

    const { publication: updatedPub } = await persistActivity(tx as unknown as Db, {
      companyId: updated.companyId,
      actorType: "user",
      actorId: input.actor.actorId,
      agentId: null,
      runId: null,
      action: "issue.updated",
      entityType: "issue",
      entityId: updated.id,
      details: {
        status: updated.status,
        commentId: comment.id,
        decision: input.action,
        source: "approvals_queue",
      },
    });
    postCommitPublications.push(updatedPub);

    return {
      previous: locked,
      previousState: stage.state,
      updated,
      commentBody,
      decidedAt: new Date(),
    };
  });

  for (const publication of postCommitPublications) {
    publishActivity(publication);
  }
  // The decision is committed: respond without waiting on run cancellation.
  // executeIssuePostCommitActions leaves a durable marker for the recovery
  // sweep when a cancellation fails, so nothing is lost by not awaiting it.
  runAfterResponse(
    "execution stage approval post-commit actions",
    { issueId: txResult.updated.id },
    () => executeIssuePostCommitActions(db, postCommitIssueActions),
  );

  // Queue downstream / next-stage / return-assignee wakeups asynchronously, matching PATCH /api/issues/:id.
  void (async () => {
    const nextState = parseIssueExecutionState(txResult.updated.executionState);
    try {
      if (
        nextState?.status === "pending" &&
        nextState.currentParticipant?.type === "agent" &&
        nextState.currentParticipant.agentId
      ) {
        const reason =
          nextState.currentStageType === "approval"
            ? "execution_approval_requested"
            : "execution_review_requested";
        await input.heartbeat.wakeup(nextState.currentParticipant.agentId, {
          source: "assignment",
          triggerDetail: "system",
          reason,
          payload: { issueId: txResult.updated.id, mutation: "update" },
          requestedByActorType: "user",
          requestedByActorId: input.actor.actorId,
          contextSnapshot: {
            issueId: txResult.updated.id,
            taskId: txResult.updated.id,
            wakeReason: reason,
            source: "issue.execution_stage",
          },
        });
      } else if (
        nextState?.status === "changes_requested" &&
        nextState.returnAssignee?.type === "agent" &&
        nextState.returnAssignee.agentId
      ) {
        await input.heartbeat.wakeup(nextState.returnAssignee.agentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "execution_changes_requested",
          payload: { issueId: txResult.updated.id, mutation: "update" },
          requestedByActorType: "user",
          requestedByActorId: input.actor.actorId,
          contextSnapshot: {
            issueId: txResult.updated.id,
            taskId: txResult.updated.id,
            wakeReason: "execution_changes_requested",
            source: "issue.execution_stage",
          },
        });
      } else if (
        nextState?.status === "completed" &&
        nextState.lastDecisionOutcome === "approved" &&
        nextState.completionRequested !== true &&
        nextState.returnAssignee?.type === "agent" &&
        nextState.returnAssignee.agentId
      ) {
        await input.heartbeat.wakeup(nextState.returnAssignee.agentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "issue_assigned",
          payload: { issueId: txResult.updated.id, mutation: "update" },
          requestedByActorType: "user",
          requestedByActorId: input.actor.actorId,
          contextSnapshot: {
            issueId: txResult.updated.id,
            taskId: txResult.updated.id,
            wakeReason: "issue_assigned",
            source: "issue.execution_stage",
          },
        });
      }

      if (txResult.previous.status !== "done" && txResult.updated.status === "done") {
        const dependents = await issuesSvc.listWakeableBlockedDependents(txResult.updated.id);
        for (const dependent of dependents) {
          const idempotencyKey = buildIssueBlockersResolvedWakeStateKey({
            dependentIssueId: dependent.id,
            blockerIssueIds: dependent.blockerIssueIds,
            blockedTransitionAt: dependent.blockedTransitionAt,
          });
          const existingWake = await findExistingIssueBlockersResolvedWakeForReadyState(db, {
            companyId: txResult.updated.companyId,
            dependentIssueId: dependent.id,
            blockerIssueIds: dependent.blockerIssueIds,
            blockedTransitionAt: dependent.blockedTransitionAt,
          });
          if (existingWake) continue;
          await input.heartbeat.wakeup(dependent.assigneeAgentId, {
            source: "automation",
            triggerDetail: "system",
            reason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
            payload: {
              issueId: dependent.id,
              resolvedBlockerIssueId: txResult.updated.id,
              blockerIssueIds: dependent.blockerIssueIds,
              mutation: "blocker_done",
            },
            idempotencyKey,
            requestedByActorType: "user",
            requestedByActorId: input.actor.actorId,
            contextSnapshot: {
              issueId: dependent.id,
              taskId: dependent.id,
              wakeReason: ISSUE_BLOCKERS_RESOLVED_WAKE_REASON,
              source: "issue.blockers_resolved",
              resolvedBlockerIssueId: txResult.updated.id,
              blockerIssueIds: dependent.blockerIssueIds,
            },
          });
        }
      }
    } catch (err) {
      logger.warn(
        { err, issueId: txResult.updated.id },
        "failed to queue post-approval wakeups for execution stage approval",
      );
    }
  })();

  const basePayload =
    (beforeSnapshot?.payload as unknown as IssueExecutionStageApprovalPayload | undefined) ?? {
      issueId: txResult.updated.id,
      identifier: txResult.updated.identifier ?? null,
      title: txResult.updated.title,
      description: txResult.updated.description ?? null,
      priority: txResult.updated.priority as IssuePriority,
      issueStatus: txResult.updated.status as IssueStatus,
      projectId: txResult.updated.projectId ?? null,
      projectName: null,
      stageId: input.expectedStageId,
      stageAttemptId: txResult.previousState.currentStageAttemptId ?? null,
      stageType: txResult.previousState.currentStageType ?? "approval",
      stageIndex: txResult.previousState.currentStageIndex ?? null,
      totalStages: 0,
      participantUserId: txResult.previousState.currentParticipant?.userId ?? input.actor.actorId,
      canRequestChanges: Boolean(txResult.previousState.returnAssignee),
      returnAssignee: null,
      requestedBy: null,
      latestReview: null,
      pullRequests: [],
      nextStepSummary: "",
    };

  const resolvedApproval = toProjectedApproval({
    companyId: txResult.updated.companyId,
    issueId: txResult.updated.id,
    stageId: input.expectedStageId,
    payload: {
      ...basePayload,
      issueStatus: txResult.updated.status as IssueStatus,
    },
    createdAt: beforeSnapshot?.createdAt ?? txResult.previous.updatedAt,
    updatedAt: txResult.updated.updatedAt,
    status: input.action === "approve" ? "approved" : "revision_requested",
    decisionNote: txResult.commentBody,
    decidedByUserId: input.actor.actorId,
    decidedAt: txResult.decidedAt,
  });

  return { approval: resolvedApproval, companyId: txResult.updated.companyId };
}
