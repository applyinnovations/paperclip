import { describe, expect, it } from "vitest";
import {
  evaluatePodIdentity,
  isExecWithoutExitCode,
  isSandboxLostMessage,
  LostSandboxRegistry,
  sandboxLostMessage,
} from "../../src/pod-identity.js";

describe("evaluatePodIdentity", () => {
  it("accepts the pod the lease started on", () => {
    expect(evaluatePodIdentity("p", { metadata: { uid: "a" }, status: { phase: "Running" } }, "a"))
      .toEqual({ ok: true, uid: "a" });
  });

  it("flags a replacement pod under the same name", () => {
    const result = evaluatePodIdentity("p", { metadata: { uid: "b" }, status: { phase: "Running" } }, "a");
    expect(result).toMatchObject({ ok: false, kind: "replaced" });
  });

  it("flags a missing, terminating or stopped pod", () => {
    expect(evaluatePodIdentity("p", null, "a")).toMatchObject({ ok: false, kind: "gone" });
    expect(evaluatePodIdentity("p", { metadata: { uid: "a", deletionTimestamp: "t" } }, "a"))
      .toMatchObject({ ok: false, kind: "terminating" });
    expect(evaluatePodIdentity("p", { metadata: { uid: "a" }, status: { phase: "Failed" } }, "a"))
      .toMatchObject({ ok: false, kind: "stopped" });
  });

  it("checks only liveness when the lease has no recorded UID", () => {
    expect(evaluatePodIdentity("p", { metadata: { uid: "b" }, status: { phase: "Running" } }, null))
      .toEqual({ ok: true, uid: "b" });
  });
});

describe("sandbox-lost messages", () => {
  it("round-trips the marker", () => {
    expect(isSandboxLostMessage(sandboxLostMessage("pod gone"))).toBe(true);
    expect(isSandboxLostMessage("exit code 1")).toBe(false);
  });

  it("recognises the exec-without-exit-code diagnostic", () => {
    expect(isExecWithoutExitCode("Kubernetes exec failed without a command exit code (x); ...")).toBe(true);
    expect(isExecWithoutExitCode("command not found")).toBe(false);
  });
});

describe("LostSandboxRegistry", () => {
  it("keeps the first reason, forgets on release and stays bounded", () => {
    const registry = new LostSandboxRegistry(2);
    registry.mark("a", "first");
    registry.mark("a", "second");
    expect(registry.reason("a")).toBe("first");
    registry.mark("b", "b");
    registry.mark("c", "c");
    expect(registry.reason("a")).toBeNull();
    registry.forget("b");
    expect(registry.reason("b")).toBeNull();
    expect(registry.reason("c")).toBe("c");
  });
});
