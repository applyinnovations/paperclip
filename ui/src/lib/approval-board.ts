import {
  isIssueExecutionStageApprovalPayload,
  type Approval,
  type IssueExecutionStageApprovalPayload,
  type IssueExecutionStageApprovalPullRequest,
} from "@paperclipai/shared";

/* -------------------------------------------------------------------------- */
/* Brief / audit splitting                                                    */
/* -------------------------------------------------------------------------- */

export interface ApprovalBriefParts {
  /** Concise Board Approval Brief shown by default. */
  brief: string;
  /** Technical audit trail (Reviewed-SHA, harness notes, cross-refs) or null. */
  audit: string | null;
}

const DIVIDER_RE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const FENCE_RE = /^\s{0,3}(```|~~~)/;
const REVIEWED_SHA_RE = /^\s*(?:[-*]\s*)?\**Reviewed-SHA\**\s*:/i;
const BRIEF_HEADING_RE = /^\s*(?:#{1,6}\s*)?\**\s*Board Approval Brief\s*\**\s*:?\s*\**\s*$/i;

const BULLET_PREFIX = String.raw`^\s*(?:[-*+]\s+|\d+[.)]\s+)?`;
/** `Tests: 42 passed`, `**Verification:** ...`, `Commands run:` and similar audit labels. */
const AUDIT_LABEL_RE = new RegExp(
  BULLET_PREFIX +
    String.raw`\**_?(?:tests?|test results?|test harness|harness(?: notes?)?|verification|verified|typecheck|type-check|lint|checks?|ci|commands?(?: run)?|evidence|audit(?: trail)?|technical (?:notes?|audit)|reviewed[- ]head|head(?: sha)?|commit(?: sha)?|sha)_?\**\s*:`,
  "i",
);
const ISSUE_REF = String.raw`\[?\b[A-Z][A-Z0-9]*-\d+\b\]?(?:\([^)]*\))?`;
/** `See APP-123`, `Related: APP-1, APP-2`, `Follow-up to APP-9.` */
const CROSS_REF_RE = new RegExp(
  BULLET_PREFIX +
    String.raw`\**(?:see(?: also)?|refs?|references?|related(?: to)?|relates to|cross[- ]?ref(?:erence)?s?|follow[- ]?ups?(?: (?:to|on|for))?|supersedes|superseded by|blocks|blocked by|parent|child|duplicate of|tracked in)\**\s*:?\s*` +
    ISSUE_REF,
  "i",
);
/** A line that is nothing but issue references. */
const ONLY_REFS_RE = new RegExp(BULLET_PREFIX + String.raw`(?:` + ISSUE_REF + String.raw`[\s,;.]*)+$`);

const CROSS_REF_KEYWORD_RE =
  /\b(?:see|refs?|references?|related|relates|cross[- ]?ref(?:erence)?s?|follow[- ]?ups?|supersedes?|superseded|blocks|blocked|parent|duplicate|tracked)\b/i;
const ISSUE_REF_ANYWHERE_RE = /\b[A-Z][A-Z0-9]*-\d+\b/;

function isTrailingAuditLine(line: string): boolean {
  if (AUDIT_LABEL_RE.test(line) || CROSS_REF_RE.test(line) || ONLY_REFS_RE.test(line)) return true;
  // Short reference notes such as "APP-123 is the parent ticket."
  return line.trim().length <= 160 && ISSUE_REF_ANYWHERE_RE.test(line) && CROSS_REF_KEYWORD_RE.test(line);
}

/**
 * Legacy briefs (no divider, no Reviewed-SHA) often end with test-harness
 * notes and ticket cross-references. Walk back over trailing blank-line
 * separated blocks: a block is audit when it starts with an audit label
 * (`Tests:`, `Verification:` …) or every line is an audit line. Inside the
 * first non-audit block, trailing audit lines are still split off. Returns
 * the line where the audit starts, or -1. Brief prose is preserved, and the
 * brief is never left empty.
 */
function findTrailingAuditStart(lines: readonly string[]): number {
  // Collect blocks as [start, end) line ranges, skipping fenced code.
  const blocks: Array<[number, number]> = [];
  let blockStart = -1;
  let inFence = false;
  for (let i = 0; i <= lines.length; i += 1) {
    const line = i < lines.length ? lines[i]! : "";
    if (i < lines.length && FENCE_RE.test(line)) inFence = !inFence;
    const blank = i === lines.length || (!inFence && !line.trim());
    if (blank) {
      if (blockStart !== -1) blocks.push([blockStart, i]);
      blockStart = -1;
    } else if (blockStart === -1) {
      blockStart = i;
    }
  }

  let start = -1;
  for (let b = blocks.length - 1; b >= 0; b -= 1) {
    const [from, to] = blocks[b]!;
    const blockLines = lines.slice(from, to);
    if (blockLines.some((l) => FENCE_RE.test(l))) break;
    if (AUDIT_LABEL_RE.test(blockLines[0]!) || blockLines.every(isTrailingAuditLine)) {
      start = from;
      continue;
    }
    for (let i = to - 1; i > from && isTrailingAuditLine(lines[i]!); i -= 1) start = i;
    break;
  }
  if (start === -1) return -1;
  // Never move everything into the audit section.
  return lines.slice(0, start).some((l) => l.trim()) ? start : -1;
}

/**
 * Split a Code Reviewer comment into the Board Approval Brief (above the first
 * `---` divider) and the technical audit trail (below it). Legacy briefs with
 * no divider are split at the first `Reviewed-SHA:` line, or else before
 * trailing test-harness notes / ticket cross-references. A leading
 * "Board Approval Brief" heading is dropped because the card labels it.
 */
export function splitApprovalBrief(markdown: string | null | undefined): ApprovalBriefParts | null {
  const text = markdown?.trim();
  if (!text) return null;
  const lines = text.split(/\r?\n/);

  let splitAt = -1;
  let skipSplitLine = false;
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    // A divider on the first line would leave an empty brief; skip it.
    if (DIVIDER_RE.test(line) && lines.slice(0, i).some((l) => l.trim())) {
      splitAt = i;
      skipSplitLine = true;
      break;
    }
  }
  if (splitAt === -1) {
    inFence = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (FENCE_RE.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (!inFence && REVIEWED_SHA_RE.test(line) && lines.slice(0, i).some((l) => l.trim())) {
        splitAt = i;
        break;
      }
    }
  }

  if (splitAt === -1) {
    const trailing = findTrailingAuditStart(lines);
    if (trailing !== -1) splitAt = trailing;
  }

  const briefLines = splitAt === -1 ? lines : lines.slice(0, splitAt);
  const auditLines = splitAt === -1 ? [] : lines.slice(skipSplitLine ? splitAt + 1 : splitAt);

  const firstContent = briefLines.findIndex((l) => l.trim());
  if (firstContent !== -1 && BRIEF_HEADING_RE.test(briefLines[firstContent]!)) {
    briefLines.splice(firstContent, 1);
  }

  const brief = briefLines.join("\n").trim();
  const audit = auditLines.join("\n").trim() || null;
  if (!brief) return { brief: audit ?? text, audit: null };
  return { brief, audit };
}

/* -------------------------------------------------------------------------- */
/* Headline + target PR                                                       */
/* -------------------------------------------------------------------------- */

const REVIEW_WRAPPER_RE =
  /^\s*(?:fresh\s+)?review\s+([\w.-]+\/[\w.-]+)#(\d+)\b(?:\s*@\s*[0-9a-f]{6,40})?(?:\s*\((.*)\))?\s*$/i;

export interface ReviewWrapperTitle {
  repository: string;
  number: number;
  note: string | null;
}

/** Parse `Review org/repo#N @ sha (fresh review for APP-XXX)` wrapper titles. */
export function parseReviewWrapperTitle(title: string | null | undefined): ReviewWrapperTitle | null {
  const match = title?.match(REVIEW_WRAPPER_RE);
  if (!match) return null;
  return {
    repository: match[1]!.toLowerCase(),
    number: Number(match[2]),
    note: match[3]?.trim() || null,
  };
}

