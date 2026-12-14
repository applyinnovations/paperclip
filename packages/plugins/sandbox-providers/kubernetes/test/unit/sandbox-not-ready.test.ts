import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  environmentAcquireErrorData,
  readEnvironmentAcquireErrorDiagnostic,
} from "@paperclipai/plugin-sdk";
import { classifySandboxNotReady } from "../../src/sandbox-not-ready.js";
import { SandboxCrTimeoutError } from "../../src/sandbox-cr-orchestrator.js";

// Stateful fake Kubernetes cluster for testing acquire-time readiness timeout:
// Sandbox CRs, pods, and events are stored in memory so waitForSandboxReady,
// diagnoseSandboxNotReady, deleteSandboxCr, and confirmLeaseResourcesGone all
// run unmodified against the fake API client.
interface FakeClusterState {
  sandboxes: Map<string, Record<string, unknown>>;
  pods: Map<string, Record<string, unknown>>;
  events: Array<Record<string, unknown>>;
  deleteDelayPolls: number;
  refuseDeleteWith: Error | null;
  keepResourcesAfterDelete: boolean;
  onCreateSandbox?: (namespace: string, name: string, manifest: Record<string, unknown>) => void;
}

const cluster: FakeClusterState = {
  sandboxes: new Map(),
  pods: new Map(),
  events: [],
  deleteDelayPolls: 0,
  refuseDeleteWith: null,
  keepResourcesAfterDelete: false,
};

const notFound = (resource: string) => Object.assign(new Error(`${resource} not found`), { code: 404 });

const h = vi.hoisted(() => ({
  pendingDeletePolls: new Map<string, number>(),
  deleteCalls: [] as Array<{ kind: string; namespace: string; name: string }>,
}));

vi.mock("../../src/kube-client.js", () => ({
  createKubeConfig: vi.fn(() => ({})),
  makeKubeClients: vi.fn(() => ({
    custom: {
      createNamespacedCustomObject: vi.fn(async ({ namespace, body }: { namespace: string; body: Record<string, unknown> }) => {
        const metadata = (body.metadata ?? {}) as { name?: string };
        const name = metadata.name ?? "sandbox";
        const key = `${namespace}/${name}`;
        const cr = { ...body, metadata: { ...metadata, uid: `uid-${name}` }, status: { phase: "Pending", conditions: [{ type: "Ready", status: "False" }] } };
        cluster.sandboxes.set(key, cr);
        cluster.onCreateSandbox?.(namespace, name, cr);
        return cr;
      }),
      getNamespacedCustomObject: vi.fn(async ({ namespace, name }: { namespace: string; name: string }) => {
        const key = `${namespace}/${name}`;
        const remaining = h.pendingDeletePolls.get(key);
        if (remaining !== undefined) {
          if (remaining <= 0) {
            h.pendingDeletePolls.delete(key);
            cluster.sandboxes.delete(key);
            cluster.pods.delete(key);
            throw notFound(`sandbox ${key}`);
          }
          h.pendingDeletePolls.set(key, remaining - 1);
        }
        const cr = cluster.sandboxes.get(key);
        if (!cr) throw notFound(`sandbox ${key}`);
        return cr;
      }),
      deleteNamespacedCustomObject: vi.fn(async ({ namespace, name }: { namespace: string; name: string }) => {
        const key = `${namespace}/${name}`;
        h.deleteCalls.push({ kind: "Sandbox", namespace, name });
        if (cluster.refuseDeleteWith) throw cluster.refuseDeleteWith;
        if (!cluster.sandboxes.has(key)) throw notFound(`sandbox ${key}`);
        if (cluster.keepResourcesAfterDelete) return {};
        if (cluster.deleteDelayPolls > 0) {
          h.pendingDeletePolls.set(key, cluster.deleteDelayPolls);
        } else {
          cluster.sandboxes.delete(key);
          cluster.pods.delete(key);
        }
        return {};
      }),
    },
    core: {
      readNamespacedPod: vi.fn(async ({ namespace, name }: { namespace: string; name: string }) => {
        const key = `${namespace}/${name}`;
        const pod = cluster.pods.get(key);
        if (!pod) throw notFound(`pod ${key}`);
        return pod;
      }),
      listNamespacedPod: vi.fn(async ({ namespace }: { namespace: string }) => ({
        items: [...cluster.pods.entries()]
          .filter(([k]) => k.startsWith(`${namespace}/`))
          .map(([, v]) => v),
      })),
      deleteNamespacedPod: vi.fn(async ({ namespace, name }: { namespace: string; name: string }) => {
        const key = `${namespace}/${name}`;
        h.deleteCalls.push({ kind: "Pod", namespace, name });
        if (!cluster.keepResourcesAfterDelete) {
          cluster.pods.delete(key);
        }
        return {};
      }),
      listNamespacedEvent: vi.fn(async () => ({ items: cluster.events })),
    },
    networking: {},
    batch: {},
    rbac: {},
  })),
}));

