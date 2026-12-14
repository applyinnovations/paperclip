import { describe, expect, it } from "vitest";
import type { Approval, IssueExecutionStageApprovalPullRequest } from "@paperclipai/shared";
import {
  buildApprovalListEntry,
  compareApprovalEntries,
  deriveApprovalHeadline,
  filterApprovalEntriesExceptReadiness,
  findExecutionStageApprovalByIdentifier,
  getApprovalReadiness,
  getPullRequestCiState,
  isIssueIdentifierRef,
  PR_CI_UNKNOWN_REASON,
  PR_NO_CI_REASON,
  PR_REVIEWS_REQUIRED_REASON,
  PR_BLOCK_UNVERIFIED_REASON,
  PR_HEAD_CHECKS_STALE_REASON,
  parseApprovalListPreferences,
  parseReviewWrapperTitle,
  reviewedCommitUrl,
  selectTargetPullRequest,
  splitApprovalBrief,
  DEFAULT_APPROVAL_LIST_PREFERENCES,
} from "./approval-board";

function pr(number: number, over: Record<string, unknown> = {}): IssueExecutionStageApprovalPullRequest {
  return {
    title: `acme/app#${number}`,
    url: `https://github.com/acme/app/pull/${number}`,
    repository: "acme/app",
    number,
    status: null,
    reviewState: null,
    ...over,
  } as IssueExecutionStageApprovalPullRequest;
}

function stage(over: Record<string, unknown> = {}, approvalOver: Partial<Approval> = {}): Approval {
  return {
    id: `issue-stage:${(over.issueId as string) ?? "issue-1"}:stage-1`,
    companyId: "c1",
    type: "issue_execution_stage",
    requestedByAgentId: null,
    requestedByUserId: null,
    status: "pending",
    payload: {
      issueId: "issue-1",
      identifier: "APP-1",
      title: "Ship it",
      description: null,
      priority: "medium",
      issueStatus: "in_review",
      projectId: "p1",
      projectName: "Core",
      stageId: "stage-1",
      stageType: "approval",
      stageIndex: 0,
      totalStages: 1,
      participantUserId: "u1",
      canRequestChanges: true,
      returnAssignee: null,
      requestedBy: null,
      latestReview: null,
      pullRequests: [],
      nextStepSummary: "",
      ...over,
    },
    decisionNote: null,
    decidedByUserId: null,
    decidedAt: null,
    createdAt: new Date("2026-11-30T00:00:00Z"),
    updatedAt: new Date("2026-11-30T00:00:00Z"),
    ...approvalOver,
  };
}