function prLabel(pr: Pick<IssueExecutionStageApprovalPullRequest, "repository" | "number">): string | null {
  return pr.repository && pr.number ? `${pr.repository}#${pr.number}` : null;
}

function hasMeaningfulTitle(pr: IssueExecutionStageApprovalPullRequest): boolean {
  const title = pr.title?.trim();
  if (!title) return false;
  if (title === pr.url) return false;
  const label = prLabel(pr);
  return !label || title.toLowerCase() !== label.toLowerCase();
}

export interface ApprovalPullRequests {
  target: IssueExecutionStageApprovalPullRequest | null;
  related: IssueExecutionStageApprovalPullRequest[];
}

/**
 * Pick the single PR being approved. Wrapper titles name it explicitly;
 * otherwise prefer a PR tracked as a work product (it carries live status),
 * then the first PR mentioned.
 */
function shaMatches(headSha: string | null | undefined, reviewedSha: string | null | undefined): boolean {
  if (!headSha || !reviewedSha) return false;
  const a = headSha.trim().toLowerCase();
  const b = reviewedSha.trim().toLowerCase();
  if (a.length < 7 || b.length < 7) return false;
  return a.startsWith(b) || b.startsWith(a);
}

/**
 * The PR being approved. The server orders `pullRequests` target first (the
 * Reviewed-SHA head match, then PRs the review cites, work products, comments,
 * and description PRs last), so only a review-wrapper title or a Reviewed-SHA
 * head match overrides that order.
 */
