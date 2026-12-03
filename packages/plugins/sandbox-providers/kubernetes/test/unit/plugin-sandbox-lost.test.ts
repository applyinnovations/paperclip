import { beforeEach, describe, expect, it, vi } from "vitest";

// APP-2679: a Sandbox pod deleted mid-run (preemption, eviction, shutdownTime)
// is recreated by the controller under the same name, empty. The plugin must
// report the loss, and never run another command in the replacement pod.
const h = vi.hoisted(() => ({
  pod: { metadata: { uid: "pod-uid-1" } as Record<string, unknown>, status: { phase: "Running" } } as
    | { metadata: Record<string, unknown>; status: { phase: string } }
    | null,
  execCalls: 0,
  execResult: { exitCode: 0, stdout: "ok", stderr: "" } as { exitCode: number; stdout: string; stderr: string },
  execError: null as Error | null,
  syncCalls: 0,
  // When set, the pod the exec runs in goes away during the exec: the next
  // pod read sees this instead (undefined = no change).
  podDuringExec: undefined as undefined | { metadata: Record<string, unknown>; status: { phase: string } } | null,
}));

vi.mock("../../src/file-sync.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/file-sync.js")>();
  const sync = vi.fn(async () => {
    h.syncCalls += 1;
    return { operations: [] };
  });
  return { ...actual, performSyncIn: sync, performSyncOut: sync };
});

vi.mock("../../src/kube-client.js", () => ({
  createKubeConfig: vi.fn(() => ({})),
  makeKubeClients: vi.fn(() => ({
    core: {
      readNamespacedPod: vi.fn(async () => {
        if (!h.pod) throw Object.assign(new Error("not found"), { code: 404 });
        return h.pod;
      }),
    },
  })),
}));

vi.mock("../../src/sandbox-cr-orchestrator.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/sandbox-cr-orchestrator.js")>();
  return {
    ...actual,
    sandboxCrOrchestrator: {
      ...actual.sandboxCrOrchestrator,
      waitForCompletion: vi.fn(async () => undefined),
      findPod: vi.fn(async () => "pc-lost"),
    },
  };
});

vi.mock("../../src/pod-exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/pod-exec.js")>();
  return {
    ...actual,
    execInPod: vi.fn(async () => {
      h.execCalls += 1;
      if (h.podDuringExec !== undefined) h.pod = h.podDuringExec;
      if (h.execError) throw h.execError;
      return h.execResult;
    }),
  };
});

import plugin from "../../src/plugin.js";
import { SANDBOX_LOST_MARKER } from "../../src/pod-identity.js";

function execute(leaseId: string, podUid: string | null = "pod-uid-1") {
  return plugin.definition.onEnvironmentExecute!({
    driverKey: "kubernetes",
    companyId: "acme",
    environmentId: "env-1",
    config: { inCluster: true, backend: "sandbox-cr" },
    lease: {
      providerLeaseId: leaseId,
      metadata: {
        namespace: "paperclip-acme",
        podName: "pc-lost",
        backend: "sandbox-cr",
        ...(podUid ? { podUid } : {}),
      },
    },
    command: "sh",
    args: ["-c", "true"],
    cwd: "/workspace",
    timeoutMs: 10_000,
  });
}

const EXEC_FAILED_STDERR =
  'Kubernetes exec failed without a command exit code (Failure: container not found ("agent")); ' +
  "the sandbox container may have been evicted or killed.\n";

beforeEach(() => {
  h.pod = { metadata: { uid: "pod-uid-1" }, status: { phase: "Running" } };
  h.execCalls = 0;
  h.execResult = { exitCode: 0, stdout: "ok", stderr: "" };
  h.execError = null;
  h.syncCalls = 0;
  h.podDuringExec = undefined;
});

function syncOut(leaseId: string) {
  return plugin.definition.onEnvironmentSyncOut!({
    driverKey: "kubernetes",
    companyId: "acme",
    environmentId: "env-1",
    config: { inCluster: true, backend: "sandbox-cr" },
    lease: {
      providerLeaseId: leaseId,
      metadata: {
        namespace: "paperclip-acme",
        podName: "pc-lost",
        backend: "sandbox-cr",
        podUid: "pod-uid-1",
        remoteCwd: "/workspace",
      },
    },
    operations: [],
  });
}

