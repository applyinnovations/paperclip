import { beforeEach, describe, expect, it, vi } from "vitest";

// APP-1610: an exec that cannot reach the Kubernetes API server (for example
// while it restarts during a cluster upgrade) must carry the typed
// `kubernetes_api_unavailable` code, so the host retries the run. A command
// that ran and exited non-zero must not.
const h = vi.hoisted(() => ({
  execImpl: null as null | (() => Promise<{ exitCode: number; stdout: string; stderr: string }>),
  findPodImpl: null as null | (() => Promise<string | null>),
}));

vi.mock("../../src/kube-client.js", () => ({
  createKubeConfig: vi.fn(() => ({})),
  makeKubeClients: vi.fn(() => ({})),
}));

vi.mock("../../src/sandbox-cr-orchestrator.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/sandbox-cr-orchestrator.js")>();
  return {
    ...actual,
    sandboxCrOrchestrator: {
      ...actual.sandboxCrOrchestrator,
      waitForCompletion: vi.fn(async () => undefined),
      findPod: vi.fn(async () => (h.findPodImpl ? h.findPodImpl() : "pc-api-pod")),
    },
  };
});

vi.mock("../../src/pod-exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/pod-exec.js")>();
  return {
    ...actual,
    execInPod: vi.fn(async () => h.execImpl!()),
  };
});

import plugin from "../../src/plugin.js";
import { kubernetesApiConnectionErrno } from "../../src/kubernetes-api-unavailable.js";

function execute(leaseId: string, podName: string | null = "pc-api-pod") {
  return plugin.definition.onEnvironmentExecute!({
    driverKey: "kubernetes",
    companyId: "acme",
    environmentId: "env-1",
    config: { inCluster: true, backend: "sandbox-cr" },
    lease: {
      providerLeaseId: leaseId,
      metadata: { namespace: "paperclip-acme", backend: "sandbox-cr", ...(podName ? { podName } : {}) },
    },
    command: "sh",
    args: ["-c", "mkdir -p /workspace/.paperclip-runtime/claude"],
    cwd: "/workspace",
    timeoutMs: 10_000,
  });
}

function connectRefused() {
  return Object.assign(new Error("connect ECONNREFUSED 10.96.0.1:443"), {
    code: "ECONNREFUSED", errno: -111, syscall: "connect", address: "10.96.0.1", port: 443,
  });
}

describe("onEnvironmentExecute when the Kubernetes API is unreachable", () => {
  beforeEach(() => {
    h.execImpl = null;
    h.findPodImpl = null;
  });

  it("marks an exec rejected with ECONNREFUSED 10.96.0.1:443 as kubernetes_api_unavailable", async () => {
    h.execImpl = async () => { throw connectRefused(); };
    const result = await execute("pc-api-a");
    expect(result).toMatchObject({
      exitCode: null,
      timedOut: true,
      errorCode: "kubernetes_api_unavailable",
      metadata: { kubernetesApiUnavailable: { errno: "ECONNREFUSED" } },
    });
    expect(result.stderr).toContain("connect ECONNREFUSED 10.96.0.1:443");
  });

  it("marks a failed exec WebSocket upgrade (ws ErrorEvent) as kubernetes_api_unavailable", async () => {
    h.execImpl = async () => {
      throw { type: "error", message: "connect ECONNRESET", error: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) };
    };
    const result = await execute("pc-api-b");
    expect(result.errorCode).toBe("kubernetes_api_unavailable");
  });

  it("marks a pod lookup that cannot reach the API as kubernetes_api_unavailable", async () => {
    h.findPodImpl = async () => { throw connectRefused(); };
    const result = await execute("pc-api-c", null);
    expect(result.errorCode).toBe("kubernetes_api_unavailable");
    expect(result.stderr).toContain("pod lookup");
  });

  it("keeps a command that ran and exited non-zero untyped, even when it printed ECONNREFUSED", async () => {
    h.execImpl = async () => ({ exitCode: 7, stdout: "", stderr: "curl: (7) connect ECONNREFUSED 10.96.0.1:443" });
    const result = await execute("pc-api-d");
    expect(result.exitCode).toBe(7);
    expect(result.timedOut).toBe(false);
    expect(result.errorCode).toBeUndefined();
  });

  it("keeps an exec watchdog timeout untyped", async () => {
    h.execImpl = async () => {
      throw new Error("execInPod timed out after 5000ms (pod=pc-api-pod, container=agent, cmd0=sh). The WebSocket likely dropped before the command produced a status frame.");
    };
    const result = await execute("pc-api-e");
    expect(result.timedOut).toBe(true);
    expect(result.errorCode).toBeUndefined();
  });
});

describe("kubernetesApiConnectionErrno", () => {
  it.each(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "EAI_AGAIN"])("recognises %s", (code) => {
    expect(kubernetesApiConnectionErrno(Object.assign(new Error("x"), { code }))).toBe(code);
    expect(kubernetesApiConnectionErrno(new Error("wrapped", { cause: Object.assign(new Error("y"), { code }) }))).toBe(code);
  });

  it("ignores an apiserver refusal and other errors", () => {
    expect(kubernetesApiConnectionErrno({ kind: "Status", status: "Failure", reason: "NotFound", code: 404, message: "pods not found" })).toBeNull();
    expect(kubernetesApiConnectionErrno(new Error("EPERM"))).toBeNull();
  });
});