export function selectTargetPullRequest(
  payload: Pick<IssueExecutionStageApprovalPayload, "title" | "pullRequests"> & {
    latestReview?: Pick<NonNullable<IssueExecutionStageApprovalPayload["latestReview"]>, "reviewedSha"> | null;
  },
): ApprovalPullRequests {
  const prs = payload.pullRequests ?? [];
  if (prs.length === 0) return { target: null, related: [] };
  const wrapper = parseReviewWrapperTitle(payload.title);
  let target: IssueExecutionStageApprovalPullRequest | undefined;
  if (wrapper) {
    target = prs.find(
      (pr) => pr.repository?.toLowerCase() === wrapper.repository && pr.number === wrapper.number,
    );
  }
  const reviewedSha = payload.latestReview?.reviewedSha;
  if (reviewedSha) target ??= prs.find((pr) => shaMatches(pr.live?.headSha, reviewedSha));
  target ??= prs[0]!;
  return { target, related: prs.filter((pr) => pr !== target) };
}

/**
 * New-tab link to the reviewed commit: inside the target PR when known, else
 * the repository commit page. Null when no GitHub repository is known.
 */
export function reviewedCommitUrl(
  targetPr: Pick<IssueExecutionStageApprovalPullRequest, "url" | "repository"> | null | undefined,
  reviewedSha: string | null | undefined,
): string | null {
  const sha = reviewedSha?.trim();
  if (!sha || !/^[0-9a-f]{7,64}$/i.test(sha)) return null;
  if (targetPr?.url && /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/i.test(targetPr.url.replace(/\/+$/, ""))) {
    return `${targetPr.url.replace(/\/+$/, "")}/commits/${sha}`;
  }
  if (targetPr?.repository && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(targetPr.repository)) {
    return `https://github.com/${targetPr.repository}/commit/${sha}`;
  }
  return null;
}

/**
 * Card headline: for review-wrapper issues show the PR's real title (or a
 * concise subject) instead of the wrapper text.
 */
export function deriveApprovalHeadline(
  payload: Pick<IssueExecutionStageApprovalPayload, "title" | "pullRequests">,
): { headline: string; isWrapper: boolean } {
  const wrapper = parseReviewWrapperTitle(payload.title);
  if (!wrapper) return { headline: payload.title, isWrapper: false };
  const { target } = selectTargetPullRequest(payload);
  if (target && hasMeaningfulTitle(target)) return { headline: target.title.trim(), isWrapper: true };
  return { headline: `Review ${wrapper.repository}#${wrapper.number}`, isWrapper: true };
}

