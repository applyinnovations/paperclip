import { describe, expect, it } from "vitest";
import {
  parseUnblockWakeTargetFromAction,
  resolveUnblockWakeTarget,
  unblockWakeTargetDurableReason,
} from "./unblock-wake-target.js";

const owner = { agentId: "11111111-1111-4111-8111-111111111111" };
const now = new Date("2026-12-14T12:00:00.000Z");

function resolve(descriptor: Record<string, unknown> | null) {
  return resolveUnblockWakeTarget({ unblockDescriptor: descriptor }, now);
}

describe("resolveUnblockWakeTarget", () => {
  it("returns a valid structured provider-request target", () => {
    const wakeTarget = {
      kind: "github_issue", repository: "org/provider-repo", number: 1228, waitKind: "provider_request",
    };
    expect(resolve({ owner, action: "Wait for the provider", wakeTarget })).toEqual({
      target: wakeTarget, source: "structured",
    });
  });

  it("returns valid structured PR, routine, and future monitor targets", () => {
    const routineId = "22222222-2222-4222-8222-222222222222";
    expect(resolve({ owner, action: "x", wakeTarget: { kind: "github_pr", repository: "org/app-repo", number: 295 } })
      ?.target).toEqual({ kind: "github_pr", repository: "org/app-repo", number: 295 });
    expect(resolve({ owner, action: "x", wakeTarget: { kind: "routine", routineId } })?.target)
      .toEqual({ kind: "routine", routineId });
    expect(resolve({ owner, action: "x", wakeTarget: { kind: "monitor", nextCheckAt: "2026-12-14T13:00:00Z" } })?.target)
      .toEqual({ kind: "monitor", nextCheckAt: "2026-12-14T13:00:00.000Z" });
  });

  it("does not count a monitor target whose time has passed", () => {
    expect(resolve({ owner, action: "check later", wakeTarget: { kind: "monitor", nextCheckAt: "2026-12-14T11:00:00Z" } }))
      .toBeNull();
  });

  it("falls back to the prose when the structured target is malformed or expired", () => {
    expect(resolve({
      owner,
      action: "Wait for org/provider-repo#1228",
      wakeTarget: { kind: "github_issue", repository: "not a repo", number: -1 },
    })).toEqual({
      target: { kind: "github_issue", repository: "org/provider-repo", number: 1228 }, source: "parsed",
    });
    expect(resolve({
      owner,
      action: "Wait for org/provider-repo#1228",
      wakeTarget: { kind: "monitor", nextCheckAt: "2026-12-14T11:00:00Z" },
    })?.source).toBe("parsed");
  });

  it.each([
    ["Wait for provider rollout on org/provider-repo#1228", { kind: "github_issue", repository: "org/provider-repo", number: 1228 }],
    ["Wait for provider rollout on provider-repo#1228", { kind: "github_issue", repository: "provider-repo", number: 1228 }],
    ["Blocked until https://github.com/org/provider-repo/issues/1228 is closed", {
      kind: "github_issue", repository: "org/provider-repo", number: 1228,
      url: "https://github.com/org/provider-repo/issues/1228",
    }],
    ["Wait for https://github.com/org/app-repo/pull/295 to merge", {
      kind: "github_pr", repository: "org/app-repo", number: 295, url: "https://github.com/org/app-repo/pull/295",
    }],
    ["Wait for the PR org/app-repo#295 to merge", { kind: "github_pr", repository: "org/app-repo", number: 295 }],
    ["Waiting on the GitHub issue app-repo#7", { kind: "github_issue", repository: "app-repo", number: 7 }],
  ])("parses %j from the action prose", (action, target) => {
    expect(resolve({ owner, action })).toEqual({ target, source: "parsed" });
  });

  it.each([
    "sweep follow-ups",
    "later sweep",
    "check on next sweep",
    "waiting for evidence",
    "waiting for CI evidence",
    // A bare `repo#N` with no GitHub or provider context is not a reference.
    "re-run step#2 later",
    // Paths and zero numbers are not references either.
    "look at docs/notes/plan.md#3 later",
    "Wait for provider issue org/provider-repo#0",
  ])("returns null for prose-only %j", (action) => {
    expect(resolve({ owner, action })).toBeNull();
  });

  it("returns null without a descriptor", () => {
    expect(resolve(null)).toBeNull();
    expect(resolveUnblockWakeTarget({}, now)).toBeNull();
    expect(parseUnblockWakeTargetFromAction(undefined)).toBeNull();
  });

  it("names the durable path reason by target kind", () => {
    expect(unblockWakeTargetDurableReason("github_issue")).toBe("external_wake_target");
    expect(unblockWakeTargetDurableReason("github_pr")).toBe("external_wake_target");
    expect(unblockWakeTargetDurableReason("routine")).toBe("routine_handoff");
    expect(unblockWakeTargetDurableReason("monitor")).toBe("monitor");
  });
});
