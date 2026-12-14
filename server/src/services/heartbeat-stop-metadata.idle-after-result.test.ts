import { describe, expect, it } from "vitest";
import { buildHeartbeatRunStopMetadata, mergeHeartbeatRunStopMetadata } from "./heartbeat-stop-metadata.js";

describe("heartbeat stop metadata: idle after result (APP-1422)", () => {
  it("keeps the adapter's idle_after_result stop reason on a succeeded run only", () => {
    const succeeded = mergeHeartbeatRunStopMetadata(
      { stopReason: "idle_after_result", idleAfterResult: { stopped: true } },
      buildHeartbeatRunStopMetadata({ adapterType: "claude_local", adapterConfig: {}, outcome: "succeeded" }),
    );
    expect(succeeded).toMatchObject({ stopReason: "idle_after_result", timeoutFired: false });

    const failed = mergeHeartbeatRunStopMetadata(
      { stopReason: "idle_after_result" },
      buildHeartbeatRunStopMetadata({ adapterType: "claude_local", adapterConfig: {}, outcome: "failed" }),
    );
    expect(failed.stopReason).toBe("adapter_failed");
  });
});
