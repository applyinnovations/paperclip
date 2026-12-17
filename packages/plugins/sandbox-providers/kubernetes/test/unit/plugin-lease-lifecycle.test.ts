import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the kube-client module so the plugin handlers run against injected
// fake API clients instead of a real cluster. h.clients is swapped per test.
const h = vi.hoisted(() => ({ clients: {} as Record<string, unknown> }));

vi.mock("../../src/kube-client.js", () => ({
  createKubeConfig: vi.fn(() => ({})),
  makeKubeClients: vi.fn(() => h.clients),
}));

import plugin from "../../src/plugin.js";

const CONFIG = { inCluster: true, backend: "sandbox-cr" };

function leaseMetadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    namespace: "paperclip-acme",
    jobName: "pc-abc",
    podName: "pc-abc-pod",
    secretName: "pc-abc-env",
    phase: "Pending",
    backend: "sandbox-cr",
    ...overrides,
  };
}

function notFound(): Error {
  return Object.assign(new Error("not found"), { code: 404 });
}

function readySandboxCr(podName: string): Record<string, unknown> {
  return {
    metadata: { uid: "uid-1" },
    status: {
      conditions: [{ type: "Ready", status: "True" }],
      podName,
    },
  };
}

beforeEach(() => {
  h.clients = {};
});

describe("onEnvironmentResumeLease", () => {
  it("is implemented (Daytona feature parity)", () => {
    expect(plugin.definition.onEnvironmentResumeLease).toBeTypeOf("function");
    expect(plugin.definition.onEnvironmentDestroyLease).toBeTypeOf("function");
  });

  it("returns a valid lease handle for a live sandbox-cr lease", async () => {
    h.clients = {
      custom: {
        getNamespacedCustomObject: vi.fn().mockResolvedValue(readySandboxCr("pc-abc-pod")),
      },
      core: {
        readNamespacedPod: vi.fn().mockResolvedValue({
          metadata: {},
          status: { phase: "Running" },
        }),
      },
    };

    const lease = await plugin.definition.onEnvironmentResumeLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: "pc-abc",
      leaseMetadata: leaseMetadata(),
    });

    expect(lease.providerLeaseId).toBe("pc-abc");
    expect(lease.metadata).toEqual(
      expect.objectContaining({
        namespace: "paperclip-acme",
        jobName: "pc-abc",
        podName: "pc-abc-pod",
        secretName: "pc-abc-env",
        phase: "Running",
        backend: "sandbox-cr",
        resumedLease: true,
        // sandbox-cr has a pod-exec channel, so native file sync stays enabled.
        nativeFileSyncUnsupported: false,
      }),
    );
  });

  it("flags a resumed job-backend lease as native-sync-unsupported so the server keeps the base64 fallback", async () => {
    h.clients = {
      batch: {
        readNamespacedJobStatus: vi.fn().mockResolvedValue({ status: { active: 1 } }),
      },
      core: {
        listNamespacedPod: vi.fn().mockResolvedValue({
          items: [{ metadata: { name: "pc-job-pod" }, status: { phase: "Running" } }],
        }),
      },
    };

    const lease = await plugin.definition.onEnvironmentResumeLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: { inCluster: true, backend: "job" },
      providerLeaseId: "pc-job",
      leaseMetadata: leaseMetadata({ jobName: "pc-job", backend: "job", podName: "pc-job-pod" }),
    });

    expect(lease.providerLeaseId).toBe("pc-job");
    expect(lease.metadata).toEqual(
      expect.objectContaining({
        backend: "job",
        // The job backend has no exec channel; its native sync hook rejects, so
        // the lease must fall back to the byte-identical base64 transport.
        nativeFileSyncUnsupported: true,
      }),
    );
  });

  it("returns providerLeaseId null (expired) when the Sandbox CR is gone, so the caller falls back to acquireLease", async () => {
    h.clients = {
      custom: { getNamespacedCustomObject: vi.fn().mockRejectedValue(notFound()) },
      core: { readNamespacedPod: vi.fn() },
    };

    const lease = await plugin.definition.onEnvironmentResumeLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: "pc-abc",
      leaseMetadata: leaseMetadata(),
    });

    expect(lease.providerLeaseId).toBeNull();
    expect(lease.metadata?.expired).toBe(true);
    expect(lease.metadata?.reason).toMatch(/no longer exists/);
  });

  it("returns providerLeaseId null when the backing pod is gone", async () => {
    h.clients = {
      custom: {
        getNamespacedCustomObject: vi.fn().mockResolvedValue(readySandboxCr("pc-abc-pod")),
      },
      core: { readNamespacedPod: vi.fn().mockRejectedValue(notFound()) },
    };

    const lease = await plugin.definition.onEnvironmentResumeLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: "pc-abc",
      leaseMetadata: leaseMetadata(),
    });

    expect(lease.providerLeaseId).toBeNull();
    expect(lease.metadata?.expired).toBe(true);
  });
});