/* -------------------------------------------------------------------------- */
/* Readiness                                                                  */
/* -------------------------------------------------------------------------- */

export type ApprovalReadiness = "ready" | "blocked";

export interface ApprovalReadinessInfo {
  readiness: ApprovalReadiness;
  /** Short reason shown on blocked/stale cards. */
  reason: string | null;
  /** True when the target PR already merged or closed (leftover stage). */
  prResolved: boolean;
}

const PR_BLOCKED_REASONS: Record<string, string> = {
  merged: "PR already merged",
  closed: "PR closed",
  archived: "PR archived",
  failed: "PR checks failed",
  draft: "PR is still a draft",
  changes_requested: "PR has changes requested",
};

/** GitHub `mergeable_state` values that mean "mergeable and checks green". */
const GREEN_MERGEABLE_STATES = new Set(["clean", "has_hooks"]);

const MERGEABLE_STATE_REASONS: Record<string, string> = {
  dirty: "PR has merge conflicts",
  unstable: "PR checks failing or pending",
  blocked: "PR blocked by required checks or reviews",
  behind: "PR branch is behind base",
  draft: "PR is still a draft",
};

export const PR_CI_UNKNOWN_REASON = "PR CI / mergeability not reported yet";
export const PR_NO_CI_REASON = "No CI checks reported for PR";
export const PR_REVIEWS_REQUIRED_REASON = "PR blocked: required reviews outstanding";
export const PR_BLOCK_UNVERIFIED_REASON = "PR blocked: required checks could not be verified";
export const PR_HEAD_CHECKS_STALE_REASON = "PR has new commits: CI not yet reported for current head";

export type PullRequestCiState = "passing" | "failing" | "pending" | "missing" | "conflicted" | "unknown";

type PullRequestLive = NonNullable<IssueExecutionStageApprovalPullRequest["live"]>;
type PullRequestChecks = NonNullable<PullRequestLive["checks"]>;

function isConflicted(live: PullRequestLive) {
  return live.mergeable === false || live.mergeableState === "dirty";
}

/** Short live CI / mergeability state for the target PR pill. Never reflects the approval gate. */
export function getPullRequestCiState(
  pr: Pick<IssueExecutionStageApprovalPullRequest, "live"> | null | undefined,
): PullRequestCiState {
  const live = pr?.live;
  if (!live) return "unknown";
  // Cached CI/mergeability belongs to an older head: nothing is known about this one.
  if (live.headChecksStale) return "unknown";
  if (isConflicted(live)) return "conflicted";
  const checks = live.checks;
  if (checks) {
    if (checks.state === "none") return "missing";
    return checks.state;
  }
  // Snapshot predates current-head check capture: only a clean aggregate state
  // proves green CI. `blocked` / `unstable` may just be the approval gate.
  if (live.mergeableState && GREEN_MERGEABLE_STATES.has(live.mergeableState)) return "passing";
  return "unknown";
}

function namedReason(prefix: string, names: string[]) {
  if (names.length === 0) return prefix;
  const shown = names.slice(0, 3).join(", ");
  return `${prefix}: ${shown}${names.length > 3 ? ` +${names.length - 3}` : ""}`;
}

/**
 * GitHub folds the Paperclip approval gate into `mergeable_state`, so a PR
 * awaiting this very approval reports `blocked` (required gate) or `unstable`
 * (non-required gate) with green CI. Accept that only when the gate provably
 * explains the state: every other check is green, the branch rules were read,
 * every other required check reported, and no approving reviews are required.
 */
function isBlockedOnlyByApprovalGate(mergeableState: string, checks: PullRequestChecks) {
  if (checks.state !== "passing") return false;
  if (checks.approvalGate === "success") return false;
  if (mergeableState === "unstable") {
    return checks.approvalGate === "failure" || checks.approvalGate === "pending";
  }
  if (mergeableState !== "blocked") return false;
  return (
    checks.requiredContexts !== null &&
    checks.approvalGateRequired &&
    checks.requiredApprovingReviewCount === 0
  );
}