vi.mock("../../src/tenant-orchestrator.js", () => ({ ensureTenant: vi.fn(async () => undefined) }));
vi.mock("../../src/secret-manager.js", () => ({ createPerRunSecret: vi.fn(async () => undefined) }));
vi.mock("../../src/scoped-network-egress.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/scoped-network-egress.js")>();
  return { ...actual, createScopedNetworkEgressPolicyOrReleaseWorkload: vi.fn(async () => null) };
});

import plugin from "../../src/plugin.js";

function acquire(config: Record<string, unknown> = {}) {
  return plugin.definition.onEnvironmentAcquireLease!({
    driverKey: "kubernetes",
    companyId: "company-1",
    environmentId: "env-1",
    runId: "run-1",
    config: { inCluster: true, podStartTimeoutSec: 1, ...config },
  } as never);
}

beforeEach(() => {
  cluster.sandboxes.clear();
  cluster.pods.clear();
  cluster.events = [];
  cluster.deleteDelayPolls = 0;
  cluster.refuseDeleteWith = null;
  cluster.keepResourcesAfterDelete = false;
  cluster.onCreateSandbox = undefined;
  h.pendingDeletePolls.clear();
  h.deleteCalls.length = 0;
});

describe("classifySandboxNotReady", () => {
  it("classifies an init container CrashLoopBackOff with container name and waiting reason", () => {
    expect(
      classifySandboxNotReady({
        pod: {
          metadata: { name: "pc-1" },
          status: {
            phase: "Pending",
            initContainerStatuses: [
              { name: "seed-nix", state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 40s" } } },
            ],
          },
        },
      }),
    ).toEqual({ reason: "crash_loop", detail: "seed-nix CrashLoopBackOff" });
  });

  it("classifies a main container CrashLoopBackOff", () => {
    expect(
      classifySandboxNotReady({
        pod: {
          metadata: { name: "pc-1" },
          status: {
            phase: "Running",
            containerStatuses: [
              { name: "agent", state: { waiting: { reason: "CrashLoopBackOff" } } },
            ],
          },
        },
      }),
    ).toEqual({ reason: "crash_loop", detail: "agent CrashLoopBackOff" });
  });

  it.each(["ImagePullBackOff", "ErrImagePull"] as const)("classifies %s as image_pull", (waitingReason) => {
    expect(
      classifySandboxNotReady({
        pod: {
          metadata: { name: "pc-1" },
          status: {
            containerStatuses: [{ name: "agent", state: { waiting: { reason: waitingReason } } }],
          },
        },
      }),
    ).toEqual({ reason: "image_pull", detail: `agent ${waitingReason}` });
  });

  it("classifies PodScheduled=False Unschedulable as unschedulable", () => {
    expect(
      classifySandboxNotReady({
        pod: {
          metadata: { name: "pc-1" },
          status: {
            phase: "Pending",
            conditions: [
              {
                type: "PodScheduled",
                status: "False",
                reason: "Unschedulable",
                message: "0/3 nodes are available: 3 Insufficient memory.",
              },
            ],
          },
        },
      }),
    ).toEqual({
      reason: "unschedulable",
      detail: "0/3 nodes are available: 3 Insufficient memory.",
    });
  });

  it("classifies admission refusal from a FailedCreate condition when no pod exists", () => {
    expect(
      classifySandboxNotReady({
        cr: {
          status: {
            conditions: [
              {
                type: "Ready",
                status: "False",
                reason: "FailedCreate",
                message: 'admission webhook "validate.kyverno.svc" denied the request: sandbox-memory-limit-contract',
              },
            ],
          },
        },
        pod: null,
      }),
    ).toEqual({
      reason: "admission_denied",
      detail: 'admission webhook "validate.kyverno.svc" denied the request: sandbox-memory-limit-contract',
    });
  });

  it("classifies admission refusal from the latest SandboxPodCreateFailed event when no pod exists", () => {
    expect(
      classifySandboxNotReady({
        cr: { status: { conditions: [{ type: "Ready", status: "False" }] } },
        pod: null,
        events: [
          {
            reason: "SandboxPodCreateFailed",
            message: "older refusal",
            lastTimestamp: "2026-12-03T05:40:00Z",
          },
          {
            reason: "SandboxPodCreateFailed",
            message: "sandbox-memory-limit-contract denied seed-nix init container",
            lastTimestamp: "2026-12-03T05:41:00Z",
          },
        ],
      }),
    ).toEqual({
      reason: "admission_denied",
      detail: "sandbox-memory-limit-contract denied seed-nix init container",
    });
  });

  it("falls back to not_ready with condition or container detail when no specific cause matches", () => {
    expect(
      classifySandboxNotReady({
        cr: {
          status: {
            conditions: [{ type: "Ready", status: "False", reason: "PodNotReady", message: "waiting for probes" }],
          },
        },
        pod: { metadata: { name: "pc-1" }, status: { phase: "Pending" } },
      }),
    ).toEqual({ reason: "not_ready", detail: "PodNotReady: waiting for probes" });

    expect(classifySandboxNotReady({})).toEqual({ reason: "not_ready" });
  });
});

describe("onEnvironmentAcquireLease timeout diagnosis and cleanup against fake kube client", () => {
  const envelope = (error: unknown) =>
    readEnvironmentAcquireErrorDiagnostic({ data: environmentAcquireErrorData(error) });

  it("diagnoses init-container CrashLoopBackOff, confirms Sandbox and pod are gone, and leaves zero resources behind", async () => {
    vi.useFakeTimers();
    try {
      cluster.deleteDelayPolls = 1;
      cluster.onCreateSandbox = (namespace, name) => {
        cluster.pods.set(`${namespace}/${name}`, {
          metadata: { name, uid: "pod-uid-crash" },
          status: {
            phase: "Pending",
            initContainerStatuses: [
              { name: "seed-nix", state: { waiting: { reason: "CrashLoopBackOff" } } },
            ],
          },
        });
      };

      const promise = acquire().catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(5_000);
      const err = await promise;

      expect(err).toBeInstanceOf(SandboxCrTimeoutError);
      expect((err as Error).message).toContain("did not reach Ready phase");
      expect(envelope(err)).toEqual({
        reason: "crash_loop",
        detail: "seed-nix CrashLoopBackOff",
      });
      // Release ran and confirmLeaseResourcesGone polled until both CR and pod returned 404.
      expect(h.deleteCalls.some((c) => c.kind === "Sandbox")).toBe(true);
      expect(cluster.sandboxes.size).toBe(0);
      expect(cluster.pods.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("diagnoses admission refusal from Sandbox events when no pod exists and leaves no Sandbox behind", async () => {
    vi.useFakeTimers();
    try {
      cluster.onCreateSandbox = (_namespace, name) => {
        cluster.events = [
          {
            reason: "SandboxPodCreateFailed",
            message: "admission webhook denied: sandbox-memory-limit-contract",
            involvedObject: { name, kind: "Sandbox" },
            lastTimestamp: "2026-12-03T05:45:00Z",
          },
        ];
      };

      const promise = acquire().catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(5_000);
      const err = await promise;

      expect(err).toBeInstanceOf(SandboxCrTimeoutError);
      expect(envelope(err)).toEqual({
        reason: "admission_denied",
        detail: "admission webhook denied: sandbox-memory-limit-contract",
      });
      expect(cluster.sandboxes.size).toBe(0);
      expect(cluster.pods.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the sandboxNotReady diagnostic on AggregateError.cause when release fails", async () => {
    vi.useFakeTimers();
    try {
      cluster.refuseDeleteWith = new Error("forbidden delete");
      cluster.onCreateSandbox = (namespace, name) => {
        cluster.pods.set(`${namespace}/${name}`, {
          metadata: { name, uid: "pod-uid-pull" },
          status: {
            phase: "Pending",
            containerStatuses: [
              { name: "agent", state: { waiting: { reason: "ImagePullBackOff" } } },
            ],
          },
        });
      };

      const promise = acquire().catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(5_000);
      const err = await promise;

      expect(err).toBeInstanceOf(AggregateError);
      expect(envelope(err)).toEqual({
        reason: "image_pull",
        detail: "agent ImagePullBackOff",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws AggregateError preserving sandboxNotReady when resources remain past confirmation timeout", async () => {
    vi.useFakeTimers();
    try {
      cluster.keepResourcesAfterDelete = true;
      cluster.onCreateSandbox = (namespace, name) => {
        cluster.pods.set(`${namespace}/${name}`, {
          metadata: { name, uid: "pod-uid-stuck" },
          status: {
            phase: "Pending",
            conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "Insufficient cpu" }],
          },
        });
      };

      const promise = acquire().catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(70_000);
      const err = await promise;

      expect(err).toBeInstanceOf(AggregateError);
      expect(envelope(err)).toEqual({
        reason: "unschedulable",
        detail: "Insufficient cpu",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
