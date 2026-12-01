import { describe, expect, it } from "vitest";
import {
  DEFAULT_AGENT_HANDOFF_DENY_PATTERNS,
  agentHandoffDenyMessage,
  agentHandoffDenyPatternError,
  matchAgentHandoffDenyPattern,
} from "./agent-handoff-guard.js";
import { patchInstanceGeneralSettingsSchema } from "./validators/instance.js";

describe("matchAgentHandoffDenyPattern", () => {
  it.each([
    ["Comment /retest on the containers PR #55 (CI token expired while queued)", "/retest"],
    ["Please `/ok-to-test` the PR", "/ok-to-test"],
    ["Comment /test nix-flake-check on PR #12", "/test n"],
    ["Re-run the failed check on X", "Re-run the failed check"],
    ["Board: Re-run the failed image-publish-agent-runtime-antigravity check on containers be1e941", "Re-run the failed image-publish-agent-runtime-antigravity check"],
    ["rerun CI on deployments#539", "rerun CI"],
    ["Retry the PipelineRun for paperclip", "Retry the PipelineRun"],
    ["Re-trigger the publish workflow", "Re-trigger the publish workflow"],
    ["The nix check failed, please rerun it", "check failed, please rerun"],
    ["Rerequest the check suite", "Rerequest"],
  ])("blocks %j", (title, matchedText) => {
    expect(matchAgentHandoffDenyPattern({ title })).toMatchObject({ field: "title", matchedText });
  });

  it.each([
    "Apply this plan",
    "Create key X and record its Secret Manager path here",
    "Approve merge of PR #108 at 502dc0a",
    "Pair the Watch and run the device checklist from the release docs",
    "Fix the helper in src/test utilities",
    "Done: approved repair merged, release publication retriggered through the project path",
    "Checkout the release branch",
  ])("passes %j", (title) => {
    expect(matchAgentHandoffDenyPattern({ title })).toBeNull();
  });

  it("scans the description and stays within one sentence", () => {
    expect(matchAgentHandoffDenyPattern({
      title: "Rotate the webhook key",
      description: "Mint the key. Then please re-run one failed GitHub check.",
    })).toMatchObject({ field: "description", matchedText: "re-run one failed GitHub check" });
    expect(matchAgentHandoffDenyPattern({
      title: "Create key X",
      description: "If the upload fails, retry.\nThe check will pass afterwards.",
    })).toBeNull();
  });

  it("scans the whole description, so a rerun after long logs is still caught", () => {
    const logs = `${"x".repeat(20_001)}\n`;
    expect(matchAgentHandoffDenyPattern({ title: "Unblock PR", description: `${logs}Please /retest` }))
      .toMatchObject({ field: "description", matchedText: "/retest" });
    const longLogs = `${"build log line without a request.\n".repeat(300_000)}`; // ~10 MB, the body limit
    expect(matchAgentHandoffDenyPattern({ title: "Unblock PR", description: `${longLogs}Re-run the failed check on X` }))
      .toMatchObject({ field: "description", matchedText: "Re-run the failed check" });
  });

  it("passes a long legitimate hand-off", () => {
    const context = "Context: the deploy plan was reviewed and approved by the CTO.\n".repeat(2_000);
    expect(matchAgentHandoffDenyPattern({ title: "Apply this plan", description: `${context}Apply the plan in the console.` }))
      .toBeNull();
  });

  it("names the Release Manager for a release retry and the Engineer for a check", () => {
    expect(matchAgentHandoffDenyPattern({ title: "Retry release v1.4" })?.ownerRole).toBe("Release Manager");
    expect(matchAgentHandoffDenyPattern({ title: "Re-run the failed check on X" })?.ownerRole).toBe("Engineer");
  });

  it("uses the configured patterns, and an empty list matches nothing", () => {
    expect(matchAgentHandoffDenyPattern({ title: "Re-run the failed check" }, [])).toBeNull();
    expect(matchAgentHandoffDenyPattern({ title: "Kick the build" }, [String.raw`\bkick\b`])).toMatchObject({ matchedText: "Kick" });
    expect(matchAgentHandoffDenyPattern({ title: "Kick the build" }, ["(", String.raw`\bkick\b`])).not.toBeNull();
  });

  it("builds a message that names the owner, the how-to and the CTO fallback", () => {
    const match = matchAgentHandoffDenyPattern({ title: "Re-run the failed check on X" })!;
    const message = agentHandoffDenyMessage(match);
    expect(message).toContain("Engineer");
    expect(message).toContain('"Re-run a check"');
    expect(message).toContain("CTO");
  });
});

describe("agentHandoffDenyPatterns setting", () => {
  it("defaults compile", () => {
    for (const pattern of DEFAULT_AGENT_HANDOFF_DENY_PATTERNS) expect(agentHandoffDenyPatternError(pattern)).toBeNull();
  });

  it("accepts a list, an empty list and null, and rejects an invalid pattern", () => {
    expect(patchInstanceGeneralSettingsSchema.safeParse({ agentHandoffDenyPatterns: [String.raw`\bkick\b`] }).success).toBe(true);
    expect(patchInstanceGeneralSettingsSchema.safeParse({ agentHandoffDenyPatterns: [] }).success).toBe(true);
    expect(patchInstanceGeneralSettingsSchema.safeParse({ agentHandoffDenyPatterns: null }).success).toBe(true);
    expect(patchInstanceGeneralSettingsSchema.safeParse({ agentHandoffDenyPatterns: ["("] }).success).toBe(false);
  });
});
