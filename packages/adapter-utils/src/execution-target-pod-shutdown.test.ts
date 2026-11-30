import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_REMOTE_SANDBOX_ADAPTER_TIMEOUT_SEC,
  SANDBOX_POD_SHUTDOWN_HEADROOM_MS,
  formatAdapterExecutionTimeoutErrorMessage,
  formatSandboxRunDeadlineNote,
  parseAdapterExecutionTarget,
  remainingSandboxRunBudgetMs,
  resolveAdapterExecutionTargetTimeout,
  sandboxRunDeadlineAt,
  type AdapterSandboxExecutionTarget,
} from "./execution-target.js";

// APP-859: the Kubernetes sandbox pod is shut down 60 min after lease acquire,
// while the sandbox adapter default timeout is 4 h, so the agent was killed
// with the pod and post-run restore failed against a dead sandbox.
const NOW = Date.parse("2026-11-30T03:00:00.000Z");
const sandbox = (podShutdownAt?: string | null): AdapterSandboxExecutionTarget => ({
  kind: "remote",
  transport: "sandbox",
  remoteCwd: "/workspace",
  ...(podShutdownAt !== undefined ? { podShutdownAt } : {}),
});

describe("sandbox pod shutdown deadline", () => {
  afterEach(() => vi.useRealTimers());

  it("cuts the sandbox default timeout to end before the pod shuts down", () => {
    vi.useFakeTimers({ now: NOW });
    const target = sandbox(new Date(NOW + 60 * 60_000).toISOString());
    const resolved = resolveAdapterExecutionTargetTimeout(target, 0);
    expect(resolved).toEqual({
      timeoutSec: (60 * 60_000 - SANDBOX_POD_SHUTDOWN_HEADROOM_MS) / 1000,
      source: "sandbox_pod_shutdown",
    });
    expect(formatAdapterExecutionTimeoutErrorMessage(resolved)).toContain("before the sandbox pod shuts down");
  });

  it("also cuts a configured timeout that outlives the pod, and an explicit no-timeout", () => {
    vi.useFakeTimers({ now: NOW });
    const target = sandbox(new Date(NOW + 60 * 60_000).toISOString());
    expect(resolveAdapterExecutionTargetTimeout(target, 7_200).source).toBe("sandbox_pod_shutdown");
    expect(resolveAdapterExecutionTargetTimeout(target, -1)).toEqual({
      timeoutSec: 3_300,
      source: "sandbox_pod_shutdown",
    });
  });

  it("keeps a configured timeout that already ends before the deadline", () => {
    vi.useFakeTimers({ now: NOW });
    const target = sandbox(new Date(NOW + 60 * 60_000).toISOString());
    expect(resolveAdapterExecutionTargetTimeout(target, 900)).toEqual({ timeoutSec: 900, source: "configured" });
  });

  it("changes nothing when the pod shutdown time is unknown or unparseable", () => {
    for (const target of [sandbox(), sandbox(null), sandbox("not a date")]) {
      expect(remainingSandboxRunBudgetMs(target)).toBeNull();
      expect(sandboxRunDeadlineAt(target)).toBeNull();
      expect(resolveAdapterExecutionTargetTimeout(target, 0)).toEqual({
        timeoutSec: DEFAULT_REMOTE_SANDBOX_ADAPTER_TIMEOUT_SEC,
        source: "sandbox_default",
      });
    }
    expect(remainingSandboxRunBudgetMs({ kind: "local" })).toBeNull();
  });

  it("never cuts a run below one minute on a nearly expired lease", () => {
    expect(remainingSandboxRunBudgetMs(sandbox(new Date(NOW + 2 * 60_000).toISOString()), NOW)).toBe(60_000);
  });

  it("reports the deadline as shutdown minus headroom", () => {
    const shutdown = NOW + 60 * 60_000;
    expect(sandboxRunDeadlineAt(sandbox(new Date(shutdown).toISOString()), NOW)).toBe(
      new Date(shutdown - SANDBOX_POD_SHUTDOWN_HEADROOM_MS).toISOString(),
    );
  });

  it("survives a target round-trip", () => {
    const shutdownAt = new Date(NOW + 60 * 60_000).toISOString();
    const parsed = parseAdapterExecutionTarget(JSON.parse(JSON.stringify(sandbox(shutdownAt))));
    expect(parsed && parsed.kind === "remote" && parsed.transport === "sandbox" ? parsed.podShutdownAt : undefined).toBe(shutdownAt);
  });

  it("formats a prompt note with the stop and push-by times", () => {
    expect(formatSandboxRunDeadlineNote(null)).toBe("");
    expect(formatSandboxRunDeadlineNote("garbage")).toBe("");
    const note = formatSandboxRunDeadlineNote("2026-11-30T03:55:00.000Z");
    expect(note).toContain("stopped at 03:55 UTC");
    expect(note).toContain("by 03:45 UTC");
    expect(note).toContain("PAPERCLIP_RUN_DEADLINE_AT");
  });
});
