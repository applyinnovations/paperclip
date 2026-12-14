import { describe, it, expect, vi, beforeEach } from "vitest";

// acquireLease against fakes for everything that would touch a cluster. The
// Sandbox readiness wait and release are recorded so each test can check the
// lease is handed out only once its pod can take an exec.
const h = vi.hoisted(() => ({
  waitForReady: vi.fn(async (..._args: unknown[]) => ({ phase: "Running", active: 1 })),
  release: vi.fn(async () => undefined),
  claim: vi.fn(async () => ({ uid: "uid-1" })),
  ensureTenant: vi.fn(async () => undefined),
  jobWait: vi.fn(),
  released: false,
}));

const notFoundError = () => Object.assign(new Error("Not Found"), { code: 404 });

vi.mock("../../src/kube-client.js", () => ({
  createKubeConfig: vi.fn(() => ({})),
  makeKubeClients: vi.fn(() => ({
    custom: {
      getNamespacedCustomObject: vi.fn(async () => {
        if (h.released) throw notFoundError();
        return { status: { conditions: [{ type: "Ready", status: "False" }] } };
      }),
    },
    core: {
      readNamespacedPod: vi.fn(async () => {
        if (h.released) throw notFoundError();
        return { metadata: { uid: "pod-uid-1" }, status: { phase: "Running" } };
      }),
      deleteNamespacedPod: vi.fn(async () => undefined),
      listNamespacedEvent: vi.fn(async () => ({ items: [] })),
    },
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
      waitForCompletion: h.waitForReady,
      release: h.release,
      getStatus: vi.fn(),
      streamLogs: vi.fn(),
    },
  };
});
vi.mock("../../src/job-orchestrator.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/job-orchestrator.js")>();
  return {
    ...actual,
    jobOrchestrator: {
      claim: vi.fn(async () => ({ uid: "uid-job" })),
      findPod: vi.fn(async () => "pc-job-pod"),
      waitForCompletion: h.jobWait,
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

import { environmentAcquireErrorData, readEnvironmentAcquireErrorDiagnostic } from "@paperclipai/plugin-sdk";
import plugin from "../../src/plugin.js";

function acquire(config: Record<string, unknown> = {}) {
  return plugin.definition.onEnvironmentAcquireLease!({
    driverKey: "kubernetes",
    companyId: "company-1",
    environmentId: "env-1",
    runId: "run-1",
    config: { inCluster: true, ...config },
  } as never);
}

beforeEach(() => {
  h.released = false;
  h.waitForReady.mockReset();
  h.waitForReady.mockImplementation(async () => ({ phase: "Running", active: 1 }));
  h.release.mockReset();
  h.release.mockImplementation(async () => {
    h.released = true;
  });
  h.claim.mockReset();
  h.claim.mockImplementation(async () => ({ uid: "uid-1" }));
  h.ensureTenant.mockReset();
  h.ensureTenant.mockImplementation(async () => undefined);
  h.jobWait.mockClear();
});

describe("onEnvironmentAcquireLease readiness", () => {
  it("waits for the Sandbox to be Ready on the start-up budget before handing out the lease", async () => {
    const lease = await acquire({ podStartTimeoutSec: 240 });
    expect(h.waitForReady).toHaveBeenCalledTimes(1);
    expect(h.waitForReady).toHaveBeenCalledWith(expect.anything(), expect.any(String), lease.providerLeaseId,
      expect.objectContaining({ timeoutMs: 240_000, pollMs: 1000 }));
    expect(h.release).not.toHaveBeenCalled();
    expect((lease.metadata as { podName?: string }).podName).toBe("pc-pod");
    // The lease is pinned to the exact pod it started on.
    expect((lease.metadata as { podUid?: string }).podUid).toBe("pod-uid-1");
  });

  it("defaults the start-up budget to 300 s", async () => {
    await acquire();
    expect(h.waitForReady).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.any(String),
      expect.objectContaining({ timeoutMs: 300_000, pollMs: 1000 }));
  });

  it("releases the Sandbox and fails when it never becomes Ready", async () => {
    const notReady = new Error("Sandbox did not reach Ready phase");
    h.waitForReady.mockRejectedValueOnce(notReady);
    await expect(acquire()).rejects.toBe(notReady);
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it("reports both errors when the release also fails", async () => {
    h.waitForReady.mockRejectedValueOnce(new Error("not ready"));
    h.release.mockRejectedValueOnce(new Error("release failed"));
    await expect(acquire()).rejects.toBeInstanceOf(AggregateError);
  });

  it("does not wait on the job backend, whose pod is awaited per command", async () => {
    await acquire({ backend: "job" });
    expect(h.waitForReady).not.toHaveBeenCalled();
    expect(h.jobWait).not.toHaveBeenCalled();
  });
});

// 2026-12-01: a Kubernetes upgrade stopped a cluster's only API server twice
// (about 45 s and 90 s). Each refusal below must reach the host with its errno
// on the worker RPC envelope, which is what makes the host re-queue the run as
// environment_provider_unavailable instead of failing it as setup_failed.
describe("onEnvironmentAcquireLease while the Kubernetes API is unreachable", () => {
  const refused = () => Object.assign(
    new Error("request to https://10.96.0.1/api/v1/namespaces/paperclip-company-1 failed, reason: connect ECONNREFUSED 10.96.0.1:443"),
    { type: "system", errno: "ECONNREFUSED", code: "ECONNREFUSED" },
  );
  const envelope = (error: unknown) => readEnvironmentAcquireErrorDiagnostic({ data: environmentAcquireErrorData(error) });

  it("carries ECONNREFUSED from the lease's tenant check", async () => {
    h.ensureTenant.mockRejectedValueOnce(refused());
    const error = await acquire().catch((e: unknown) => e);
    expect(envelope(error)).toEqual({ errorCode: "ECONNREFUSED" });
    expect(h.claim).not.toHaveBeenCalled();
  });

  it("carries ECONNREFUSED from sandbox-create", async () => {
    h.claim.mockRejectedValueOnce(refused());
    const error = await acquire().catch((e: unknown) => e);
    expect(envelope(error)).toEqual({ errorCode: "ECONNREFUSED" });
    expect(h.waitForReady).not.toHaveBeenCalled();
  });

  it("carries ECONNREFUSED when the API drops during the readiness wait and the release cannot reach it either", async () => {
    // Run 81302252: this used to surface as an opaque setup_failed.
    h.waitForReady.mockRejectedValueOnce(refused());
    h.release.mockRejectedValueOnce(refused());
    const error = await acquire().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AggregateError);
    expect(envelope(error)).toEqual({ errorCode: "ECONNREFUSED" });
  });

  it("classifies by the release refusal when the readiness wait itself timed out", async () => {
    h.waitForReady.mockRejectedValueOnce(new Error("Sandbox did not reach Ready phase"));
    h.release.mockRejectedValueOnce(refused());
    expect(envelope(await acquire().catch((e: unknown) => e))).toEqual({ errorCode: "ECONNREFUSED" });
  });

  it("stays non-transient when neither error is about reaching the API", async () => {
    h.waitForReady.mockRejectedValueOnce(new Error("Sandbox failed: OOMKilled"));
    h.release.mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { code: 403 }));
    expect(envelope(await acquire().catch((e: unknown) => e))).toBeNull();
  });

  it("logs the API outage through the plugin logger while waiting for readiness", async () => {
    const warn = vi.fn();
    const info = vi.fn();
    await plugin.definition.setup({ logger: { info, warn, error: vi.fn(), debug: vi.fn() } } as never);
    h.waitForReady.mockImplementationOnce(async (...args: unknown[]) => {
      const opts = args[3] as { onApiAvailability?: (event: unknown) => void };
      opts.onApiAvailability?.({ available: false, reason: "ECONNREFUSED" });
      opts.onApiAvailability?.({ available: true, unavailableForMs: 90_000 });
      return { phase: "Running", active: 1 };
    });
    await acquire();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Kubernetes API unreachable"),
      expect.objectContaining({ event: "kubernetes_api_availability", runId: "run-1", available: false, reason: "ECONNREFUSED" }));
    expect(info).toHaveBeenCalledWith(expect.stringContaining("Kubernetes API reachable again"),
      expect.objectContaining({ event: "kubernetes_api_availability", available: true, unavailableForMs: 90_000 }));
  });
});
