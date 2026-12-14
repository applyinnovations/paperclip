import { expect, vi } from "vitest";

// Import after any test-specific module resets to share the route's logger.
export async function captureDownload() {
  const { logger } = await import("../middleware/logger.js");
  const log = vi.spyOn(logger, "info");
  return (expected: Record<string, unknown>, secrets: string[] = []) => {
    const calls = log.mock.calls.filter(([, msg]) => msg === "download audited");
    log.mockRestore();
    expect(calls).toEqual([[expect.objectContaining({
      event: "audit.download", outcome: "success", ...expected,
    }), "download audited"]]);
    for (const secret of secrets) expect(JSON.stringify(calls)).not.toContain(secret);
  };
}