describe("onEnvironmentDestroyLease", () => {
  it("deletes the Sandbox CR, pod, and per-run Secret", async () => {
    const deleteCr = vi.fn().mockResolvedValue({});
    const deletePod = vi.fn().mockResolvedValue({});
    const deleteSecret = vi.fn().mockResolvedValue({});
    h.clients = {
      custom: { deleteNamespacedCustomObject: deleteCr, getNamespacedCustomObject: vi.fn().mockRejectedValue(notFound()) },
      core: { deleteNamespacedPod: deletePod, deleteNamespacedSecret: deleteSecret, readNamespacedPod: vi.fn().mockRejectedValue(notFound()) },
      batch: { deleteNamespacedJob: vi.fn() },
    };

    const receipt = await plugin.definition.onEnvironmentDestroyLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: "pc-abc",
      leaseMetadata: leaseMetadata(),
    });

    expect(deleteCr).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "paperclip-acme", name: "pc-abc" }),
    );
    // A short grace period: the pod's preStop hook may be holding it for a
    // workspace export the host no longer needs.
    expect(deletePod).toHaveBeenCalledWith({
      namespace: "paperclip-acme",
      name: "pc-abc-pod",
      gracePeriodSeconds: 1,
    });
    expect(deleteSecret).toHaveBeenCalledWith({
      namespace: "paperclip-acme",
      name: "pc-abc-env",
    });
    // The Sandbox CR and pod are confirmed gone, so execution has ended.
    expect(receipt).toEqual({ providerLeaseId: "pc-abc", state: "destroyed" });
  });

  it("is idempotent: resolves cleanly when every resource is already gone (404)", async () => {
    h.clients = {
      custom: {
        deleteNamespacedCustomObject: vi.fn().mockRejectedValue(notFound()),
        getNamespacedCustomObject: vi.fn().mockRejectedValue(notFound()),
      },
      core: {
        deleteNamespacedPod: vi.fn().mockRejectedValue(notFound()),
        deleteNamespacedSecret: vi.fn().mockRejectedValue(notFound()),
        readNamespacedPod: vi.fn().mockRejectedValue(notFound()),
      },
      batch: { deleteNamespacedJob: vi.fn() },
    };

    await expect(
      plugin.definition.onEnvironmentDestroyLease!({
        driverKey: "kubernetes",
        companyId: "acme",
        environmentId: "env-1",
        config: CONFIG,
        providerLeaseId: "pc-abc",
        leaseMetadata: leaseMetadata(),
      }),
    ).resolves.toEqual({ providerLeaseId: "pc-abc", state: "destroyed" });
  });

  it("gives no receipt while the pod still exists", async () => {
    vi.useFakeTimers();
    try {
      h.clients = {
        custom: {
          deleteNamespacedCustomObject: vi.fn().mockResolvedValue({}),
          getNamespacedCustomObject: vi.fn().mockRejectedValue(notFound()),
        },
        core: {
          deleteNamespacedPod: vi.fn().mockResolvedValue({}),
          deleteNamespacedSecret: vi.fn().mockResolvedValue({}),
          readNamespacedPod: vi.fn().mockResolvedValue({}),
        },
        batch: { deleteNamespacedJob: vi.fn() },
      };
      const pending = plugin.definition.onEnvironmentDestroyLease!({
        driverKey: "kubernetes",
        companyId: "acme",
        environmentId: "env-1",
        config: CONFIG,
        providerLeaseId: "pc-abc",
        leaseMetadata: leaseMetadata(),
      });
      await vi.advanceTimersByTimeAsync(61_000);
      await expect(pending).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("is a no-op when providerLeaseId is null", async () => {
    const deleteCr = vi.fn();
    h.clients = {
      custom: { deleteNamespacedCustomObject: deleteCr },
      core: { deleteNamespacedPod: vi.fn(), deleteNamespacedSecret: vi.fn() },
      batch: { deleteNamespacedJob: vi.fn() },
    };

    await plugin.definition.onEnvironmentDestroyLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: null,
      leaseMetadata: undefined,
    });

    expect(deleteCr).not.toHaveBeenCalled();
  });

  it("deletes the Job for job-backend leases", async () => {
    const deleteJob = vi.fn().mockResolvedValue({});
    const deleteCr = vi.fn();
    h.clients = {
      custom: { deleteNamespacedCustomObject: deleteCr },
      core: {
        deleteNamespacedPod: vi.fn().mockResolvedValue({}),
        deleteNamespacedSecret: vi.fn().mockResolvedValue({}),
        readNamespacedPod: vi.fn().mockRejectedValue(notFound()),
      },
      batch: { deleteNamespacedJob: deleteJob, readNamespacedJobStatus: vi.fn().mockRejectedValue(notFound()) },
    };

    await plugin.definition.onEnvironmentDestroyLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: { inCluster: true, backend: "job" },
      providerLeaseId: "pc-job",
      leaseMetadata: leaseMetadata({ jobName: "pc-job", backend: "job", podName: "pc-job-pod", secretName: "pc-job-env" }),
    });

    expect(deleteJob).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "paperclip-acme", name: "pc-job" }),
    );
    expect(deleteCr).not.toHaveBeenCalled();
  });
});