function blockedReason(mergeableState: string, checks: PullRequestChecks) {
  if (mergeableState !== "blocked") return MERGEABLE_STATE_REASONS[mergeableState] ?? PR_CI_UNKNOWN_REASON;
  if (checks.requiredContexts === null) return PR_BLOCK_UNVERIFIED_REASON;
  if ((checks.requiredApprovingReviewCount ?? 0) > 0) return PR_REVIEWS_REQUIRED_REASON;
  return MERGEABLE_STATE_REASONS.blocked!;
}

/**
 * Ready = open PR, no conflicts and current-head CI green (or a non-PR approval).
 * CI comes from the PR's own check runs / statuses with the approval gate
 * excluded, so awaiting Board approval never reads as red CI. Anything we
 * cannot confirm — missing snapshot, unknown mergeability, unreported CI — is
 * classified Blocked / Stale so the Board never approves on stale CI.
 */
export function getApprovalReadiness(approval: Pick<Approval, "type" | "payload">): ApprovalReadinessInfo {
  if (approval.type !== "issue_execution_stage") {
    return { readiness: "ready", reason: null, prResolved: false };
  }
  const payload = approval.payload as Record<string, unknown> | null;
  if (!isIssueExecutionStageApprovalPayload(payload)) {
    return { readiness: "ready", reason: null, prResolved: false };
  }
  const { target } = selectTargetPullRequest(payload);
  if (!target) return { readiness: "ready", reason: null, prResolved: false };

  const live = target.live ?? null;
  // Live provider state is fresher than the work-product status when present.
  const liveState = live?.state && live.state !== "open" && live.state !== "unknown" ? live.state : null;
  const status = liveState ?? target.status ?? null;
  const prResolved = status === "merged" || status === "closed";
  const statusReason = status ? (PR_BLOCKED_REASONS[status] ?? null) : null;
  if (statusReason) return { readiness: "blocked", reason: statusReason, prResolved };

  const blocked = (reason: string): ApprovalReadinessInfo => ({ readiness: "blocked", reason, prResolved });
  if (!live) return blocked(PR_CI_UNKNOWN_REASON);
  // Checked before anything else (incl. the legacy clean-state fallback): a
  // newer head than the cached checks is untested, whatever the cache says.
  if (live.headChecksStale) return blocked(PR_HEAD_CHECKS_STALE_REASON);
  if (isConflicted(live)) return blocked(MERGEABLE_STATE_REASONS.dirty!);

  const mergeableState = live.mergeableState;
  const green = Boolean(mergeableState && GREEN_MERGEABLE_STATES.has(mergeableState));
  const checks = live.checks ?? null;
  if (!checks) {
    // Legacy snapshot without current-head checks: only a clean state is proof.
    if (green) return { readiness: "ready", reason: null, prResolved };
    return blocked(PR_CI_UNKNOWN_REASON);
  }

  if (checks.state === "failing") return blocked(namedReason("PR checks failing", checks.failedNames));
  if (checks.state === "pending") return blocked(namedReason("PR checks pending", checks.pendingNames));
  if (checks.state === "none") return blocked(PR_NO_CI_REASON);

  if (green) return { readiness: "ready", reason: null, prResolved };
  if (!mergeableState || mergeableState === "unknown" || live.mergeable === null) {
    return blocked(PR_CI_UNKNOWN_REASON);
  }
  if (isBlockedOnlyByApprovalGate(mergeableState, checks)) {
    return { readiness: "ready", reason: null, prResolved };
  }
  return blocked(blockedReason(mergeableState, checks));
}

export const PR_RESOLVED_NEXT_STEP = "Closes leftover approval stage (PR already merged/closed).";

/* -------------------------------------------------------------------------- */
/* Sort + filter                                                              */
/* -------------------------------------------------------------------------- */