describe("onEnvironmentExecute when the sandbox pod is lost", () => {
  it("runs normally while the lease's own pod is alive", async () => {
    const result = await execute("pc-lost-alive");
    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain(SANDBOX_LOST_MARKER);
    expect(h.execCalls).toBe(1);
  });

  it("reports the loss when the container dies mid-exec and the pod is gone", async () => {
    await execute("pc-lost-gone");
    h.execResult = { exitCode: 1, stdout: "partial", stderr: EXEC_FAILED_STDERR };
    h.podDuringExec = null;
    const result = await execute("pc-lost-gone");
    expect(result.exitCode).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(result.stdout).toBe("partial");
    expect(result.stderr).toContain(SANDBOX_LOST_MARKER);
    expect(result.stderr).toContain("no longer exists");
    expect(result.metadata).toMatchObject({ sandboxLost: { reason: expect.stringContaining("no longer exists") } });
  });

  it("never execs into the replacement pod the controller recreates under the same name", async () => {
    await execute("pc-lost-replaced");
    h.execResult = { exitCode: 1, stdout: "", stderr: EXEC_FAILED_STDERR };
    h.podDuringExec = { metadata: { uid: "pod-uid-2" }, status: { phase: "Running" } };
    const lost = await execute("pc-lost-replaced");
    expect(lost.stderr).toMatch(/was replaced \(uid pod-uid-1 -> pod-uid-2\)/);
    const callsAfterLoss = h.execCalls;

    // The replacement pod is healthy, but it is not this lease's sandbox.
    h.podDuringExec = undefined;
    h.execResult = { exitCode: 0, stdout: "ok", stderr: "" };
    const next = await execute("pc-lost-replaced");
    expect(next.exitCode).toBeNull();
    expect(next.stderr).toContain(SANDBOX_LOST_MARKER);
    expect(h.execCalls).toBe(callsAfterLoss);
  });

  it("refuses a healthy replacement pod after readiness is cached, without exec'ing into it", async () => {
    // First command succeeds on the lease's own pod and caches readiness.
    const first = await execute("pc-lost-cached");
    expect(first.exitCode).toBe(0);
    expect(h.execCalls).toBe(1);

    // Between commands the pod is deleted and recreated, healthy, under the
    // same name. Exec into it would succeed: nothing in the exec reveals it.
    h.pod = { metadata: { uid: "pod-uid-2" }, status: { phase: "Running" } };
    const next = await execute("pc-lost-cached");
    expect(next.exitCode).toBeNull();
    expect(next.stderr).toContain(SANDBOX_LOST_MARKER);
    expect(next.stderr).toMatch(/was replaced \(uid pod-uid-1 -> pod-uid-2\)/);
    expect(next.metadata).toMatchObject({ sandboxLost: { reason: expect.stringContaining("was replaced") } });
    expect(h.execCalls).toBe(1);
  });

  it("refuses a pod deleted between commands after readiness is cached", async () => {
    await execute("pc-lost-cached-gone");
    h.pod = null;
    const next = await execute("pc-lost-cached-gone");
    expect(next.stderr).toContain(SANDBOX_LOST_MARKER);
    expect(next.stderr).toContain("no longer exists");
    expect(h.execCalls).toBe(1);
  });

  it("refuses a replaced pod on the first exec of a fresh worker", async () => {
    h.pod = { metadata: { uid: "pod-uid-2" }, status: { phase: "Running" } };
    const result = await execute("pc-lost-fresh-worker");
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toContain(SANDBOX_LOST_MARKER);
    expect(h.execCalls).toBe(0);
  });

  it("reports the loss when the exec WebSocket drops because the pod is terminating", async () => {
    await execute("pc-lost-terminating");
    h.execError = new Error("WebSocket closed");
    h.podDuringExec = { metadata: { uid: "pod-uid-1", deletionTimestamp: "2026-12-03T11:40:21Z" }, status: { phase: "Running" } };
    const result = await execute("pc-lost-terminating");
    expect(result.timedOut).toBe(false);
    expect(result.stderr).toContain("is terminating");
  });

  it("keeps an ordinary exec failure when the pod is still the lease's own", async () => {
    await execute("pc-lost-transient");
    h.execResult = { exitCode: 1, stdout: "", stderr: EXEC_FAILED_STDERR };
    const result = await execute("pc-lost-transient");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).not.toContain(SANDBOX_LOST_MARKER);
  });

  it("still detects a lost pod on a lease recorded before pod UIDs were", async () => {
    await execute("pc-lost-legacy", null);
    h.execResult = { exitCode: 1, stdout: "", stderr: EXEC_FAILED_STDERR };
    h.podDuringExec = null;
    const result = await execute("pc-lost-legacy", null);
    expect(result.stderr).toContain(SANDBOX_LOST_MARKER);
  });
});

describe("native file sync when the sandbox pod is lost", () => {
  it("syncs while the lease's own pod is alive", async () => {
    await syncOut("pc-sync-alive");
    expect(h.syncCalls).toBe(1);
  });

  it("refuses to sync out of a replacement pod after readiness is cached", async () => {
    // An exec caches readiness for the lease, then a sync succeeds on it.
    await execute("pc-sync-cached");
    await syncOut("pc-sync-cached");
    expect(h.syncCalls).toBe(1);

    h.pod = { metadata: { uid: "pod-uid-2" }, status: { phase: "Running" } };
    await expect(syncOut("pc-sync-cached")).rejects.toThrow(SANDBOX_LOST_MARKER);
    expect(h.syncCalls).toBe(1);

    // The loss is recorded for the lease: execs fail fast too.
    const callsBefore = h.execCalls;
    const next = await execute("pc-sync-cached");
    expect(next.stderr).toContain(SANDBOX_LOST_MARKER);
    expect(h.execCalls).toBe(callsBefore);
  });
});
