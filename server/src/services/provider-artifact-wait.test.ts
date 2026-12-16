import { expect, it } from "vitest";
import { accountingForScheduledRetry } from "./execution-recovery-attempt.js";
import { artifactWaitDecision, PROVIDER_ARTIFACT_WAIT_RETRY_REASON } from "./provider-artifact-wait.js";

const identity = { environmentId: "env", environmentName: null, providerPackDigest: "pack", runtimeImageDigest: "image", sandboxAdapterType: null };
it("bounds uncharged probes by elapsed time and distinct pack/image pairs", () => {
  const first = artifactWaitDecision(identity, null, new Date(0));
  expect(first.delayMs).toBe(600_000);
  expect(accountingForScheduledRetry({}, PROVIDER_ARTIFACT_WAIT_RETRY_REASON, 1)).toMatchObject({
    failureRetries: 0, providerArtifactWaits: 1,
  });
  expect(artifactWaitDecision(identity, first.wait, new Date(3599999)).delayMs).toBe(1);
  expect(artifactWaitDecision(identity, first.wait, new Date(3600000)).reason).toBe("alert_window");
  for (const change of [{ providerPackDigest: "new" }, { runtimeImageDigest: "new" }]) {
    expect(artifactWaitDecision({ ...identity, ...change }, first.wait, new Date(1)).reason).toBe("distinct_digests");
  }
});