describe("onEnvironmentReleaseLease termination receipt", () => {
  it("returns a destroyed receipt once the Sandbox and its pod are gone", async () => {
    const deleteCr = vi.fn().mockResolvedValue({});
    const readCr = vi.fn()
      .mockResolvedValueOnce({ metadata: { deletionTimestamp: "2026-11-23T00:00:00Z" }, status: {} })
      .mockRejectedValue(notFound());
    h.clients = {
      custom: { deleteNamespacedCustomObject: deleteCr, getNamespacedCustomObject: readCr },
      core: { readNamespacedPod: vi.fn().mockRejectedValue(notFound()) },
      batch: {},
    };
    vi.useFakeTimers();
    try {
      const pending = plugin.definition.onEnvironmentReleaseLease!({
        driverKey: "kubernetes",
        companyId: "acme",
        environmentId: "env-1",
        config: CONFIG,
        providerLeaseId: "pc-abc",
        leaseMetadata: leaseMetadata(),
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(pending).resolves.toEqual({ providerLeaseId: "pc-abc", state: "destroyed" });
    } finally {
      vi.useRealTimers();
    }
    expect(deleteCr).toHaveBeenCalledWith(expect.objectContaining({ name: "pc-abc", propagationPolicy: "Foreground" }));
    expect(readCr.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("ends the grace period of a pod held for a workspace export", async () => {
    // APP-2708: a pod deleted mid-run is held by its preStop hook until the
    // host has exported the workspace. Releasing the lease means the host is
    // done, so the pod (and the capacity a preemptor waits for) goes now.
    const deletePod = vi.fn().mockResolvedValue({});
    h.clients = {
      custom: {
        deleteNamespacedCustomObject: vi.fn().mockResolvedValue({}),
        getNamespacedCustomObject: vi.fn().mockRejectedValue(notFound()),
      },
      core: { deleteNamespacedPod: deletePod, readNamespacedPod: vi.fn().mockRejectedValue(notFound()) },
      batch: {},
    };
    await expect(plugin.definition.onEnvironmentReleaseLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: "pc-abc",
      leaseMetadata: leaseMetadata(),
    })).resolves.toEqual({ providerLeaseId: "pc-abc", state: "destroyed" });
    expect(deletePod).toHaveBeenCalledWith({ namespace: "paperclip-acme", name: "pc-abc-pod", gracePeriodSeconds: 1 });
  });

  it("propagates a read error other than 404 instead of guessing", async () => {
    h.clients = {
      custom: {
        deleteNamespacedCustomObject: vi.fn().mockResolvedValue({}),
        getNamespacedCustomObject: vi.fn().mockRejectedValue(Object.assign(new Error("forbidden"), { code: 403 })),
      },
      core: {},
      batch: {},
    };
    await expect(plugin.definition.onEnvironmentReleaseLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: "pc-abc",
      leaseMetadata: leaseMetadata(),
    })).rejects.toThrow("forbidden");
  });
});

describe("onEnvironmentInspectLease", () => {
  it("reports destroyed when both the Sandbox CR and its backing pod return 404", async () => {
    h.clients = {
      custom: { getNamespacedCustomObject: vi.fn().mockRejectedValue(notFound()) },
      core: { readNamespacedPod: vi.fn().mockRejectedValue(notFound()) },
      batch: {},
    };

    await expect(plugin.definition.onEnvironmentInspectLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: "pc-abc",
      leaseMetadata: leaseMetadata(),
    })).resolves.toEqual({ providerLeaseId: "pc-abc", state: "destroyed" });
  });

  it("reports active while the Sandbox CR still exists", async () => {
    h.clients = {
      custom: { getNamespacedCustomObject: vi.fn().mockResolvedValue(readySandboxCr("pc-abc-pod")) },
      core: {},
      batch: {},
    };

    await expect(plugin.definition.onEnvironmentInspectLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: "pc-abc",
      leaseMetadata: leaseMetadata(),
    })).resolves.toEqual({ providerLeaseId: "pc-abc", state: "active" });
  });

  it("reports active when the Sandbox CR is gone but the backing pod still exists", async () => {
    h.clients = {
      custom: { getNamespacedCustomObject: vi.fn().mockRejectedValue(notFound()) },
      core: { readNamespacedPod: vi.fn().mockResolvedValue({ status: { phase: "Running" } }) },
      batch: {},
    };

    await expect(plugin.definition.onEnvironmentInspectLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: "pc-abc",
      leaseMetadata: leaseMetadata(),
    })).resolves.toEqual({ providerLeaseId: "pc-abc", state: "active" });
  });

  describe("Sandbox CR present with a recorded pod UID", () => {
    const inspect = (metadata: Record<string, unknown>) => plugin.definition.onEnvironmentInspectLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: "pc-abc",
      leaseMetadata: leaseMetadata(metadata),
    });
    function clientsWithPod(pod: unknown) {
      const deleteNamespacedCustomObject = vi.fn().mockResolvedValue({});
      const readNamespacedPod = pod instanceof Error
        ? vi.fn().mockRejectedValue(pod)
        : vi.fn().mockResolvedValue(pod);
      h.clients = {
        custom: {
          getNamespacedCustomObject: vi.fn().mockResolvedValue(readySandboxCr("pc-abc-pod")),
          deleteNamespacedCustomObject,
        },
        core: { readNamespacedPod },
        batch: {},
      };
      return { deleteNamespacedCustomObject, readNamespacedPod };
    }

    it("reports active while the recorded pod is still running", async () => {
      const { deleteNamespacedCustomObject, readNamespacedPod } = clientsWithPod({
        metadata: { name: "pc-abc-pod", uid: "pod-uid-original" },
        status: { phase: "Running", containerStatuses: [{ name: "agent", state: { running: {} } }] },
      });

      await expect(inspect({ podUid: "pod-uid-original" }))
        .resolves.toEqual({ providerLeaseId: "pc-abc", state: "active" });
      expect(readNamespacedPod).toHaveBeenCalledWith({ namespace: "paperclip-acme", name: "pc-abc-pod" });
      expect(deleteNamespacedCustomObject).not.toHaveBeenCalled();
    });

    it("reports active without a recorded pod UID, even when the pod looks replaced", async () => {
      const { deleteNamespacedCustomObject, readNamespacedPod } = clientsWithPod({
        metadata: { name: "pc-abc-pod", uid: "pod-uid-replacement" },
        status: { phase: "Running" },
      });

      await expect(inspect({ podUid: null }))
        .resolves.toEqual({ providerLeaseId: "pc-abc", state: "active" });
      expect(readNamespacedPod).not.toHaveBeenCalled();
      expect(deleteNamespacedCustomObject).not.toHaveBeenCalled();
    });

    it("reports active while the recorded pod is terminating with its agent container still held", async () => {
      const { deleteNamespacedCustomObject } = clientsWithPod({
        metadata: { name: "pc-abc-pod", uid: "pod-uid-original", deletionTimestamp: "2026-12-15T07:12:20Z" },
        status: { phase: "Running", containerStatuses: [{ name: "agent", state: { running: {} } }] },
      });

      await expect(inspect({ podUid: "pod-uid-original" }))
        .resolves.toEqual({ providerLeaseId: "pc-abc", state: "active" });
      expect(deleteNamespacedCustomObject).not.toHaveBeenCalled();
    });

    it("reports active when the pod carries no UID to compare", async () => {
      const { deleteNamespacedCustomObject } = clientsWithPod({ metadata: { name: "pc-abc-pod" }, status: { phase: "Running" } });

      await expect(inspect({ podUid: "pod-uid-original" }))
        .resolves.toEqual({ providerLeaseId: "pc-abc", state: "active" });
      expect(deleteNamespacedCustomObject).not.toHaveBeenCalled();
    });

    it("reports destroyed and deletes the orphaned Sandbox CR once the evicted pod was replaced under the same name", async () => {
      const { deleteNamespacedCustomObject } = clientsWithPod({
        metadata: { name: "pc-abc-pod", uid: "pod-uid-replacement" },
        status: { phase: "Running", containerStatuses: [{ name: "agent", state: { running: {} } }] },
      });

      await expect(inspect({ podUid: "pod-uid-original" }))
        .resolves.toEqual({ providerLeaseId: "pc-abc", state: "destroyed" });
      expect(deleteNamespacedCustomObject).toHaveBeenCalledWith(expect.objectContaining({
        namespace: "paperclip-acme",
        plural: "sandboxes",
        name: "pc-abc",
        propagationPolicy: "Foreground",
      }));
    });

    it("reports destroyed when the recorded pod is gone while the Sandbox CR remains", async () => {
      const { deleteNamespacedCustomObject } = clientsWithPod(notFound());

      await expect(inspect({ podUid: "pod-uid-original" }))
        .resolves.toEqual({ providerLeaseId: "pc-abc", state: "destroyed" });
      expect(deleteNamespacedCustomObject).toHaveBeenCalledTimes(1);
    });

    it("reports destroyed when the recorded pod terminally failed with no running container", async () => {
      const { deleteNamespacedCustomObject } = clientsWithPod({
        metadata: { name: "pc-abc-pod", uid: "pod-uid-original" },
        status: {
          phase: "Failed",
          containerStatuses: [{ name: "agent", state: { terminated: { reason: "Evicted" } } }],
        },
      });

      await expect(inspect({ podUid: "pod-uid-original" }))
        .resolves.toEqual({ providerLeaseId: "pc-abc", state: "destroyed" });
      expect(deleteNamespacedCustomObject).toHaveBeenCalledTimes(1);
    });

    it("falls back to the Sandbox name when no pod name was recorded", async () => {
      const { readNamespacedPod } = clientsWithPod({
        metadata: { name: "pc-abc", uid: "pod-uid-replacement" },
        status: { phase: "Running" },
      });

      await expect(inspect({ podName: null, podUid: "pod-uid-original" }))
        .resolves.toEqual({ providerLeaseId: "pc-abc", state: "destroyed" });
      expect(readNamespacedPod).toHaveBeenCalledWith({ namespace: "paperclip-acme", name: "pc-abc" });
    });

    it("still reports destroyed when the orphaned Sandbox CR is already being deleted (404)", async () => {
      const { deleteNamespacedCustomObject } = clientsWithPod({
        metadata: { name: "pc-abc-pod", uid: "pod-uid-replacement" },
        status: { phase: "Running" },
      });
      deleteNamespacedCustomObject.mockRejectedValue(notFound());

      await expect(inspect({ podUid: "pod-uid-original" }))
        .resolves.toEqual({ providerLeaseId: "pc-abc", state: "destroyed" });
    });

    it("propagates a non-404 pod lookup error instead of claiming destruction", async () => {
      const { deleteNamespacedCustomObject } = clientsWithPod(Object.assign(new Error("forbidden"), { code: 403 }));

      await expect(inspect({ podUid: "pod-uid-original" })).rejects.toThrow("forbidden");
      expect(deleteNamespacedCustomObject).not.toHaveBeenCalled();
    });

    it("propagates a non-404 Sandbox CR delete error instead of leaking the CR behind a destroyed receipt", async () => {
      const { deleteNamespacedCustomObject } = clientsWithPod({
        metadata: { name: "pc-abc-pod", uid: "pod-uid-replacement" },
        status: { phase: "Running" },
      });
      deleteNamespacedCustomObject.mockRejectedValue(Object.assign(new Error("delete forbidden"), { code: 403 }));

      await expect(inspect({ podUid: "pod-uid-original" })).rejects.toThrow("delete forbidden");
    });
  });

  it("propagates non-404 API errors instead of claiming destruction", async () => {
    h.clients = {
      custom: {
        getNamespacedCustomObject: vi.fn().mockRejectedValue(Object.assign(new Error("forbidden"), { code: 403 })),
      },
      core: {},
      batch: {},
    };

    await expect(plugin.definition.onEnvironmentInspectLease!({
      driverKey: "kubernetes",
      companyId: "acme",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: "pc-abc",
      leaseMetadata: leaseMetadata(),
    })).rejects.toThrow("forbidden");
  });

  describe("job backend", () => {
    const JOB_CONFIG = { inCluster: true, backend: "job" };
    const jobLeaseMetadata = (overrides: Record<string, unknown> = {}) =>
      leaseMetadata({
        jobName: "pc-job",
        podName: "pc-job-pod",
        secretName: "pc-job-env",
        backend: "job",
        ...overrides,
      });

    it("reports active for a retrying Job with { active: 1, failed: 1 } and a Running pod", async () => {
      h.clients = {
        batch: {
          readNamespacedJobStatus: vi.fn().mockResolvedValue({
            status: { active: 1, failed: 1 },
          }),
        },
        core: {
          listNamespacedPod: vi.fn().mockResolvedValue({
            items: [{ metadata: { name: "pc-job-pod" }, status: { phase: "Running" } }],
          }),
          readNamespacedPod: vi.fn().mockResolvedValue({
            metadata: { name: "pc-job-pod" },
            status: { phase: "Running" },
          }),
        },
      };

      await expect(plugin.definition.onEnvironmentInspectLease!({
        driverKey: "kubernetes",
        companyId: "acme",
        environmentId: "env-1",
        config: JOB_CONFIG,
        providerLeaseId: "pc-job",
        leaseMetadata: jobLeaseMetadata(),
      })).resolves.toEqual({ providerLeaseId: "pc-job", state: "active" });
    });

    it("reports active for a Job with { active: 1, succeeded: 1 } and no authoritative Complete condition", async () => {
      h.clients = {
        batch: {
          readNamespacedJobStatus: vi.fn().mockResolvedValue({
            status: { active: 1, succeeded: 1, conditions: [] },
          }),
        },
        core: {
          listNamespacedPod: vi.fn().mockResolvedValue({
            items: [{ metadata: { name: "pc-job-pod" }, status: { phase: "Running" } }],
          }),
          readNamespacedPod: vi.fn().mockResolvedValue({
            metadata: { name: "pc-job-pod" },
            status: { phase: "Running" },
          }),
        },
      };

      await expect(plugin.definition.onEnvironmentInspectLease!({
        driverKey: "kubernetes",
        companyId: "acme",
        environmentId: "env-1",
        config: JOB_CONFIG,
        providerLeaseId: "pc-job",
        leaseMetadata: jobLeaseMetadata(),
      })).resolves.toEqual({ providerLeaseId: "pc-job", state: "active" });
    });

    it("reports active for a Job with { active: 0, failed: 1 } and no authoritative terminal condition (backoff pending)", async () => {
      h.clients = {
        batch: {
          readNamespacedJobStatus: vi.fn().mockResolvedValue({
            status: { active: 0, failed: 1, conditions: [] },
          }),
        },
        core: {
          listNamespacedPod: vi.fn().mockResolvedValue({
            items: [{ metadata: { name: "pc-job-pod" }, status: { phase: "Failed" } }],
          }),
          readNamespacedPod: vi.fn().mockResolvedValue({
            metadata: { name: "pc-job-pod" },
            status: { phase: "Failed" },
          }),
        },
      };

      await expect(plugin.definition.onEnvironmentInspectLease!({
        driverKey: "kubernetes",
        companyId: "acme",
        environmentId: "env-1",
        config: JOB_CONFIG,
        providerLeaseId: "pc-job",
        leaseMetadata: jobLeaseMetadata(),
      })).resolves.toEqual({ providerLeaseId: "pc-job", state: "active" });
    });

    it("reports active when Job has Failed=True and active: 0 but terminating > 0", async () => {
      h.clients = {
        batch: {
          readNamespacedJobStatus: vi.fn().mockResolvedValue({
            status: {
              active: 0,
              terminating: 1,
              failed: 1,
              conditions: [{ type: "Failed", status: "True", reason: "DeadlineExceeded" }],
            },
          }),
        },
        core: {
          listNamespacedPod: vi.fn().mockResolvedValue({ items: [] }),
          readNamespacedPod: vi.fn().mockRejectedValue(notFound()),
        },
      };

      await expect(plugin.definition.onEnvironmentInspectLease!({
        driverKey: "kubernetes",
        companyId: "acme",
        environmentId: "env-1",
        config: JOB_CONFIG,
        providerLeaseId: "pc-job",
        leaseMetadata: jobLeaseMetadata(),
      })).resolves.toEqual({ providerLeaseId: "pc-job", state: "active" });
    });

    it("reports active when Job has Failed=True and active: 0 but a backing pod is still Running/Terminating", async () => {
      h.clients = {
        batch: {
          readNamespacedJobStatus: vi.fn().mockResolvedValue({
            status: {
              active: 0,
              failed: 1,
              conditions: [{ type: "Failed", status: "True", reason: "DeadlineExceeded" }],
            },
          }),
        },
        core: {
          listNamespacedPod: vi.fn().mockResolvedValue({
            items: [
              {
                metadata: { name: "pc-job-pod", deletionTimestamp: "2026-11-26T00:00:00Z" },
                status: { phase: "Running" },
              },
            ],
          }),
          readNamespacedPod: vi.fn().mockResolvedValue({
            metadata: { name: "pc-job-pod", deletionTimestamp: "2026-11-26T00:00:00Z" },
            status: { phase: "Running" },
          }),
        },
      };

      await expect(plugin.definition.onEnvironmentInspectLease!({
        driverKey: "kubernetes",
        companyId: "acme",
        environmentId: "env-1",
        config: JOB_CONFIG,
        providerLeaseId: "pc-job",
        leaseMetadata: jobLeaseMetadata(),
      })).resolves.toEqual({ providerLeaseId: "pc-job", state: "active" });
    });

    it("reports active when Job has Failed=True and active: 0 but the recorded pod (not in label list) is still Pending or Unknown", async () => {
      h.clients = {
        batch: {
          readNamespacedJobStatus: vi.fn().mockResolvedValue({
            status: {
              active: 0,
              failed: 1,
              conditions: [{ type: "Failed", status: "True" }],
            },
          }),
        },
        core: {
          listNamespacedPod: vi.fn().mockResolvedValue({ items: [] }),
          readNamespacedPod: vi.fn().mockResolvedValue({
            metadata: { name: "pc-job-pod" },
            status: { phase: "Unknown" },
          }),
        },
      };

      await expect(plugin.definition.onEnvironmentInspectLease!({
        driverKey: "kubernetes",
        companyId: "acme",
        environmentId: "env-1",
        config: JOB_CONFIG,
        providerLeaseId: "pc-job",
        leaseMetadata: jobLeaseMetadata(),
      })).resolves.toEqual({ providerLeaseId: "pc-job", state: "active" });
    });

    it("reports stopped when Job has Complete=True, active: 0, and backing pod is Succeeded", async () => {
      h.clients = {
        batch: {
          readNamespacedJobStatus: vi.fn().mockResolvedValue({
            status: {
              active: 0,
              succeeded: 1,
              conditions: [{ type: "Complete", status: "True" }],
            },
          }),
        },
        core: {
          listNamespacedPod: vi.fn().mockResolvedValue({
            items: [{ metadata: { name: "pc-job-pod" }, status: { phase: "Succeeded" } }],
          }),
          readNamespacedPod: vi.fn(),
        },
      };

      await expect(plugin.definition.onEnvironmentInspectLease!({
        driverKey: "kubernetes",
        companyId: "acme",
        environmentId: "env-1",
        config: JOB_CONFIG,
        providerLeaseId: "pc-job",
        leaseMetadata: jobLeaseMetadata(),
      })).resolves.toEqual({ providerLeaseId: "pc-job", state: "stopped" });
    });

    it("reports stopped when Job has Failed=True, active: 0, and backing pods are Failed or already 404", async () => {
      h.clients = {
        batch: {
          readNamespacedJobStatus: vi.fn().mockResolvedValue({
            status: {
              failed: 1,
              conditions: [{ type: "Failed", status: "True", reason: "BackoffLimitExceeded" }],
            },
          }),
        },
        core: {
          listNamespacedPod: vi.fn().mockResolvedValue({ items: [] }),
          readNamespacedPod: vi.fn().mockRejectedValue(notFound()),
        },
      };

      await expect(plugin.definition.onEnvironmentInspectLease!({
        driverKey: "kubernetes",
        companyId: "acme",
        environmentId: "env-1",
        config: JOB_CONFIG,
        providerLeaseId: "pc-job",
        leaseMetadata: jobLeaseMetadata(),
      })).resolves.toEqual({ providerLeaseId: "pc-job", state: "stopped" });
    });

    it("reports destroyed when both the Job and its backing pods are gone (404 / empty)", async () => {
      h.clients = {
        batch: {
          readNamespacedJobStatus: vi.fn().mockRejectedValue(notFound()),
        },
        core: {
          listNamespacedPod: vi.fn().mockResolvedValue({ items: [] }),
          readNamespacedPod: vi.fn().mockRejectedValue(notFound()),
        },
      };

      await expect(plugin.definition.onEnvironmentInspectLease!({
        driverKey: "kubernetes",
        companyId: "acme",
        environmentId: "env-1",
        config: JOB_CONFIG,
        providerLeaseId: "pc-job",
        leaseMetadata: jobLeaseMetadata(),
      })).resolves.toEqual({ providerLeaseId: "pc-job", state: "destroyed" });
    });

    it("reports active when the Job returns 404 but a backing pod still exists", async () => {
      h.clients = {
        batch: {
          readNamespacedJobStatus: vi.fn().mockRejectedValue(notFound()),
        },
        core: {
          listNamespacedPod: vi.fn().mockResolvedValue({
            items: [{ metadata: { name: "pc-job-retry" }, status: { phase: "Running" } }],
          }),
          readNamespacedPod: vi.fn().mockRejectedValue(notFound()),
        },
      };

      await expect(plugin.definition.onEnvironmentInspectLease!({
        driverKey: "kubernetes",
        companyId: "acme",
        environmentId: "env-1",
        config: JOB_CONFIG,
        providerLeaseId: "pc-job",
        leaseMetadata: jobLeaseMetadata(),
      })).resolves.toEqual({ providerLeaseId: "pc-job", state: "active" });
    });
  });
});

