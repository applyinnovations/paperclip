import { describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";

import type { HostServices } from "../src/host-client-factory.js";
import {
  CapabilityDeniedError,
  createHostClientHandlers,
  InvocationScopeDeniedError,
} from "../src/host-client-factory.js";
import { createTestHarness } from "../src/testing.js";
import type { PaperclipPluginManifestV1, PluginIssueExecutionDecision } from "../src/types.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";

function manifest(capabilities: PaperclipPluginManifestV1["capabilities"]): PaperclipPluginManifestV1 {
  return {
    id: "paperclip.test-execution-decisions",
    apiVersion: 1,
    version: "1.0.0",
    displayName: "Execution Decisions",
    description: "Test plugin",
    author: "Paperclip",
    categories: ["automation"],
    capabilities,
    entrypoints: { worker: "./worker.js" },
  };
}

function issue(id: string, companyId: string): Issue {
  return { id, companyId, title: id, identifier: id.toUpperCase(), status: "in_review" } as Issue;
}

function decision(
  input: Partial<PluginIssueExecutionDecision> & Pick<PluginIssueExecutionDecision, "decisionId" | "createdAt" | "body">,
): Omit<PluginIssueExecutionDecision, "reviewedSha" | "reviewedShas" | "reviewedShaSource" | "reviewedShaAttestedAt"> & {
  reviewedSha?: string | null;
} {
  const { reviewedSha: _omitted, ...rest } = {
    issueId: "issue-1",
    issueIdentifier: "ISSUE-1",
    stageId: "stage-1",
    stageType: "review" as const,
    outcome: "approved" as const,
    actorAgentId: "reviewer-1",
    actorUserId: null,
    ...input,
  };
  return "reviewedSha" in input ? { ...rest, reviewedSha: input.reviewedSha } : rest;
}

describe("ctx.issues.listExecutionDecisions in the test harness", () => {
  it("returns seeded decisions oldest first and derives reviewedSha from the body", async () => {
    const harness = createTestHarness({ manifest: manifest(["issues.read"]) });
    harness.seed({
      issues: [issue("issue-1", "company-1")],
      issueExecutionDecisions: [
        decision({ decisionId: "d2", createdAt: "2026-11-02T00:00:00.000Z", body: `LGTM\nReviewed-SHA: ${SHA}` }),
        decision({
          decisionId: "d1",
          createdAt: "2026-11-01T00:00:00.000Z",
          outcome: "changes_requested",
          body: "Needs tests",
        }),
      ],
    });

    const decisions = await harness.ctx.issues.listExecutionDecisions("issue-1", "company-1");
    expect(decisions.map((row) => [row.decisionId, row.outcome, row.reviewedSha, row.reviewedShaSource])).toEqual([
      ["d1", "changes_requested", null, null],
      ["d2", "approved", SHA, "body"],
    ]);
  });

  it("derives reviewedShas from every Reviewed-SHA line, or the one attested SHA", async () => {
    const other = "fedcba9876543210fedcba9876543210fedcba98";
    const harness = createTestHarness({ manifest: manifest(["issues.read"]) });
    harness.seed({
      issues: [issue("issue-1", "company-1")],
      issueExecutionDecisions: [
        decision({ decisionId: "d1", createdAt: "2026-11-01T00:00:00.000Z", body: `Both.\nReviewed-SHA: ${other}\nReviewed-SHA: ${SHA}` }),
        decision({ decisionId: "d2", createdAt: "2026-11-02T00:00:00.000Z", body: "no trailer", reviewedSha: other }),
        decision({ decisionId: "d3", createdAt: "2026-11-03T00:00:00.000Z", body: "no trailer" }),
      ],
    });
    const rows = await harness.ctx.issues.listExecutionDecisions("issue-1", "company-1");
    expect(rows.map((row) => [row.decisionId, row.reviewedSha, row.reviewedShas])).toEqual([
      ["d1", SHA, [other, SHA]],
      ["d2", other, [other]],
      ["d3", null, []],
    ]);
  });

  it("keeps an explicitly seeded reviewedSha", async () => {
    const harness = createTestHarness({ manifest: manifest(["issues.read"]) });
    harness.seed({
      issues: [issue("issue-1", "company-1")],
      issueExecutionDecisions: [
        decision({ decisionId: "d1", createdAt: "2026-11-01T00:00:00.000Z", body: "no trailer", reviewedSha: SHA }),
      ],
    });
    const [row] = await harness.ctx.issues.listExecutionDecisions("issue-1", "company-1");
    expect(row?.reviewedSha).toBe(SHA);
    // A seeded SHA the body does not name reads as an attestation.
    expect(row?.reviewedShaSource).toBe("attestation");
  });

  it("returns nothing for another company's issue", async () => {
    const harness = createTestHarness({ manifest: manifest(["issues.read"]) });
    harness.seed({
      issues: [issue("issue-1", "company-1")],
      issueExecutionDecisions: [decision({ decisionId: "d1", createdAt: "2026-11-01T00:00:00.000Z", body: "ok" })],
    });
    await expect(harness.ctx.issues.listExecutionDecisions("issue-1", "company-2")).resolves.toEqual([]);
  });

  it("requires the issues.read capability", async () => {
    const harness = createTestHarness({ manifest: manifest([]) });
    await expect(harness.ctx.issues.listExecutionDecisions("issue-1", "company-1")).rejects.toThrow(/issues\.read/);
  });
});

describe("issues.listExecutionDecisions host handler", () => {
  it("is gated on issues.read and the invocation company", async () => {
    const listExecutionDecisions = vi.fn(async () => []);
    const services = { issues: { listExecutionDecisions } } as unknown as HostServices;

    const denied = createHostClientHandlers({ pluginId: "paperclip.test", capabilities: [], services });
    await expect(
      denied["issues.listExecutionDecisions"]({ issueId: "issue-1", companyId: "company-1" }),
    ).rejects.toBeInstanceOf(CapabilityDeniedError);

    const handlers = createHostClientHandlers({ pluginId: "paperclip.test", capabilities: ["issues.read"], services });
    await expect(
      handlers["issues.listExecutionDecisions"](
        { issueId: "issue-1", companyId: "company-2" },
        { invocationScope: { companyId: "company-1" } },
      ),
    ).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    expect(listExecutionDecisions).not.toHaveBeenCalled();

    await expect(
      handlers["issues.listExecutionDecisions"](
        { issueId: "issue-1", companyId: "company-1" },
        { invocationScope: { companyId: "company-1" } },
      ),
    ).resolves.toEqual([]);
    expect(listExecutionDecisions).toHaveBeenCalledWith({ issueId: "issue-1", companyId: "company-1" });
  });
});

describe("issues.enterReviewStage", () => {
  const input = { issueId: "issue-1", companyId: "company-1", metadata: { headSha: SHA } };
  const record = issue(input.issueId, input.companyId);
  const result = { outcome: "already_in_review" as const, issue: record };

  it("requires both capabilities and enforces invocation scope before dispatch", async () => {
    const enterReviewStage = vi.fn(async () => result);
    const services = { issues: { enterReviewStage } } as unknown as HostServices;
    const handler = (capabilities: PaperclipPluginManifestV1["capabilities"]) =>
      createHostClientHandlers({ pluginId: "paperclip.test", capabilities, services })["issues.enterReviewStage"];
    await expect(handler(["issues.update"])(input)).rejects.toBeInstanceOf(CapabilityDeniedError);
    await expect(handler(["issues.wakeup"])(input)).rejects.toBeInstanceOf(CapabilityDeniedError);
    const allowed = handler(["issues.update", "issues.wakeup"]);
    await expect(allowed(input, { invocationScope: { companyId: "foreign" } })).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    expect(enterReviewStage).not.toHaveBeenCalled();
    await expect(allowed(input, { invocationScope: { companyId: input.companyId } })).resolves.toEqual(result);
    expect(enterReviewStage).toHaveBeenCalledWith(input);
  });

  it("checks the seed's company before calling a harness override", async () => {
    const enterReviewStage = vi.fn(async () => result);
    const harness = createTestHarness({ manifest: manifest(["issues.update", "issues.wakeup"]), enterReviewStage });
    harness.seed({ issues: [record] });
    await expect(harness.ctx.issues.enterReviewStage({ ...input, companyId: "other" })).rejects.toThrow(/not found/);
    expect(enterReviewStage).not.toHaveBeenCalled();
    await expect(harness.ctx.issues.enterReviewStage(input)).resolves.toEqual(result);
    expect(enterReviewStage).toHaveBeenCalledWith(input);
  });
});