describe("splitApprovalBrief", () => {
  it("splits at the --- divider and drops the Board Approval Brief heading", () => {
    const parts = splitApprovalBrief(
      ["### Board Approval Brief", "- What: thing", "", "---", "Reviewed-SHA: abc1234", "harness notes"].join("\n"),
    );
    expect(parts).toEqual({ brief: "- What: thing", audit: "Reviewed-SHA: abc1234\nharness notes" });
  });

  it("splits legacy briefs at Reviewed-SHA when there is no divider", () => {
    const parts = splitApprovalBrief("Summary line\n\nReviewed-SHA: abc1234\nAPP-12 cross-ref");
    expect(parts).toEqual({ brief: "Summary line", audit: "Reviewed-SHA: abc1234\nAPP-12 cross-ref" });
  });

  it("ignores dividers inside code fences and returns no audit when nothing to hide", () => {
    const md = "Intro\n```\n---\n```\nmore";
    expect(splitApprovalBrief(md)).toEqual({ brief: md, audit: null });
  });

  it("splits legacy trailing test notes and cross-references without a marker", () => {
    const parts = splitApprovalBrief(
      [
        "- **What this changes:** Adds the Approvals nav row.",
        "- **Why it's needed:** Board needs one-click access.",
        "- **Production impact:** UI only.",
        "- **Risks & checks:** Low.",
        "Tests: 42 passed.",
        "",
        "Related: APP-123",
      ].join("\n"),
    );
    expect(parts?.brief).toBe(
      [
        "- **What this changes:** Adds the Approvals nav row.",
        "- **Why it's needed:** Board needs one-click access.",
        "- **Production impact:** UI only.",
        "- **Risks & checks:** Low.",
      ].join("\n"),
    );
    expect(parts?.audit).toBe("Tests: 42 passed.\n\nRelated: APP-123");
  });

  it("moves trailing labelled audit blocks and bare cross-reference lines", () => {
    const parts = splitApprovalBrief(
      [
        "Ships the approvals toolbar.",
        "",
        "**Verification:**",
        "- vitest: 2808 passed",
        "- typecheck clean",
        "",
        "See APP-1154 and APP-1200.",
        "APP-984",
      ].join("\n"),
    );
    expect(parts?.brief).toBe("Ships the approvals toolbar.");
    expect(parts?.audit).toContain("vitest: 2808 passed");
    expect(parts?.audit).toContain("APP-984");
  });

  it("preserves legitimate brief prose that mentions tickets or tests mid-sentence", () => {
    const text = [
      "- **What this changes:** Replaces the APP-900 inline card with a link.",
      "- **Risks & checks:** All tests pass; no migrations.",
    ].join("\n");
    expect(splitApprovalBrief(text)).toEqual({ brief: text, audit: null });
    // A brief that is only audit-looking lines is never emptied.
    expect(splitApprovalBrief("Tests: 42 passed.")).toEqual({ brief: "Tests: 42 passed.", audit: null });
  });

  it("returns null for empty input", () => {
    expect(splitApprovalBrief("  ")).toBeNull();
    expect(splitApprovalBrief(null)).toBeNull();
  });
});

describe("headline + target PR", () => {
  it("parses review wrapper titles", () => {
    expect(parseReviewWrapperTitle("Review acme/app#7 @ abc1234 (fresh review for APP-9)")).toEqual({
      repository: "acme/app",
      number: 7,
      note: "fresh review for APP-9",
    });
    expect(parseReviewWrapperTitle("Add review button")).toBeNull();
  });

  it("uses the wrapper's PR as target and its real title as headline", () => {
    const payload = {
      title: "Review acme/app#7 @ abc1234 (fresh review for APP-9)",
      pullRequests: [pr(3, { status: "active" }), pr(7, { title: "Faster sync" })],
    };
    const { target, related } = selectTargetPullRequest(payload as never);
    expect(target?.number).toBe(7);
    expect(related.map((p) => p.number)).toEqual([3]);
    expect(deriveApprovalHeadline(payload as never)).toEqual({ headline: "Faster sync", isWrapper: true });
  });

  it("keeps the server's target-first order instead of preferring tracked PRs", () => {
    const payload = { title: "Tighten egress", pullRequests: [pr(291), pr(290, { status: "open" })] };
    expect(selectTargetPullRequest(payload as never).target?.number).toBe(291);
  });

  it("prefers the PR whose live head matches the Reviewed-SHA", () => {
    const sha = "0479cab1d2e3f4a5b6c7d8e9f001122334455667";
    const payload = {
      title: "Tighten egress",
      pullRequests: [pr(290), pr(291, { live: { headSha: sha } })],
      latestReview: { reviewedSha: sha.slice(0, 7) },
    };
    const { target, related } = selectTargetPullRequest(payload as never);
    expect(target?.number).toBe(291);
    expect(related.map((p) => p.number)).toEqual([290]);
  });

  it("links the reviewed commit inside the target PR, else the repository", () => {
    const sha = "0479cab1d2e3f4a5b6c7d8e9f001122334455667";
    expect(reviewedCommitUrl(pr(291), sha)).toBe(`https://github.com/acme/app/pull/291/commits/${sha}`);
    expect(reviewedCommitUrl({ url: "https://example.com/x", repository: "acme/app" }, sha)).toBe(
      `https://github.com/acme/app/commit/${sha}`,
    );
    expect(reviewedCommitUrl(null, sha)).toBeNull();
    expect(reviewedCommitUrl(pr(291), "not-a-sha")).toBeNull();
  });

  it("falls back to a concise subject when the PR title is just its ref", () => {
    const payload = { title: "Review acme/app#7 @ abc1234", pullRequests: [pr(7)] };
    expect(deriveApprovalHeadline(payload as never).headline).toBe("Review acme/app#7");
  });

  it("keeps ordinary issue titles", () => {
    expect(deriveApprovalHeadline({ title: "Ship it", pullRequests: [] } as never)).toEqual({
      headline: "Ship it",
      isWrapper: false,
    });
  });
});

