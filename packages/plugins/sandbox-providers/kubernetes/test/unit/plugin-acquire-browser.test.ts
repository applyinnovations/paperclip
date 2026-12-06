import { beforeEach, describe, expect, it, vi } from "vitest";

// acquireLease against fakes, recording the Sandbox manifest it claims.
const h = vi.hoisted(() => ({
  claim: vi.fn(async (..._args: unknown[]) => ({ uid: "uid-1" })),
  ensureTenant: vi.fn(async () => undefined),
}));

vi.mock("../../src/kube-client.js", () => ({
  createKubeConfig: vi.fn(() => ({})),
  makeKubeClients: vi.fn(() => ({
    core: { readNamespacedPod: vi.fn(async () => ({ metadata: { uid: "pod-uid-1" }, status: { phase: "Running" } })) },
  })),
}));
vi.mock("../../src/tenant-orchestrator.js", () => ({ ensureTenant: h.ensureTenant }));
vi.mock("../../src/secret-manager.js", () => ({ createPerRunSecret: vi.fn(async () => undefined) }));
vi.mock("../../src/sandbox-cr-orchestrator.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/sandbox-cr-orchestrator.js")>();
  return {
    ...actual,
    sandboxCrOrchestrator: {
      claim: h.claim,
      findPod: vi.fn(async () => "pc-pod"),
      waitForCompletion: vi.fn(async () => ({ phase: "Running", active: 1 })),
      release: vi.fn(async () => undefined),
      getStatus: vi.fn(),
      streamLogs: vi.fn(),
    },
  };
});
vi.mock("../../src/scoped-network-egress.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/scoped-network-egress.js")>();
  return { ...actual, createScopedNetworkEgressPolicyOrReleaseWorkload: vi.fn(async () => null) };
});

import plugin from "../../src/plugin.js";

const SIDECAR_IMAGE = "registry.example/paperclip-browser-sidecar@sha256:" + "b".repeat(64);
const browserConfig = {
  imageAllowList: ["registry.example/paperclip-browser-sidecar@*"],
  browserSidecar: { image: SIDECAR_IMAGE },
};

function acquire(config: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return plugin.definition.onEnvironmentAcquireLease!({
    driverKey: "kubernetes",
    companyId: "company-1",
    environmentId: "env-1",
    runId: "run-1",
    config: { inCluster: true, ...config },
    ...extra,
  } as never);
}

function claimedContainers(): Array<{ name: string; image: string }> {
  const manifest = h.claim.mock.calls.at(-1)![2] as {
    spec: { podTemplate: { spec: { containers: Array<{ name: string; image: string }> } } };
  };
  return manifest.spec.podTemplate.spec.containers;
}

beforeEach(() => {
  h.claim.mockClear();
  h.ensureTenant.mockClear();
});

describe("onEnvironmentAcquireLease browser capability", () => {
  it("adds the browser sidecar when the agent opted in", async () => {
    await acquire(browserConfig, { runtimeCapabilities: { browser: true } });
    expect(claimedContainers().map((c) => [c.name, c.image])).toEqual([
      ["agent", expect.any(String)],
      ["browser", SIDECAR_IMAGE],
    ]);
  });

  it("adds no sidecar for an agent without the flag, even when one is configured", async () => {
    await acquire(browserConfig);
    expect(claimedContainers().map((c) => c.name)).toEqual(["agent"]);
    await acquire(browserConfig, { runtimeCapabilities: { browser: false } });
    expect(claimedContainers().map((c) => c.name)).toEqual(["agent"]);
  });

  it("fails before touching the cluster when the agent wants a browser and none is configured", async () => {
    await expect(acquire({}, { runtimeCapabilities: { browser: true } })).rejects.toThrow(/browserSidecar.image/);
    expect(h.ensureTenant).not.toHaveBeenCalled();
    expect(h.claim).not.toHaveBeenCalled();
  });

  it("fails when the sidecar image is not in the allowlist", async () => {
    await expect(
      acquire({ ...browserConfig, imageAllowList: ["ghcr.io/other/*"] }, { runtimeCapabilities: { browser: true } }),
    ).rejects.toThrow(/not in imageAllowList/);
    expect(h.claim).not.toHaveBeenCalled();
  });

  it("warns at validation when the configured image misses the allowlist", async () => {
    const result = await plugin.definition.onEnvironmentValidateConfig!({
      driverKey: "kubernetes",
      config: { inCluster: true, browserSidecar: { image: SIDECAR_IMAGE } },
    } as never);
    expect(result.ok).toBe(true);
    expect(result.warnings?.join("\n")).toMatch(/browserSidecar.image .* does not match imageAllowList/);
  });
});
