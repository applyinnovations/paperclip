import { describe, expect, it, vi } from "vitest";
import type { KubeClients } from "../../src/kube-client.js";
import { describeGoneSandboxCause, isExecPodNotFoundError } from "../../src/sandbox-gone.js";

const NOW = Date.parse("2026-12-01T14:42:52Z");

function clientsReturning(read: () => Promise<unknown>): KubeClients {
  return { custom: { getNamespacedCustomObject: vi.fn(read) } } as unknown as KubeClients;
}

const notFound = () => Promise.reject(Object.assign(new Error("sandboxes not found"), { code: 404 }));

describe("isExecPodNotFoundError", () => {
  it("recognises the exec WebSocket upgrade refused with 404", () => {
    expect(isExecPodNotFoundError(new Error("Unexpected server response: 404"))).toBe(true);
    expect(isExecPodNotFoundError({ code: 404 })).toBe(true);
  });

  it("does not treat other exec failures as a missing pod", () => {
    expect(isExecPodNotFoundError(new Error("Unexpected server response: 500"))).toBe(false);
    expect(isExecPodNotFoundError(new Error("WebSocket closed"))).toBe(false);
    expect(isExecPodNotFoundError(undefined)).toBe(false);
  });
});

describe("describeGoneSandboxCause", () => {
  it("names the Sandbox's past shutdownTime when the Sandbox is still readable", async () => {
    const cause = await describeGoneSandboxCause({
      clients: clientsReturning(async () => ({ spec: { shutdownTime: "2026-12-01T14:42:10Z" } })),
      namespace: "ns",
      sandboxName: "sb",
      leaseMetadata: {},
      nowMs: NOW,
    });
    expect(cause).toBe("(Sandbox expired at 2026-12-01T14:42:10.000Z)");
  });

  it("does not claim expiry for a shutdownTime still in the future", async () => {
    const cause = await describeGoneSandboxCause({
      clients: clientsReturning(async () => ({ spec: { shutdownTime: "2026-12-01T15:42:10Z" } })),
      namespace: "ns",
      sandboxName: "sb",
      leaseMetadata: {},
      nowMs: NOW,
    });
    expect(cause).toBe("(Sandbox expired or was deleted)");
  });

  it("falls back to the lease's recorded shutdownTime once the Sandbox is deleted", async () => {
    const cause = await describeGoneSandboxCause({
      clients: clientsReturning(notFound),
      namespace: "ns",
      sandboxName: "sb",
      leaseMetadata: { shutdownTime: "2026-12-01T14:42:10.000Z" },
      nowMs: NOW,
    });
    expect(cause).toBe("(Sandbox expired at 2026-12-01T14:42:10.000Z and was deleted)");
  });

  it("ignores the recorded shutdownTime of a lease whose deadline is renewed", async () => {
    const cause = await describeGoneSandboxCause({
      clients: clientsReturning(notFound),
      namespace: "ns",
      sandboxName: "sb",
      leaseMetadata: { shutdownTime: "2026-12-01T14:42:10.000Z", renewShutdownTime: true },
      nowMs: NOW,
    });
    expect(cause).toBe("(Sandbox expired or was deleted)");
  });

  it("returns the generic cause on an API error instead of throwing", async () => {
    const cause = await describeGoneSandboxCause({
      clients: clientsReturning(() => Promise.reject(Object.assign(new Error("boom"), { code: 500 }))),
      namespace: "ns",
      sandboxName: "sb",
      leaseMetadata: { shutdownTime: "2026-12-01T14:42:10.000Z" },
      nowMs: NOW,
    });
    expect(cause).toBe("(Sandbox expired or was deleted)");
  });
});