const GREEN = { state: "open", mergeable: true, mergeableState: "clean", additions: 10, deletions: 2, changedFiles: 3, lastResolvedAt: null };
/** Ruleset: test-affected + fork-guard + required `approval` gate. */
const GATED_CHECKS = {
  headSha: "abc",
  state: "passing" as const,
  passed: 2,
  failed: 0,
  pending: 0,
  failedNames: [] as string[],
  pendingNames: [] as string[],
  requiredContexts: ["ci / test", "ci / lint"],
  requiredApprovingReviewCount: 0,
  approvalGate: "failure" as const,
  approvalGateRequired: true,
};
/** Green CI + mergeable, aggregate `blocked` only because the approval gate is outstanding. */
const GATED = { ...GREEN, mergeableState: "blocked", checks: GATED_CHECKS };

describe("readiness", () => {
  it("treats non-PR approvals and open PRs with green CI as ready", () => {
    expect(getApprovalReadiness(stage()).readiness).toBe("ready");
    expect(
      getApprovalReadiness(stage({ pullRequests: [pr(1, { status: "active", live: GREEN })] })).readiness,
    ).toBe("ready");
    expect(
      getApprovalReadiness(
        stage({ pullRequests: [pr(1, { status: "active", live: { ...GREEN, mergeableState: "has_hooks" } })] }),
      ).readiness,
    ).toBe("ready");
  });

  it("marks merged / closed target PRs as blocked leftovers", () => {
    const merged = getApprovalReadiness(stage({ pullRequests: [pr(1, { status: "merged" })] }));
    expect(merged).toEqual({ readiness: "blocked", reason: "PR already merged", prResolved: true });
    expect(getApprovalReadiness(stage({ pullRequests: [pr(1, { status: "draft" })] })).prResolved).toBe(false);
    // Live provider state wins over a stale work-product status.
    expect(
      getApprovalReadiness(stage({ pullRequests: [pr(1, { status: "active", live: { ...GREEN, state: "merged" } })] })),
    ).toEqual({ readiness: "blocked", reason: "PR already merged", prResolved: true });
  });

  it("classifies unknown, missing, pending/failing CI and conflicts as blocked", () => {
    const reason = (p: ReturnType<typeof pr>) => getApprovalReadiness(stage({ pullRequests: [p] }));
    expect(reason(pr(1, { status: "active" }))).toEqual({
      readiness: "blocked",
      reason: PR_CI_UNKNOWN_REASON,
      prResolved: false,
    });
    expect(reason(pr(1, { status: null })).readiness).toBe("blocked");
    expect(reason(pr(1, { status: "active", live: { ...GREEN, mergeable: null, mergeableState: "unknown" } })).reason).toBe(
      PR_CI_UNKNOWN_REASON,
    );
    expect(reason(pr(1, { status: "active", live: { ...GREEN, mergeableState: null } })).reason).toBe(
      PR_CI_UNKNOWN_REASON,
    );
    // Legacy snapshots without current-head checks: blocked/unstable may be the
    // approval gate or real CI, so they stay unknown (blocked), not "failing".
    expect(reason(pr(1, { status: "active", live: { ...GREEN, mergeableState: "unstable" } })).reason).toBe(
      PR_CI_UNKNOWN_REASON,
    );
    expect(reason(pr(1, { status: "active", live: { ...GREEN, mergeableState: "blocked" } })).reason).toBe(
      PR_CI_UNKNOWN_REASON,
    );
    expect(reason(pr(1, { status: "active", live: { ...GREEN, mergeable: false, mergeableState: "dirty" } })).reason).toBe(
      "PR has merge conflicts",
    );
    expect(reason(pr(1, { status: "active", live: { ...GREEN, mergeable: false } })).reason).toBe(
      "PR has merge conflicts",
    );
  });

  it("keeps a PR blocked only by the outstanding approval gate in Ready", () => {
    const ready = (live: Record<string, unknown>) =>
      getApprovalReadiness(stage({ pullRequests: [pr(1, { status: "active", live: live as never })] }));
    expect(ready(GATED)).toEqual({ readiness: "ready", reason: null, prResolved: false });
    expect(ready({ ...GATED, checks: { ...GATED_CHECKS, approvalGate: "pending" } }).readiness).toBe("ready");
    expect(ready({ ...GATED, checks: { ...GATED_CHECKS, approvalGate: "missing" } }).readiness).toBe("ready");
    // Non-required gate failing surfaces as `unstable`.
    expect(
      ready({ ...GATED, mergeableState: "unstable", checks: { ...GATED_CHECKS, approvalGateRequired: false } }).readiness,
    ).toBe("ready");
  });

  it("never lets a previous head's green checks vouch for a newly pushed head", () => {
    const info = (live: Record<string, unknown>) =>
      getApprovalReadiness(stage({ pullRequests: [pr(1, { status: "active", live: live as never })] }));
    // As projected by the server after a push: old head's checks/mergeability dropped.
    const pushed = { ...GATED, headSha: "def", headChecksStale: true, checks: null, mergeable: null, mergeableState: null };
    expect(info(pushed)).toEqual({ readiness: "blocked", reason: PR_HEAD_CHECKS_STALE_REASON, prResolved: false });
    expect(getPullRequestCiState(pr(1, { live: pushed as never }))).toBe("unknown");
    // Even if stale green data leaks through, neither the gate exception nor
    // the legacy clean-state fallback may restore Ready.
    expect(info({ ...GATED, headSha: "def", headChecksStale: true }).readiness).toBe("blocked");
    expect(info({ ...GREEN, headSha: "def", headChecksStale: true }).readiness).toBe("blocked");
    expect(getPullRequestCiState(pr(1, { live: { ...GREEN, headChecksStale: true } as never }))).toBe("unknown");
    // Once head B's own checks are captured, readiness follows them again.
    expect(info({ ...GATED, headSha: "abc", headChecksStale: false }).readiness).toBe("ready");
  });

  it("keeps genuine failures blocked even when GitHub only reports aggregate blocked", () => {
    const reason = (live: Record<string, unknown>) =>
      getApprovalReadiness(stage({ pullRequests: [pr(1, { status: "active", live: live as never })] })).reason;
    expect(
      reason({
        ...GATED,
        checks: { ...GATED_CHECKS, state: "failing", passed: 1, failed: 1, failedNames: ["ci / test"] },
      }),
    ).toBe("PR checks failing: ci / test");
    expect(
      reason({ ...GATED, checks: { ...GATED_CHECKS, state: "pending", pending: 1, pendingNames: ["ci / lint"] } }),
    ).toBe("PR checks pending: ci / lint");
    expect(reason({ ...GATED, checks: { ...GATED_CHECKS, state: "none", passed: 0 } })).toBe(PR_NO_CI_REASON);
    // Gate already approved, yet still blocked: something else is outstanding.
    expect(reason({ ...GATED, checks: { ...GATED_CHECKS, approvalGate: "success" } })).toBe(
      "PR blocked by required checks or reviews",
    );
    // Required reviews or unreadable branch rules: blocked could be more than the gate.
    expect(reason({ ...GATED, checks: { ...GATED_CHECKS, requiredApprovingReviewCount: 1 } })).toBe(
      PR_REVIEWS_REQUIRED_REASON,
    );
    expect(reason({ ...GATED, checks: { ...GATED_CHECKS, requiredContexts: null, approvalGateRequired: false } })).toBe(
      PR_BLOCK_UNVERIFIED_REASON,
    );
    // Repo without the gate as a required check: blocked is not explained by it.
    expect(reason({ ...GATED, checks: { ...GATED_CHECKS, approvalGate: null, approvalGateRequired: false } })).toBe(
      "PR blocked by required checks or reviews",
    );
    expect(reason({ ...GATED, mergeableState: "behind" })).toBe("PR branch is behind base");
    expect(reason({ ...GATED, mergeable: false, mergeableState: "dirty" })).toBe("PR has merge conflicts");
  });

  it("summarises the target PR CI state for the pill without counting the approval gate", () => {
    expect(getPullRequestCiState(pr(1))).toBe("unknown");
    expect(getPullRequestCiState(pr(1, { live: GREEN }))).toBe("passing");
    expect(getPullRequestCiState(pr(1, { live: { ...GREEN, mergeableState: "unstable" } }))).toBe("unknown");
    expect(getPullRequestCiState(pr(1, { live: GATED }))).toBe("passing");
    expect(getPullRequestCiState(pr(1, { live: { ...GATED, checks: { ...GATED_CHECKS, state: "failing" } } }))).toBe(
      "failing",
    );
    expect(getPullRequestCiState(pr(1, { live: { ...GATED, checks: { ...GATED_CHECKS, state: "pending" } } }))).toBe(
      "pending",
    );
    expect(getPullRequestCiState(pr(1, { live: { ...GATED, checks: { ...GATED_CHECKS, state: "none" } } }))).toBe(
      "missing",
    );
    expect(getPullRequestCiState(pr(1, { live: { ...GREEN, mergeable: false, mergeableState: "dirty" } }))).toBe(
      "conflicted",
    );
  });
});

