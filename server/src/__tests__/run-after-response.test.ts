import { describe, expect, it, vi } from "vitest";

const mockWarn = vi.hoisted(() => vi.fn());
vi.mock("../middleware/logger.js", () => ({ logger: { warn: mockWarn } }));

import { runAfterResponse } from "../services/run-after-response.js";

describe("runAfterResponse", () => {
  it("returns before the work starts and runs it afterwards", async () => {
    const work = vi.fn(async () => {});
    runAfterResponse("test work", { approvalId: "a-1" }, work);
    expect(work).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(1));
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it("logs a failure with its context instead of throwing", async () => {
    const err = new Error("wakeup failed");
    runAfterResponse("test work", { approvalId: "a-2" }, async () => {
      throw err;
    });
    await vi.waitFor(() =>
      expect(mockWarn).toHaveBeenCalledWith(
        { err, approvalId: "a-2" },
        "failed to run test work after the response",
      ),
    );
  });
});