export const APPROVAL_SORT_OPTIONS = [
  { value: "priority", label: "Priority" },
  { value: "waiting", label: "Waiting longest" },
  { value: "newest", label: "Newest first" },
  { value: "project", label: "Project / repo" },
] as const;
export type ApprovalSort = (typeof APPROVAL_SORT_OPTIONS)[number]["value"];

export type ApprovalReadinessFilter = "ready" | "blocked" | "all";
export type ApprovalPriorityFilter = "all" | "critical" | "high" | "medium" | "low";
export type ApprovalTypeFilter = "all" | "board" | "governance";

export interface ApprovalListPreferences {
  sort: ApprovalSort;
  readiness: ApprovalReadinessFilter;
  priority: ApprovalPriorityFilter;
  project: string;
  type: ApprovalTypeFilter;
}

export const DEFAULT_APPROVAL_LIST_PREFERENCES: ApprovalListPreferences = {
  sort: "priority",
  readiness: "ready",
  priority: "all",
  project: "all",
  type: "all",
};

export const APPROVAL_LIST_PREFERENCES_STORAGE_KEY = "paperclip:approvals:list-preferences";

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function parseApprovalListPreferences(raw: string | null | undefined): ApprovalListPreferences {
  const d = DEFAULT_APPROVAL_LIST_PREFERENCES;
  if (!raw) return d;
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object") return d;
    parsed = value as Record<string, unknown>;
  } catch {
    return d;
  }
  return {
    sort: pick(parsed.sort, APPROVAL_SORT_OPTIONS.map((o) => o.value), d.sort),
    readiness: pick(parsed.readiness, ["ready", "blocked", "all"] as const, d.readiness),
    priority: pick(parsed.priority, ["all", "critical", "high", "medium", "low"] as const, d.priority),
    project: typeof parsed.project === "string" && parsed.project ? parsed.project : d.project,
    type: pick(parsed.type, ["all", "board", "governance"] as const, d.type),
  };
}

/** Flattened, precomputed view of one approval used for sort/filter. */
export interface ApprovalListEntry {
  approval: Approval;
  priorityRank: number;
  priority: ApprovalPriorityFilter | null;
  projectKey: string | null;
  projectLabel: string | null;
  kind: Exclude<ApprovalTypeFilter, "all">;
  readiness: ApprovalReadinessInfo;
  createdAtMs: number;
  searchText: string;
}

const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const UNKNOWN_PRIORITY_RANK = 4;