describe("sort / filter / preferences", () => {
  const a = buildApprovalListEntry(
    stage({ issueId: "a", identifier: "APP-1", priority: "low" }, { createdAt: new Date("2026-11-01T00:00:00Z") }),
  );
  const b = buildApprovalListEntry(
    stage(
      { issueId: "b", identifier: "APP-2", priority: "critical", projectId: "p2", projectName: "Alpha", pullRequests: [pr(160)] },
      { createdAt: new Date("2026-11-20T00:00:00Z") },
    ),
  );
  const c = buildApprovalListEntry(
    stage({ issueId: "c", identifier: "APP-3", priority: "critical" }, { createdAt: new Date("2026-11-10T00:00:00Z") }),
  );
  const ids = (list: typeof a[]) => list.map((e) => (e.approval.payload as { issueId: string }).issueId);

  it("sorts by priority then waiting time, waiting, newest and project", () => {
    expect(ids([a, b, c].sort(compareApprovalEntries("priority")))).toEqual(["c", "b", "a"]);
    expect(ids([a, b, c].sort(compareApprovalEntries("waiting")))).toEqual(["a", "c", "b"]);
    expect(ids([a, b, c].sort(compareApprovalEntries("newest")))).toEqual(["b", "c", "a"]);
    expect(ids([a, b, c].sort(compareApprovalEntries("project")))).toEqual(["b", "c", "a"]);
  });

  it("uses linkedIssuePriority on regular approvals and orders unlinked strictly after low (APP-5527)", () => {
    const regular = (id: string, linkedIssuePriority: Approval["linkedIssuePriority"], createdAt: string): Approval => ({
      id,
      companyId: "c1",
      type: "approve_ceo_strategy",
      requestedByAgentId: null,
      requestedByUserId: null,
      status: "pending",
      payload: { title: id },
      decisionNote: null,
      decidedByUserId: null,
      decidedAt: null,
      createdAt: new Date(createdAt),
      updatedAt: new Date(createdAt),
      linkedIssuePriority,
    });
    const entries = [
      buildApprovalListEntry(regular("unlinked-oldest", null, "2026-10-01T00:00:00Z")),
      buildApprovalListEntry(regular("low-old", "low", "2026-10-05T00:00:00Z")),
      buildApprovalListEntry(stage({ issueId: "stage-med", priority: "medium" }, { id: "stage-med", createdAt: new Date("2026-10-10T00:00:00Z") })),
      buildApprovalListEntry(regular("high-new", "high", "2026-10-15T00:00:00Z")),
      buildApprovalListEntry(regular("critical-newest", "critical", "2026-10-20T00:00:00Z")),
    ];
    expect(entries.sort(compareApprovalEntries("priority")).map((e) => e.approval.id)).toEqual([
      "critical-newest",
      "high-new",
      "stage-med",
      "low-old",
      "unlinked-oldest",
    ]);
    // Regular approvals linked to critical issues match the priority filter.
    expect(
      filterApprovalEntriesExceptReadiness(entries, { priority: "critical", project: "all", type: "all", search: "" }).map(
        (e) => e.approval.id,
      ),
    ).toEqual(["critical-newest"]);
  });

  it("filters by priority, project, type and search terms", () => {
    const base = { priority: "all", project: "all", type: "all", search: "" } as const;
    expect(ids(filterApprovalEntriesExceptReadiness([a, b, c], { ...base, priority: "critical" }))).toEqual(["b", "c"]);
    expect(ids(filterApprovalEntriesExceptReadiness([a, b, c], { ...base, project: "p2" }))).toEqual(["b"]);
    expect(ids(filterApprovalEntriesExceptReadiness([a, b, c], { ...base, type: "governance" }))).toEqual([]);
    expect(ids(filterApprovalEntriesExceptReadiness([a, b, c], { ...base, search: "#160" }))).toEqual(["b"]);
    expect(ids(filterApprovalEntriesExceptReadiness([a, b, c], { ...base, search: "app-3" }))).toEqual(["c"]);
  });

  it("parses stored preferences defensively", () => {
    expect(parseApprovalListPreferences(null)).toEqual(DEFAULT_APPROVAL_LIST_PREFERENCES);
    expect(parseApprovalListPreferences("not json")).toEqual(DEFAULT_APPROVAL_LIST_PREFERENCES);
    expect(parseApprovalListPreferences('{"sort":"newest","readiness":"bogus","project":"p1"}')).toEqual({
      ...DEFAULT_APPROVAL_LIST_PREFERENCES,
      sort: "newest",
      project: "p1",
    });
  });
});

describe("identifier deep links", () => {
  it("recognises issue identifiers but not approval ids", () => {
    expect(isIssueIdentifierRef("APP-1154")).toBe(true);
    expect(isIssueIdentifierRef("issue-stage:a:b")).toBe(false);
    expect(isIssueIdentifierRef("11111111-1111-4111-8111-111111111111")).toBe(false);
  });

  it("prefers the pending stage approval for an identifier", () => {
    const resolved = stage({ identifier: "APP-5" }, { id: "old", status: "approved" });
    const pending = stage({ identifier: "APP-5" }, { id: "new" });
    expect(findExecutionStageApprovalByIdentifier([resolved, pending], "app-5")?.id).toBe("new");
    expect(findExecutionStageApprovalByIdentifier([resolved], "APP-5")?.id).toBe("old");
    expect(findExecutionStageApprovalByIdentifier([pending], "APP-6")).toBeNull();
  });
});
