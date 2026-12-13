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
  // The Sandbox CR (null: deleted) and a pod-read failure that is not a 404.
  sandbox: null as { spec: { shutdownTime: string } } | null,
  podReadError: null as Error | null,
  // When set, pod reads start failing with this error during the exec.
  podReadErrorDuringExec: null as Error | null,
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
        if (h.podReadError) throw h.podReadError;
        if (!h.pod) throw Object.assign(new Error("not found"), { code: 404 });
        return h.pod;
      }),
    },
    custom: {
      getNamespacedCustomObject: vi.fn(async () => {
        if (!h.sandbox) throw Object.assign(new Error("not found"), { code: 404 });
        return h.sandbox;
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
      if (h.podReadErrorDuringExec) h.podReadError = h.podReadErrorDuringExec;
      if (h.execError) throw h.execError;
      return h.execResult;
    }),
  };
});

import plugin from "../../src/plugin.js";
import { SANDBOX_LOST_MARKER } from "../../src/pod-identity.js";

function execute(
  leaseId: string,
  podUid: string | null = "pod-uid-1",
  extraMetadata: Record<string, unknown> = {},
) {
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
        ...extraMetadata,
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
  h.sandbox = null;
  h.podReadError = null;
  h.podReadErrorDuringExec = null;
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

  // APP-2720: the post-run git-delta export hit a pod that was already gone.
  // The exec upgrade fails at once with a 404; that must come back as a
  // sandbox loss, not as a `timedOut` result the host labels with the whole
  // 600 s restore budget.
  it("reports the loss, not a timeout, when the exec upgrade 404s because the pod is gone", async () => {
    await execute("pc-lost-export-404");
    h.execError = new Error("Unexpected server response: 404");
    h.pod = null;
    const result = await execute("pc-lost-export-404");
    expect(result.exitCode).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(result.stderr).toContain(SANDBOX_LOST_MARKER);
    expect(result.metadata).toMatchObject({ sandboxLost: { workspaceExportable: false } });

    // Later execs on the lease (the export's retries) fail fast without exec'ing.
    const callsAfterLoss = h.execCalls;
    const retry = await execute("pc-lost-export-404");
    expect(retry.stderr).toContain(SANDBOX_LOST_MARKER);
    expect(h.execCalls).toBe(callsAfterLoss);
  });

  // APP-1691: an expired Sandbox read as a 600 s timeout. The loss must name
  // its cause, with the shutdownTime that passed.
  it("names an expired Sandbox and its shutdownTime when the pod is gone", async () => {
    await execute("pc-lost-expired");
    h.execError = new Error("Unexpected server response: 404");
    h.pod = null;
    h.sandbox = { spec: { shutdownTime: "2026-12-01T14:42:10Z" } };
    const result = await execute("pc-lost-expired");
    expect(result.timedOut).toBe(false);
    expect(result.stderr).toContain(
      "Sandbox pod pc-lost no longer exists (Sandbox expired at 2026-12-01T14:42:10.000Z)",
    );
    // Later execs repeat the same named cause without exec'ing.
    const again = await execute("pc-lost-expired");
    expect(again.stderr).toContain("Sandbox expired at 2026-12-01T14:42:10.000Z");
  });

  it("says the Sandbox expired or was deleted when the Sandbox is gone too", async () => {
    await execute("pc-lost-deleted");
    h.execError = new Error("Unexpected server response: 404");
    h.pod = null;
    const result = await execute("pc-lost-deleted", "pod-uid-1", { shutdownTime: "2999-01-01T00:00:00.000Z" });
    expect(result.stderr).toContain("Sandbox pod pc-lost no longer exists (Sandbox expired or was deleted)");
  });

  it("reports the loss, not a timeout, on an exec 404 even when the pod read fails", async () => {
    await execute("pc-lost-404-read-error");
    h.execError = new Error("Unexpected server response: 404");
    h.podReadErrorDuringExec = Object.assign(new Error("etcd unavailable"), { code: 500 });
    const result = await execute("pc-lost-404-read-error");
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toContain(SANDBOX_LOST_MARKER);
    expect(result.stderr).toContain("no longer exists");
  });

  it("still reports an unconfirmed non-404 exec failure as a timeout", async () => {
    await execute("pc-lost-unconfirmed");
    h.execError = new Error("WebSocket closed");
    h.podReadErrorDuringExec = Object.assign(new Error("etcd unavailable"), { code: 500 });
    const result = await execute("pc-lost-unconfirmed");
    expect(result.timedOut).toBe(true);
    expect(result.stderr).not.toContain(SANDBOX_LOST_MARKER);
  });

  it("never execs into a replaced pod when the pre-exec pod read fails", async () => {
    await execute("pc-lost-replaced-read-error");
    expect(h.execCalls).toBe(1);
    // The pod is replaced under the same name, and the identity read fails.
    h.pod = { metadata: { uid: "pod-uid-2" }, status: { phase: "Running" } };
    h.podReadError = Object.assign(new Error("etcd unavailable"), { code: 500 });
    await expect(execute("pc-lost-replaced-read-error")).rejects.toThrow("etcd unavailable");
    expect(h.execCalls).toBe(1);
    // Not marked lost: once the API answers, the replacement is reported.
    h.podReadError = null;
    const result = await execute("pc-lost-replaced-read-error");
    expect(result.stderr).toContain(SANDBOX_LOST_MARKER);
    expect(result.stderr).toContain("was replaced");
    expect(h.execCalls).toBe(1);
  });

  it("fails the first exec on a lease when the pod read fails, rather than run unverified", async () => {
    h.podReadError = Object.assign(new Error("etcd unavailable"), { code: 500 });
    await expect(execute("pc-lost-read-error-first")).rejects.toThrow("etcd unavailable");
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

  it("reports a run the preStop hook stopped, and still runs the workspace export", async () => {
    // APP-2708: the pod is being deleted; its preStop hook sent SIGTERM to the
    // run and holds the container so the host can export the workspace.
    await execute("pc-lost-prestop");
    h.pod = {
      metadata: { uid: "pod-uid-1", deletionTimestamp: "2026-12-03T11:40:21Z" },
      status: { phase: "Running", containerStatuses: [{ name: "agent", state: { running: {} } }] },
    } as typeof h.pod;
    h.execResult = { exitCode: 143, stdout: "partial", stderr: "Terminated\n" };
    const run = await execute("pc-lost-prestop");
    expect(run.exitCode).toBeNull();
    expect(run.stdout).toBe("partial");
    expect(run.stderr).toContain(SANDBOX_LOST_MARKER);
    expect(run.stderr).toContain("is terminating");
    expect(run.metadata).toMatchObject({ sandboxLost: { workspaceExportable: true } });

    // The export runs in the same, still-held container.
    const callsBeforeExport = h.execCalls;
    h.execResult = { exitCode: 0, stdout: "bundle", stderr: "" };
    const exported = await execute("pc-lost-prestop");
    expect(exported.exitCode).toBe(0);
    expect(exported.stdout).toBe("bundle");
    expect(h.execCalls).toBe(callsBeforeExport + 1);
  });

  it("lets a fresh worker export from a terminating pod that is still the lease's own", async () => {
    h.pod = {
      metadata: { uid: "pod-uid-1", deletionTimestamp: "2026-12-03T11:40:21Z" },
      status: { phase: "Running", containerStatuses: [{ name: "agent", state: { running: {} } }] },
    } as typeof h.pod;
    const result = await execute("pc-lost-prestop-fresh-worker");
    expect(result.exitCode).toBe(0);
    expect(h.execCalls).toBe(1);
  });

  it("treats a terminating pod whose container has stopped as lost for good", async () => {
    await execute("pc-lost-stopped");
    h.pod = {
      metadata: { uid: "pod-uid-1", deletionTimestamp: "2026-12-03T11:40:21Z" },
      status: { phase: "Running", containerStatuses: [{ name: "agent", state: {} }] },
    } as typeof h.pod;
    h.execResult = { exitCode: 1, stdout: "", stderr: EXEC_FAILED_STDERR };
    const lost = await execute("pc-lost-stopped");
    expect(lost.stderr).toContain("its container has stopped");
    expect(lost.metadata).toMatchObject({ sandboxLost: { workspaceExportable: false } });
    const callsAfterLoss = h.execCalls;
    await execute("pc-lost-stopped");
    expect(h.execCalls).toBe(callsAfterLoss);
  });

  it("leaves a command killed by a signal alone while the pod is healthy", async () => {
    await execute("pc-lost-signal-healthy");
    h.execResult = { exitCode: 137, stdout: "", stderr: "Killed\n" };
    const result = await execute("pc-lost-signal-healthy");
    expect(result.exitCode).toBe(137);
    expect(result.stderr).not.toContain(SANDBOX_LOST_MARKER);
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
