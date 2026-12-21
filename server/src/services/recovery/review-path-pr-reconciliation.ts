import type { IssueExecutionPolicy, IssueExecutionState } from "@paperclipai/shared";

/**
 * Before a spent review-path repair asks the board for a disposition, the
 * linked pull requests can already explain where the task stands. This reads
 * only what Paperclip has persisted (work-product status, review state and
 * metadata, and the execution state); it never calls GitHub. Anything
 * ambiguous is `unresolved`, so the caller escalates as before.
 */
export type LinkedPullRequestProduct = {
  id: string;
  status: string;
  reviewState: string | null;
  metadata: Record<string, unknown> | null;
};

export type ReviewPathPullRequestReconciliation =
  | { kind: "merged"; pullRequestIds: string[] }
  | { kind: "approved_open"; pullRequestIds: string[] }
  | { kind: "unresolved"; reason: string };

const NEGATIVE_MERGE_STATES = new Set(["dirty", "conflicting", "conflict", "conflicts"]);
const CHANGES_REQUESTED = "changes_requested";

function lower(value: unknown) {
  return typeof value === "string" ? value.trim().toLowerCase() : null;
}

function isMerged(product: LinkedPullRequestProduct) {
  const metadata = product.metadata ?? {};
  return lower(product.status) === "merged" || lower(metadata.state) === "merged" || metadata.merged === true;
}

function isClosedUnmerged(product: LinkedPullRequestProduct) {
  const metadata = product.metadata ?? {};
  return !isMerged(product) && (lower(product.status) === "closed" || lower(metadata.state) === "closed");
}

/** Why an open PR cannot be handed on, or null when nothing persisted argues against it. */
function openPullRequestBlocker(product: LinkedPullRequestProduct): string | null {
  const metadata = product.metadata ?? {};
  if (lower(product.status) === "draft" || lower(metadata.state) === "draft" || metadata.draft === true) {
    return "a linked pull request is still a draft";
  }
  if (lower(product.status) === CHANGES_REQUESTED || lower(product.reviewState) === CHANGES_REQUESTED
    || lower(metadata.reviewDecision) === CHANGES_REQUESTED) {
    return "a linked pull request has changes requested";
  }
  if (metadata.mergeable === false || lower(metadata.mergeable) === "conflicting"
    || NEGATIVE_MERGE_STATES.has(lower(metadata.mergeableState) ?? "")
    || NEGATIVE_MERGE_STATES.has(lower(metadata.mergeStateStatus) ?? "")) {
    return "a linked pull request has merge conflicts";
  }
  const approval = lower(metadata.approval);
  if (approval && ["failure", "failed", "error", "rejected"].includes(approval)) {
    return "a linked pull request's approval check failed";
  }
  return null;
}

/**
 * The execution policy has already approved the work: the last decision was
 * an approval that completed the cycle, and every configured stage is done.
 */
export function executionPolicyAlreadyApproved(
  policy: IssueExecutionPolicy | null,
  state: IssueExecutionState | null,
) {
  if (!policy || policy.stages.length === 0 || !state) return false;
  if (state.status !== "completed" || state.lastDecisionOutcome !== "approved") return false;
  const completed = new Set(state.completedStageIds ?? []);
  return policy.stages.every((stage) => completed.has(stage.id));
}

export function reconcileReviewPathPullRequests(input: {
  pullRequests: readonly LinkedPullRequestProduct[];
  policy: IssueExecutionPolicy | null;
  state: IssueExecutionState | null;
}): ReviewPathPullRequestReconciliation {
  const tracked = input.pullRequests.filter((product) => lower(product.status) !== "archived");
  if (tracked.length === 0) return { kind: "unresolved", reason: "no linked pull request" };
  const merged = tracked.filter(isMerged);
  const open = tracked.filter((product) => !isMerged(product) && !isClosedUnmerged(product));
  if (open.length === 0) {
    return merged.length > 0
      ? { kind: "merged", pullRequestIds: merged.map((product) => product.id) }
      : { kind: "unresolved", reason: "every linked pull request was closed without merging" };
  }
  if (!executionPolicyAlreadyApproved(input.policy, input.state)) {
    return { kind: "unresolved", reason: "a linked pull request is open and its review is not approved" };
  }
  for (const product of open) {
    const blocker = openPullRequestBlocker(product);
    if (blocker) return { kind: "unresolved", reason: blocker };
  }
  return { kind: "approved_open", pullRequestIds: open.map((product) => product.id) };
}
