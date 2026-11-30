import { describe, expect, it } from "vitest";
import { resolveSandboxPodShutdownAt } from "./environment-execution-target.js";

// APP-859: the adapter stops the agent before the sandbox pod's shutdown, so
// the target must carry the earliest known shutdown time.
describe("resolveSandboxPodShutdownAt", () => {
  it("uses the provider shutdown time from the lease metadata", () => {
    expect(resolveSandboxPodShutdownAt(null, { shutdownAt: "2026-11-30T04:00:00.000Z" })).toBe("2026-11-30T04:00:00.000Z");
  });

  it("takes the earlier of the attested expiry and the provider shutdown time", () => {
    expect(resolveSandboxPodShutdownAt(new Date("2026-11-30T03:30:00.000Z"), { shutdownAt: "2026-11-30T04:00:00.000Z" }))
      .toBe("2026-11-30T03:30:00.000Z");
    expect(resolveSandboxPodShutdownAt("2026-11-30T05:00:00.000Z", { shutdownAt: "2026-11-30T04:00:00.000Z" }))
      .toBe("2026-11-30T04:00:00.000Z");
  });

  it("is null when no shutdown time is known or it does not parse", () => {
    expect(resolveSandboxPodShutdownAt(null, null)).toBeNull();
    expect(resolveSandboxPodShutdownAt(undefined, { shutdownAt: "soon" })).toBeNull();
    expect(resolveSandboxPodShutdownAt(null, { shutdownAt: 123 })).toBeNull();
  });
});
