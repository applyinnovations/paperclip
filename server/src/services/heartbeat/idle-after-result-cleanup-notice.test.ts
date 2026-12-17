import type { Db, heartbeatRuns } from "@paperclipai/db";
import { describe, expect, it, vi } from "vitest";
import { classifyContinuationFailure } from "../recovery/service.js";
import { recordIdleCleanupNotice } from "./idle-after-result-cleanup-notice.js";
import { providerResourceDispositionForTerminalRun } from "./run-control.js";

const idleAfterResult = {
  cleanupConfirmed: false, cleanupFailureReason: "proc_unavailable",
  cleanupDiagnostic: "/proc is unavailable on Darwin", survivingProcesses: null,
};

function fixture(stopped = true) {
  const run: Partial<typeof heartbeatRuns.$inferSelect> = {
    id: "run-1", companyId: "company-1", agentId: "agent-1", status: "succeeded", issueId: "issue-1",
    contextSnapshot: { executionWorkspaceId: "workspace-1" },
  };
  const limit = vi.fn().mockResolvedValueOnce([{ unconfirmed: true }, { unconfirmed: false }])
    .mockResolvedValueOnce(stopped ? [{ id: "lease" }] : []);
  const query = { from: () => query, where: () => query, orderBy: () => query, limit };
  const db = { select: () => query } as unknown as Db;
  const appendRunEvent = vi.fn();
  const addComment = vi.fn();
  const input = {
    run: run as typeof heartbeatRuns.$inferSelect, issueId: run.issueId!, resultJson: { idleAfterResult }, sandboxDisposition: "stop_and_retain" as const,
    appendRunEvent, issuesSvc: { addComment },
  };
  return { db, input, limit, appendRunEvent, addComment };
}

describe("idle cleanup settlement", () => {
  it("prevents warm reuse even for successful runs and preserves explicit removal", () => {
    const evidence = { idleAfterResult };
    expect(providerResourceDispositionForTerminalRun("keep_running", "succeeded", evidence)).toBe("stop_and_retain");
    expect(providerResourceDispositionForTerminalRun(undefined, "succeeded", evidence)).toBe("stop_and_retain");
    expect(providerResourceDispositionForTerminalRun("destroy", "succeeded", evidence)).toBe("destroy");
    expect(providerResourceDispositionForTerminalRun("keep_running", "succeeded", {
      idleAfterResult: { cleanupConfirmed: true },
    })).toBe("keep_running");
  });

  it("does not retry a cleanup failure without a successful result", () => {
    const { input } = fixture();
    expect(classifyContinuationFailure({
      ...input.run, status: "failed", errorCode: "idle_after_result_cleanup_failed",
    })).toMatchObject({ kind: "non_retryable", maxAttempts: 0 });
  });

  it("records a warning and reports repeated failures after lease settlement", async () => {
    const { db, input, appendRunEvent, addComment, limit } = fixture();
    const publish = await recordIdleCleanupNotice(db, input);
    expect(appendRunEvent).toHaveBeenCalledWith(input.run, expect.objectContaining({
      eventType: "idle_after_result_cleanup_unconfirmed", level: "warn",
      payload: {
        runId: "run-1", issueId: "issue-1", executionWorkspaceId: "workspace-1", resultPreserved: true,
        cleanupFailureReason: "proc_unavailable", cleanupDiagnostic: idleAfterResult.cleanupDiagnostic,
        survivingProcesses: null, sandboxDisposition: "stop_and_retain",
      },
    }));
    expect(addComment).not.toHaveBeenCalled();
    await publish!();
    expect(limit).toHaveBeenCalledWith(9);
    expect(addComment).toHaveBeenCalledWith("issue-1", expect.any(String), { runId: "run-1" }, {
      authorType: "system", presentation: {
        kind: "system_notice", tone: "warning", density: "compact", title: expect.any(String), detailsDefaultOpen: false,
      },
    });
    for (const text of ["Darwin", "proc_unavailable", "run-1", "workspace-1", "result and comments were preserved",
      "stop_and_retain", "stopped cleanly", "2 recent runs", "Use a sandbox with /proc"]) {
      expect(addComment.mock.calls[0]![1]).toContain(text);
    }
  });

  it("does not claim a pending stop succeeded and tolerates notice errors", async () => {
    const { db, input, addComment } = fixture(false);
    input.run.status = "failed";
    addComment.mockRejectedValueOnce(new Error("comment unavailable"));
    const publish = await recordIdleCleanupNotice(db, input);
    await expect(publish!()).resolves.toBeUndefined();
    expect(addComment.mock.calls[0]![1]).toContain("No successful result");
    expect(addComment.mock.calls[0]![1]).toContain("is unconfirmed");
  });

  it("skips confirmed cleanup", async () => {
    const { db, input, appendRunEvent } = fixture();
    expect(await recordIdleCleanupNotice(db, {
      ...input, resultJson: { idleAfterResult: { cleanupConfirmed: true } },
    })).toBeUndefined();
    expect(appendRunEvent).not.toHaveBeenCalled();
  });
});