function toMs(value: Date | string | null | undefined): number {
  if (!value) return 0;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

export function buildApprovalListEntry(approval: Approval): ApprovalListEntry {
  const createdAtMs = toMs(approval.createdAt);
  const payload = approval.payload as Record<string, unknown> | null;
  if (approval.type === "issue_execution_stage" && isIssueExecutionStageApprovalPayload(payload)) {
    const { target } = selectTargetPullRequest(payload);
    const projectLabel = payload.projectName ?? target?.repository ?? null;
    const projectKey = payload.projectId ?? (target?.repository ? `repo:${target.repository}` : null);
    const searchText = [
      payload.identifier,
      payload.title,
      deriveApprovalHeadline(payload).headline,
      payload.projectName,
      ...payload.pullRequests.flatMap((pr) => [
        pr.title,
        pr.url,
        prLabel(pr),
        pr.number ? `#${pr.number}` : null,
      ]),
      payload.latestReview?.body,
      payload.description,
    ]
      .filter(Boolean)
      .join("\n")
      .toLowerCase();
    const rawStagePriority =
      typeof approval.linkedIssuePriority === "string"
        ? approval.linkedIssuePriority
        : payload.priority;
    const priority = (rawStagePriority in PRIORITY_RANK ? rawStagePriority : null) as ApprovalPriorityFilter | null;
    return {
      approval,
      priorityRank: PRIORITY_RANK[rawStagePriority] ?? UNKNOWN_PRIORITY_RANK,
      priority,
      projectKey,
      projectLabel,
      kind: "board",
      readiness: getApprovalReadiness(approval),
      createdAtMs,
      searchText,
    };
  }
  const p = (payload ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  const rawPriority = str(approval.linkedIssuePriority) ?? str(p.priority);
  const searchText = [
    approval.id,
    approval.type.replace(/_/g, " "),
    str(p.title),
    str(p.name),
    str(p.summary),
    str(p.description),
    str(p.reason),
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
  return {
    approval,
    priorityRank: rawPriority ? (PRIORITY_RANK[rawPriority] ?? UNKNOWN_PRIORITY_RANK) : UNKNOWN_PRIORITY_RANK,
    priority: rawPriority && rawPriority in PRIORITY_RANK ? (rawPriority as ApprovalPriorityFilter) : null,
    projectKey: str(p.projectId),
    projectLabel: str(p.projectName),
    kind: "governance",
    readiness: getApprovalReadiness(approval),
    createdAtMs,
    searchText,
  };
}

export function compareApprovalEntries(sort: ApprovalSort) {
  return (a: ApprovalListEntry, b: ApprovalListEntry): number => {
    switch (sort) {
      case "waiting":
        return a.createdAtMs - b.createdAtMs;
      case "newest":
        return b.createdAtMs - a.createdAtMs;
      case "project": {
        const pa = a.projectLabel?.toLowerCase() ?? "￿";
        const pb = b.projectLabel?.toLowerCase() ?? "￿";
        if (pa !== pb) return pa < pb ? -1 : 1;
        return a.priorityRank - b.priorityRank || a.createdAtMs - b.createdAtMs;
      }
      case "priority":
      default:
        return a.priorityRank - b.priorityRank || a.createdAtMs - b.createdAtMs;
    }
  };
}

export interface ApprovalFilterInput extends ApprovalListPreferences {
  search: string;
}

/** Filters everything except readiness, so readiness counts can be shown per tab. */
export function filterApprovalEntriesExceptReadiness(
  entries: readonly ApprovalListEntry[],
  filters: Omit<ApprovalFilterInput, "sort" | "readiness">,
): ApprovalListEntry[] {
  const query = filters.search.trim().toLowerCase();
  const terms = query ? query.split(/\s+/) : [];
  return entries.filter((entry) => {
    if (filters.priority !== "all" && entry.priority !== filters.priority) return false;
    if (filters.project !== "all" && entry.projectKey !== filters.project) return false;
    if (filters.type !== "all" && entry.kind !== filters.type) return false;
    for (const term of terms) {
      if (!entry.searchText.includes(term)) return false;
    }
    return true;
  });
}

export function matchesReadiness(entry: ApprovalListEntry, readiness: ApprovalReadinessFilter): boolean {
  return readiness === "all" || entry.readiness.readiness === readiness;
}

/* -------------------------------------------------------------------------- */
/* Deep links                                                                 */
/* -------------------------------------------------------------------------- */

const ISSUE_IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

/** True for human-readable issue identifiers such as `APP-1154`. */
export function isIssueIdentifierRef(ref: string | null | undefined): boolean {
  return Boolean(ref && ISSUE_IDENTIFIER_RE.test(ref));
}

/**
 * Resolve `/approvals/APP-1154` to the issue's active execution-stage
 * approval. Pending stages win over resolved ones.
 */
export function findExecutionStageApprovalByIdentifier(
  approvals: readonly Approval[] | null | undefined,
  identifier: string,
): Approval | null {
  const wanted = identifier.toUpperCase();
  let fallback: Approval | null = null;
  for (const approval of approvals ?? []) {
    if (approval.type !== "issue_execution_stage") continue;
    const payload = approval.payload as Record<string, unknown> | null;
    if (!isIssueExecutionStageApprovalPayload(payload)) continue;
    if (payload.identifier?.toUpperCase() !== wanted) continue;
    if (approval.status === "pending" || approval.status === "revision_requested") return approval;
    fallback ??= approval;
  }
  return fallback;
}
