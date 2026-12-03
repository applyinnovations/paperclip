// A Sandbox readiness wait rides out a short Kubernetes API server outage
// (kube-api-availability.ts) instead of failing the run.
import { describe, it, expect, vi } from "vitest";
import { kubeApiUnavailableReason } from "../../src/kube-api-availability.js";
import { SandboxCrTimeoutError, waitForSandboxReady } from "../../src/sandbox-cr-orchestrator.js";

function makeCr(phase: string): Record<string, unknown> {
  return { metadata: { uid: "sandbox-uid-123" }, status: { phase } };
}

describe("kubeApiUnavailableReason", () => {
  it.each([
    [Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }), "ECONNREFUSED"],
    [Object.assign(new Error("Service Unavailable"), { code: 503 }), "HTTP 503"],
    [new Error("wrapped", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) }), "ECONNRESET"],
    [Object.assign(new Error("Forbidden"), { code: 403 }), null],
    [Object.assign(new Error("not found"), { code: "ENOTFOUND" }), null],
    [new Error("connect ECONNREFUSED 10.96.0.1:443"), null],
  ])("reads only structured fields (%s)", (error, reason) => {
    expect(kubeApiUnavailableReason(error)).toBe(reason);
  });
});

describe("waitForSandboxReady through a Kubernetes API outage", () => {
  // What @kubernetes/client-node rejects with while the API server is down:
  // the fetch error carries the errno on `code` (run 5b4d9b40, 2026-12-01).
  const refused = () => Object.assign(
    new Error("request to https://10.96.0.1/apis/agents.x-k8s.io/v1beta1/namespaces/ns/sandboxes/pc-abc failed, reason: connect ECONNREFUSED 10.96.0.1:443"),
    { type: "system", errno: "ECONNREFUSED", code: "ECONNREFUSED" },
  );

  it("keeps waiting through an API server restart and reports it once each way", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(makeCr("Pending"))
      .mockRejectedValueOnce(refused())
      .mockRejectedValueOnce(refused())
      .mockRejectedValueOnce(Object.assign(new Error("Service Unavailable"), { code: 503 }))
      .mockResolvedValueOnce(makeCr("Pending"))
      .mockResolvedValueOnce(makeCr("Ready"));
    const clients = { custom: { getNamespacedCustomObject: get } };
    const onApiAvailability = vi.fn();
    const status = await waitForSandboxReady(clients as never, "ns", "pc-abc", {
      timeoutMs: 5000, pollMs: 1, onApiAvailability,
    });
    expect(status.phase).toBe("Running");
    expect(get).toHaveBeenCalledTimes(6);
    expect(onApiAvailability.mock.calls).toEqual([
      [{ available: false, reason: "ECONNREFUSED" }],
      [{ available: true, unavailableForMs: expect.any(Number) }],
    ]);
  });

  it("throws the API error, not a timeout, when the API is still unreachable at the deadline", async () => {
    const error = refused();
    const get = vi.fn().mockResolvedValueOnce(makeCr("Pending")).mockRejectedValue(error);
    const clients = { custom: { getNamespacedCustomObject: get } };
    await expect(
      waitForSandboxReady(clients as never, "ns", "pc-abc", { timeoutMs: 50, pollMs: 5 }),
    ).rejects.toBe(error);
  });

  it("times out normally when the API came back but the Sandbox never became Ready", async () => {
    const get = vi.fn().mockRejectedValueOnce(refused()).mockResolvedValue(makeCr("Pending"));
    const clients = { custom: { getNamespacedCustomObject: get } };
    await expect(
      waitForSandboxReady(clients as never, "ns", "pc-abc", { timeoutMs: 50, pollMs: 5 }),
    ).rejects.toBeInstanceOf(SandboxCrTimeoutError);
  });

  it("fails at once on an error that is not about reaching the API", async () => {
    const forbidden = Object.assign(new Error("Forbidden"), { code: 403 });
    const get = vi.fn().mockRejectedValue(forbidden);
    const clients = { custom: { getNamespacedCustomObject: get } };
    await expect(
      waitForSandboxReady(clients as never, "ns", "pc-abc", { timeoutMs: 5000, pollMs: 1 }),
    ).rejects.toBe(forbidden);
    expect(get).toHaveBeenCalledTimes(1);
  });
});
