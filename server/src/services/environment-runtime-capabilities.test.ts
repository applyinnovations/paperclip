import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildReusableSandboxLeaseScope,
  pluginRunnerTaskFingerprint,
  reusableSandboxLeaseScopeMatches,
} from "./environment-runtime.js";

const base = {
  companyId: "company-1",
  environmentId: "env-1",
  executionWorkspaceId: "ws-1",
  issueId: "issue-1",
  agentId: "agent-1",
  adapterType: "claude_local",
  provider: "kubernetes",
  config: { provider: "kubernetes", reuseLease: true },
};

describe("reusable sandbox scope and runtime capabilities", () => {
  it("writes no capability field for an agent without the browser, as the previous release did", () => {
    const withoutField = buildReusableSandboxLeaseScope(base)!;
    expect(withoutField).not.toHaveProperty("runtimeCapabilities");
    expect(buildReusableSandboxLeaseScope({ ...base, runtimeCapabilities: null })).toEqual(withoutField);
  });

  it("records the browser in the scope of an agent that opted in", () => {
    expect(buildReusableSandboxLeaseScope({ ...base, runtimeCapabilities: { browser: true } }))
      .toMatchObject({ runtimeCapabilities: { browser: true } });
  });

  it("keeps resuming a sandbox saved by the previous release for an agent without the browser", () => {
    // Previous-release shape: the scope has no runtimeCapabilities field.
    const saved = buildReusableSandboxLeaseScope(base)!;
    const lease = { metadata: { reusableSandboxLease: saved } };
    expect(reusableSandboxLeaseScopeMatches({ lease, ...base })).toBe(true);
    expect(reusableSandboxLeaseScopeMatches({ lease, ...base, runtimeCapabilities: null })).toBe(true);
  });

  it("gives an agent that turned the browser on a new sandbox instead of one without the sidecar", () => {
    const saved = buildReusableSandboxLeaseScope(base)!;
    const lease = { metadata: { reusableSandboxLease: saved } };
    expect(reusableSandboxLeaseScopeMatches({ lease, ...base, runtimeCapabilities: { browser: true } })).toBe(false);
  });

  it("gives an agent that turned the browser off a new sandbox instead of one with the sidecar", () => {
    const saved = buildReusableSandboxLeaseScope({ ...base, runtimeCapabilities: { browser: true } })!;
    const lease = { metadata: { reusableSandboxLease: saved } };
    expect(reusableSandboxLeaseScopeMatches({ lease, ...base, runtimeCapabilities: { browser: true } })).toBe(true);
    expect(reusableSandboxLeaseScopeMatches({ lease, ...base })).toBe(false);
  });
});

describe("pluginRunnerTaskFingerprint", () => {
  const input = {
    config: { pluginKey: "acme.k8s", driverKey: "kubernetes", driverConfig: { inCluster: true } },
    agentId: "agent-1",
    runnerTaskProjectIds: ["project-1"],
  };

  it("is the fingerprint the previous release saved when no capability is on", () => {
    const previousRelease = createHash("sha256")
      .update(JSON.stringify([input.config, input.agentId, input.runnerTaskProjectIds]))
      .digest("hex");
    expect(pluginRunnerTaskFingerprint(input)).toBe(previousRelease);
    expect(pluginRunnerTaskFingerprint({ ...input, runtimeCapabilities: null })).toBe(previousRelease);
  });

  it("changes when the browser is on, so a retained task without the sidecar is not resumed", () => {
    expect(pluginRunnerTaskFingerprint({ ...input, runtimeCapabilities: { browser: true } }))
      .not.toBe(pluginRunnerTaskFingerprint(input));
  });
});
