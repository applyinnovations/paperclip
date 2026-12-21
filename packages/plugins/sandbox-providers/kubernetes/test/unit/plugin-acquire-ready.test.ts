import { describe, it, expect, vi, beforeEach } from "vitest";

// acquireLease against fakes for everything that would touch a cluster. The
// Sandbox readiness wait and release are recorded so each test can check the
// lease is handed out only once its pod can take an exec.
const h = vi.hoisted(() => ({
  waitForReady: vi.fn(async (..._args: unknown[]) => ({ phase: "Running", active: 1 })),
  release: vi.fn(async () => undefined),
  patch: vi.fn(async () => undefined),
  createSecret: vi.fn(async () => undefined),
  claim: vi.fn(async () => ({ uid: "uid-1" })),
  ensureTenant: vi.fn(async () => undefined),
  jobWait: vi.fn(),
}));

vi.mock("../../src/kube-client.js", () => ({
  createKubeConfig: vi.fn(() => ({})),
  makeKubeClients: vi.fn(() => ({
    core: { readNamespacedPod: vi.fn(async () => ({ metadata: { uid: "pod-uid-1" }, status: { phase: "Running" } })) },
  })),
}));
vi.mock("../../src/tenant-orchestrator.js", () => ({ ensureTenant: h.ensureTenant }));
vi.mock("../../src/secret-manager.js", () => ({ createPerRunSecret: h.createSecret }));
vi.mock("../../src/sandbox-cr-orchestrator.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/sandbox-cr-orchestrator.js")>();
  return {
    ...actual,
    patchSandboxShutdownTime: h.patch,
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
  patch: vi.fn(async () => undefined),
  createSecret: vi.fn(async () => undefined),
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
import manifest from "../../src/manifest.js";
import { SandboxCrTimeoutError } from "../../src/sandbox-cr-orchestrator.js";

function acquire(config: Record<string, unknown> = {}, acquireDeadlineAt?: string, requestedExpiresAt?: string, creationOperationId?: string) {
  return plugin.definition.onEnvironmentAcquireLease!({
    driverKey: "kubernetes",
    companyId: "company-1",
    environmentId: "env-1",
    runId: "run-1",
    creationOperationId,
    acquireDeadlineAt,
    requestedExpiresAt,
    // Built-in adapters always carry a hostname list, which egressMode=standard
    // refuses (APP-464 AC4), so these leases use the proxy in observe mode.
    config: {
      inCluster: true,
      egressMode: "proxy",
      egressProxy: { url: "http://paperclip-egress-proxy.paperclip.svc:3128", enforcement: "observe" },
      ...config,
    },
  } as never);
}

beforeEach(() => {
  h.waitForReady.mockReset();
  h.waitForReady.mockImplementation(async () => ({ phase: "Running", active: 1 }));
  h.release.mockReset();
  h.release.mockImplementation(async () => undefined);
  h.claim.mockReset();
  h.claim.mockImplementation(async () => ({ uid: "uid-1" }));
  h.ensureTenant.mockReset();
  h.ensureTenant.mockImplementation(async () => undefined);
  h.jobWait.mockClear();
  h.patch.mockReset();
  h.createSecret.mockReset();
});

describe("sandbox provisioning before the host deadline", () => {
  const start = Date.parse("2026-01-01T00:00:00Z");
  const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
  beforeEach(() => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    return () => { clock.mockRestore(); };
  });

  it("allows a cold start past 30 s on a previously saved environment with no explicit timeout", async () => {
    const driver = manifest.environmentDrivers?.find((entry) => entry.driverKey === "kubernetes");
    const saved = await plugin.definition.onEnvironmentValidateConfig!({
      driverKey: "kubernetes",
      config: { inCluster: true },
    });
    expect(saved.normalizedConfig?.timeoutMs).toBeUndefined();
    const budget = driver?.defaultAcquireTimeoutMs;
    expect(budget).toBe(Number(saved.normalizedConfig?.podStartTimeoutSec) * 1000);
    // The host adds 30 s RPC overhead to the declared acquisition budget.
    h.waitForReady.mockImplementationOnce(async () => {
      vi.mocked(Date.now).mockReturnValue(start + 62_000);
      return { phase: "Running", active: 1 };
    });
    const lease = await acquire({}, at(budget! / 1000 + 30));
    expect(h.waitForReady).toHaveBeenCalledWith(expect.anything(), expect.any(String), lease.providerLeaseId,
      expect.objectContaining({ timeoutMs: 300_000 }));
    expect(h.patch).toHaveBeenCalledOnce();
    expect(h.release).not.toHaveBeenCalled();
  });

  it("bounds a lost create by the RPC deadline and extends only a ready sandbox", async () => {
    const lease = await acquire({ podActivityDeadlineSec: 3600 }, at(30));
    expect(h.claim).toHaveBeenCalledWith(expect.anything(), expect.any(String),
      expect.objectContaining({ spec: expect.objectContaining({ shutdownTime: at(30), shutdownPolicy: "Delete" }) }));
    expect(h.waitForReady).toHaveBeenCalledWith(expect.anything(), expect.any(String), lease.providerLeaseId,
      expect.objectContaining({ timeoutMs: 25_000 }));
    expect(h.patch).toHaveBeenCalledWith(expect.anything(), expect.any(String), lease.providerLeaseId, at(3600), "uid-1");
    expect(h.patch.mock.invocationCallOrder[0]).toBeGreaterThan(h.waitForReady.mock.invocationCallOrder[0]!);
    expect(lease.metadata?.shutdownTime).toBe(at(3600));
    expect(h.release).not.toHaveBeenCalled();
  });

  it("never claims a sandbox when the host can no longer take the reply", async () => {
    await expect(acquire({}, at(4))).rejects.toMatchObject({ code: "ETIMEDOUT" });
    await expect(acquire({}, "invalid")).rejects.toThrow("Invalid sandbox acquire deadline");
    expect(h.claim).not.toHaveBeenCalled();
  });

  it("returns a transient failure on a host-limited wait even if the controller already deleted it", async () => {
    h.waitForReady.mockRejectedValueOnce(new SandboxCrTimeoutError("ns", "pc-one", 25_000));
    h.release.mockRejectedValueOnce(Object.assign(new Error("already gone"), { code: 404 }));
    await expect(acquire({}, at(30))).rejects.toMatchObject({ code: "ETIMEDOUT" });
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.patch).not.toHaveBeenCalled();
  });

  it("preserves a shorter configured wait and does not mask a rejected UID test", async () => {
    const conflict = Object.assign(new Error("UID mismatch"), { code: 409 });
    h.patch.mockRejectedValueOnce(conflict);
    await expect(acquire({ podStartTimeoutSec: 10 }, at(30))).rejects.toBe(conflict);
    expect(h.waitForReady).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.any(String),
      expect.objectContaining({ timeoutMs: 10_000 }));
    expect(h.release).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.any(String), "uid-1");
  });

  it("cleans up a late ready reply before it can extend the sandbox", async () => {
    h.waitForReady.mockImplementationOnce(async () => {
      vi.mocked(Date.now).mockReturnValue(start + 31_000);
      return { phase: "Running", active: 1 };
    });
    const error = await acquire({}, at(30)).catch((e: unknown) => e);
    expect(readEnvironmentAcquireErrorDiagnostic({ data: environmentAcquireErrorData(error) }))
      .toEqual({ errorCode: "ETIMEDOUT" });
    expect(h.release).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.any(String), "uid-1");
    expect(h.patch).not.toHaveBeenCalled();
  });

  it("releases the original UID after a failure between claim and readiness", async () => {
    h.createSecret.mockRejectedValueOnce(new Error("setup failed"));
    await expect(acquire({}, at(30))).rejects.toThrow("setup failed");
    expect(h.release).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.any(String), "uid-1");
    expect(h.waitForReady).not.toHaveBeenCalled();
  });

  it("does not return a lease if the deadline expires during the patch", async () => {
    h.patch.mockImplementationOnce(async () => { vi.mocked(Date.now).mockReturnValue(start + 31_000); });
    await expect(acquire({}, at(30))).rejects.toMatchObject({ code: "ETIMEDOUT" });
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it("preserves a shorter sign-in lease and leaves job acquisition alone", async () => {
    const lease = await acquire({}, at(30), at(15));
    expect(lease.expiresAt).toBe(at(15));
    await acquire({ backend: "job" }, at(1));
    expect(h.patch).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
  });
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

it("derives the workload and secret names from the creation operation", async () => {
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  const name = "pc-0123456789abcdef0123456789abcdef";
  const lease = await acquire({}, undefined, undefined, id);
  expect(lease.providerLeaseId).toBe(name);
  expect(lease.metadata?.secretName).toBe(name + "-env");
  expect(h.claim).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.objectContaining({
    metadata: expect.objectContaining({ name, labels: expect.objectContaining({
      "paperclip.io/creation-operation-id": id, "paperclip.io/company-id": "company-1", "paperclip.io/run-id": "run-1",
    }) }),
  }));
});
