import { describe, expect, it } from "vitest";
import type { Approval } from "@paperclipai/shared";
import {
  buildApprovalListEntry,
  compareApprovalEntries,
  deriveApprovalHeadline,
  filterApprovalEntriesExceptReadiness,
  findExecutionStageApprovalByIdentifier,
  getApprovalReadiness,
  isIssueIdentifierRef,
  parseApprovalListPreferences,
  parseReviewWrapperTitle,
  selectTargetPullRequest,
  splitApprovalBrief,
  DEFAULT_APPROVAL_LIST_PREFERENCES,
} from "./approval-board";

function pr(number: number, over: Record<string, unknown> = {}) {
  return {
    title: `acme/app#${number}`,
    url: `https://github.com/acme/app/pull/${number}`,
    repository: "acme/app",
    number,
    status: null,
    reviewState: null,
    ...over,
  } as const;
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

describe("readiness", () => {
  it("treats non-PR and open-PR approvals as ready", () => {
    expect(getApprovalReadiness(stage()).readiness).toBe("ready");
    expect(getApprovalReadiness(stage({ pullRequests: [pr(1, { status: "active" })] })).readiness).toBe("ready");
  });

  it("marks merged / closed target PRs as blocked leftovers", () => {
    const merged = getApprovalReadiness(stage({ pullRequests: [pr(1, { status: "merged" })] }));
    expect(merged).toEqual({ readiness: "blocked", reason: "PR already merged", prResolved: true });
    expect(getApprovalReadiness(stage({ pullRequests: [pr(1, { status: "draft" })] })).prResolved).toBe(false);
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
