import { describe, expect, it } from "vitest";
import { buildHeartbeatRunStopMetadata, mergeHeartbeatRunStopMetadata } from "./heartbeat-stop-metadata.js";

describe("heartbeat stop metadata: idle after result (APP-1422)", () => {
  it.each(["idle_after_result", "idle_after_result_cleanup_unconfirmed"])("keeps %s on a succeeded run only", (stopReason) => {
    const succeeded = mergeHeartbeatRunStopMetadata(
      { stopReason, idleAfterResult: { stopped: true } },
      buildHeartbeatRunStopMetadata({ adapterType: "claude_local", adapterConfig: {}, outcome: "succeeded" }),
    );
    expect(succeeded).toMatchObject({ stopReason, timeoutFired: false });

    const failed = mergeHeartbeatRunStopMetadata(
      { stopReason },
      buildHeartbeatRunStopMetadata({ adapterType: "claude_local", adapterConfig: {}, outcome: "failed" }),
    );
    expect(failed.stopReason).toBe("adapter_failed");
  });
});