describe.each(["sandbox-cr", "job"])("creation recovery for %s", backend => {
  const id = "01234567-89ab-cdef-0123-456789abcdef";
  const runId = "00000000-0000-4000-8000-000000000001";
  const name = "pc-0123456789abcdef0123456789abcdef";
  const params = { driverKey: "kubernetes", companyId: "acme", environmentId: "env-1", config: { ...CONFIG, backend } };
  const inspect = (run = runId) => plugin.definition.onEnvironmentInspectLease!({
    ...params, providerLeaseId: id, creationOperation: { id, runId: run },
  });
  const destroy = (failedCreateCleanup: unknown) => plugin.definition.onEnvironmentDestroyLease!({
    ...params, providerLeaseId: name, leaseMetadata: { failedCreateCleanup, creationOperationId: id },
  });
  const labels = {
    "paperclip.io/company-id": "acme", "paperclip.io/run-id": runId, "paperclip.io/creation-operation-id": id,
  };
  const get = vi.fn();
  const remove = vi.fn();
  beforeEach(() => {
    get.mockReset().mockResolvedValue({ metadata: { name, uid: "uid-1", labels } });
    remove.mockReset().mockResolvedValue({});
    h.clients = backend === "job"
      ? { batch: { readNamespacedJob: get, deleteNamespacedJob: remove } }
      : { custom: { getNamespacedCustomObject: get, deleteNamespacedCustomObject: remove } };
  });

  it("gets only the named object and deletes by observed UID", async () => {
    const result = await inspect();
    expect(get).toHaveBeenCalledWith(expect.objectContaining({ name, namespace: "paperclip-acme" }));
    expect(result).toMatchObject({ state: "active", providerLeaseId: name, creationCleanup: {
      providerLeaseId: name, observedProviderLeaseId: "uid-1", companyId: "acme", environmentId: "env-1",
      attemptId: id, runId, accountFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    } });
    get.mockResolvedValueOnce({ metadata: { name, uid: "uid-1", labels } }).mockRejectedValueOnce(notFound());
    await expect(destroy(result.creationCleanup)).resolves.toEqual({ providerLeaseId: name, state: "destroyed" });
    expect(remove).toHaveBeenCalledWith(expect.objectContaining({ name, body: { preconditions: { uid: "uid-1" } } }));
    get.mockRejectedValueOnce(notFound());
    await expect(destroy(result.creationCleanup)).resolves.toMatchObject({ state: "destroyed" });
    expect(remove).toHaveBeenCalledOnce();
  });

  it("retries a terminating workload and accepts a delete racing with expiry", async () => {
    const { creationCleanup } = await inspect();
    await expect(destroy(creationCleanup)).rejects.toThrow("still terminating");
    remove.mockRejectedValueOnce(notFound());
    await expect(destroy(creationCleanup)).resolves.toMatchObject({ state: "destroyed" });
  });

  it("refuses malformed identities, foreign resources and replacements", async () => {
    await expect(inspect("bad")).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
    const { creationCleanup } = await inspect();
    await expect(destroy({ ...creationCleanup, accountFingerprint: "0".repeat(64) })).rejects.toThrow();
    get.mockResolvedValueOnce({ metadata: { name, uid: "uid-1", labels: { ...labels, "paperclip.io/company-id": "other" } } });
    await expect(inspect()).rejects.toThrow();
    get.mockResolvedValueOnce({ metadata: { name, uid: "replacement", labels } });
    await expect(destroy(creationCleanup)).rejects.toThrow();
    expect(remove).not.toHaveBeenCalled();
  });

  it("treats only a 404 as absence", async () => {
    get.mockRejectedValueOnce(notFound()).mockRejectedValueOnce(new Error("unavailable"));
    await expect(inspect()).resolves.toEqual({ providerLeaseId: name, state: "destroyed" });
    await expect(inspect()).rejects.toThrow("unavailable");
  });
});
