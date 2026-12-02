import { describe, expect, it } from "vitest";
import {
  buildApprovalPullRequests,
  collectKnownPullRequestRepositories,
  extractPullRequestRefsFromText,
  parseGitHubRepository,
  toPullRequestLiveState,
} from "../services/execution-stage-approvals.js";

const REVIEWED_SHA = "0479cab1d2e3f4a5b6c7d8e9f001122334455667";

function ref(pr: { repository: string | null; number: number | null }) {
  return `${pr.repository}#${pr.number}`;
}

describe("approval pull request extraction", () => {
  it("parses GitHub remotes into owner/repo", () => {
    expect(parseGitHubRepository("https://github.com/ApplyInnovations/infrastructure.git")).toBe(
      "applyinnovations/infrastructure",
    );
    expect(parseGitHubRepository("git@github.com:acme/app.git")).toBe("acme/app");
    expect(parseGitHubRepository("https://gitlab.com/acme/app")).toBeNull();
    expect(parseGitHubRepository(null)).toBeNull();
  });

  it("extracts full URLs and shorthand refs in text order", () => {
    const prs = extractPullRequestRefsFromText(
      "Change (infrastructure#291) supersedes acme/other#4; see https://github.com/acme/app/pull/9.",
      { knownRepositories: ["applyinnovations/infrastructure"], defaultOwners: [] },
    );
    expect(prs.map(ref)).toEqual([
      "applyinnovations/infrastructure#291",
      "acme/other#4",
      "acme/app#9",
    ]);
    expect(prs[0]!.url).toBe("https://github.com/applyinnovations/infrastructure/pull/291");
  });

  it("resolves bare repo refs against a single project owner and skips ambiguous ones", () => {
    expect(
      extractPullRequestRefsFromText("Fixes deployments#12", {
        knownRepositories: [],
        defaultOwners: ["applyinnovations"],
      }).map(ref),
    ).toEqual(["applyinnovations/deployments#12"]);
    expect(
      extractPullRequestRefsFromText("Fixes deployments#12", {
        knownRepositories: [],
        defaultOwners: ["a", "b"],
      }),
    ).toEqual([]);
    expect(
      extractPullRequestRefsFromText("Fixes app#12", {
        knownRepositories: ["a/app", "b/app"],
        defaultOwners: [],
      }),
    ).toEqual([]);
    // A known-ambiguous name must not fall back to the single default owner.
    expect(
      extractPullRequestRefsFromText("Change (infrastructure#291)", {
        knownRepositories: ["applyinnovations/infrastructure", "other/infrastructure"],
        defaultOwners: ["applyinnovations"],
      }),
    ).toEqual([]);
  });

  it("does not treat URL fragments as shorthand refs", () => {
    const prs = extractPullRequestRefsFromText(
      "https://github.com/acme/app/pull/9#issuecomment-1 and https://example.com/x#3",
      { knownRepositories: ["acme/app"], defaultOwners: ["acme"] },
    );
    expect(prs.map(ref)).toEqual(["acme/app#9"]);
  });
});

describe("buildApprovalPullRequests", () => {
  // APP-1974: description mentions #289/#290 as background; a comment posts
  // the full #291 URL; the review cites `infrastructure#291` at 0479cab.
  const description = [
    "Follow-up to https://github.com/applyinnovations/infrastructure/pull/290",
    "and https://github.com/applyinnovations/infrastructure/pull/289.",
  ].join("\n");
  const comment = "PR opened: https://github.com/applyinnovations/infrastructure/pull/291";
  const reviewBody = [
    "### Board Approval Brief",
    "- **Change (infrastructure#291):** tighten egress.",
    "",
    `Reviewed-SHA: ${REVIEWED_SHA}`,
  ].join("\n");

  function sources(overrides: Partial<Parameters<typeof buildApprovalPullRequests>[0]> = {}) {
    const knownRepositories = collectKnownPullRequestRepositories({
      texts: [reviewBody, comment, description],
      workProductUrls: [],
    });
    return {
      reviewBody,
      workProducts: [],
      commentBodies: [comment],
      description,
      reviewedSha: REVIEWED_SHA,
      refContext: { knownRepositories, defaultOwners: [] },
      ...overrides,
    };
  }

  it("puts the reviewed PR first and keeps description PRs as related (APP-1974)", () => {
    const prs = buildApprovalPullRequests(sources());
    expect(prs.map(ref)).toEqual([
      "applyinnovations/infrastructure#291",
      "applyinnovations/infrastructure#290",
      "applyinnovations/infrastructure#289",
    ]);
    expect(prs[0]!.url).toBe("https://github.com/applyinnovations/infrastructure/pull/291");
  });

  it("keeps the target PR from a comment even when the review cites no PR", () => {
    const prs = buildApprovalPullRequests(sources({ reviewBody: `Reviewed-SHA: ${REVIEWED_SHA}` }));
    expect(prs.map(ref)[0]).toBe("applyinnovations/infrastructure#291");
    expect(prs).toHaveLength(3);
  });

  it("forces the PR whose live head equals the Reviewed-SHA to be first", () => {
    const live = toPullRequestLiveState({
      statusKey: "open",
      data: { headSha: REVIEWED_SHA },
      lastResolvedAt: null,
    });
    const prs = buildApprovalPullRequests(
      sources({
        reviewBody: `Approved after #290 discussion: https://github.com/applyinnovations/infrastructure/pull/290\nReviewed-SHA: ${REVIEWED_SHA.slice(0, 7)}`,
        reviewedSha: REVIEWED_SHA.slice(0, 7),
        liveByExternalId: new Map([["applyinnovations/infrastructure#pull/291", live]]),
      }),
    );
    expect(prs.map(ref)[0]).toBe("applyinnovations/infrastructure#291");
    expect(prs[0]!.live?.headSha).toBe(REVIEWED_SHA);
  });

  it("keeps tracked work-product status for a PR the review also cites", () => {
    const prs = buildApprovalPullRequests(
      sources({
        workProducts: [
          {
            title: "Tighten egress",
            url: "https://github.com/applyinnovations/infrastructure/pull/291",
            status: "open",
            reviewState: "approved",
          },
        ],
      }),
    );
    expect(prs[0]).toMatchObject({ title: "Tighten egress", status: "open", number: 291 });
    expect(prs).toHaveLength(3);
  });
});
