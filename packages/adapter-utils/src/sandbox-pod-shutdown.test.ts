import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_REMOTE_SANDBOX_ADAPTER_TIMEOUT_SEC,
  formatAdapterExecutionTimeoutErrorMessage,
  parseAdapterExecutionTarget,
  resolveAdapterExecutionTargetTimeout,
  runAdapterExecutionTargetProcess,
  startAdapterExecutionTargetProcessSessionBridge,
  type AdapterSandboxExecutionTarget,
} from "./execution-target.js";
import {
  SANDBOX_POD_SHUTDOWN_HEADROOM_MS,
  SANDBOX_RUN_BUDGET_EXHAUSTED_CODE,
  SandboxRunBudgetExhaustedError,
  formatSandboxRunDeadlineNote,
  remainingSandboxRunBudgetMs,
  resolveSandboxPodShutdownAt,
  sandboxRunDeadlineAt,
  sandboxRunDeadlineEnv,
} from "./sandbox-pod-shutdown.js";

// APP-859: the Kubernetes sandbox pod is shut down 60 min after lease acquire,
// while the sandbox adapter default timeout is 4 h, so the agent was killed
// with the pod and post-run restore failed against a dead sandbox.
const NOW = Date.parse("2026-11-30T03:00:00.000Z");
const MIN = 60_000;
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const sandbox = (
  podShutdownAt?: string | null,
  extra: Partial<AdapterSandboxExecutionTarget> = {},
): AdapterSandboxExecutionTarget => ({
  kind: "remote",
  transport: "sandbox",
  remoteCwd: "/workspace",
  ...(podShutdownAt !== undefined ? { podShutdownAt } : {}),
  ...extra,
});

function fakeRunner() {
  const execute = vi.fn(async (_input: { timeoutMs?: number; commandTimeoutMs?: number }) => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    pid: null,
    startedAt: null,
  }));
  return { execute };
}

describe("sandbox pod shutdown deadline", () => {
  afterEach(() => vi.useRealTimers());

  it("cuts the sandbox default timeout to end before the pod shuts down", () => {
    vi.useFakeTimers({ now: NOW });
    const resolved = resolveAdapterExecutionTargetTimeout(sandbox(at(60 * MIN)), 0);
    expect(resolved).toEqual({
      timeoutSec: (60 * MIN - SANDBOX_POD_SHUTDOWN_HEADROOM_MS) / 1000,
      source: "sandbox_pod_shutdown",
    });
    expect(formatAdapterExecutionTimeoutErrorMessage(resolved)).toContain("before the sandbox pod shuts down");
  });

  it("also cuts a configured timeout that outlives the pod, and an explicit no-timeout", () => {
    vi.useFakeTimers({ now: NOW });
    const target = sandbox(at(60 * MIN));
    expect(resolveAdapterExecutionTargetTimeout(target, 7_200).source).toBe("sandbox_pod_shutdown");
    expect(resolveAdapterExecutionTargetTimeout(target, -1)).toEqual({ timeoutSec: 3_300, source: "sandbox_pod_shutdown" });
  });

  it("keeps a configured timeout that already ends before the deadline", () => {
    vi.useFakeTimers({ now: NOW });
    expect(resolveAdapterExecutionTargetTimeout(sandbox(at(60 * MIN)), 900)).toEqual({ timeoutSec: 900, source: "configured" });
  });

  it("changes nothing when the pod shutdown time is unknown or unparseable", () => {
    for (const target of [sandbox(), sandbox(null), sandbox("not a date")]) {
      expect(remainingSandboxRunBudgetMs(target)).toBeNull();
      expect(sandboxRunDeadlineAt(target)).toBeNull();
      expect(sandboxRunDeadlineEnv(target)).toEqual({});
      expect(resolveAdapterExecutionTargetTimeout(target, 0)).toEqual({
        timeoutSec: DEFAULT_REMOTE_SANDBOX_ADAPTER_TIMEOUT_SEC,
        source: "sandbox_default",
      });
    }
    expect(remainingSandboxRunBudgetMs({ kind: "local" })).toBeNull();
  });

  it("never extends the budget past the restore reserve: no floor", () => {
    // Six minutes to shutdown leaves exactly one minute of run time.
    expect(remainingSandboxRunBudgetMs(sandbox(at(6 * MIN)), NOW)).toBe(MIN);
    // Two minutes to shutdown is already inside the five-minute reserve.
    expect(remainingSandboxRunBudgetMs(sandbox(at(2 * MIN)), NOW)).toBe(-3 * MIN);
  });

  it("gives a one-minute budget when shutdown is six minutes away", () => {
    vi.useFakeTimers({ now: NOW });
    expect(resolveAdapterExecutionTargetTimeout(sandbox(at(6 * MIN)), 0)).toEqual({
      timeoutSec: 60,
      source: "sandbox_pod_shutdown",
    });
  });

  // Shutdown within the reserve, within one minute, already past, and a budget
  // that would round to 0 s (which timeout APIs read as "no timeout").
  for (const [label, offsetMs] of [
    ["within five minutes", 4 * MIN],
    ["within one minute", 30_000],
    ["already past", -MIN],
    ["leaving under one second of run time", SANDBOX_POD_SHUTDOWN_HEADROOM_MS + 500],
  ] as const) {
    describe(`shutdown ${label}`, () => {
      it("refuses to resolve a timeout rather than returning 0 or a floor", () => {
        vi.useFakeTimers({ now: NOW });
        let thrown: unknown;
        try {
          resolveAdapterExecutionTargetTimeout(sandbox(at(offsetMs)), 0);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(SandboxRunBudgetExhaustedError);
        expect((thrown as SandboxRunBudgetExhaustedError).code).toBe(SANDBOX_RUN_BUDGET_EXHAUSTED_CODE);
        expect((thrown as Error).message).toContain("Not starting the agent");
        expect(() => resolveAdapterExecutionTargetTimeout(sandbox(at(offsetMs)), 600)).toThrow(SandboxRunBudgetExhaustedError);
      });

      it("does not launch the agent process", async () => {
        vi.useFakeTimers({ now: NOW });
        const runner = fakeRunner();
        const onRuntimeProgress = vi.fn();
        await expect(
          runAdapterExecutionTargetProcess("run-1", sandbox(at(offsetMs), { runner: runner as never }), "claude", [], {
            cwd: "/workspace",
            env: {},
            timeoutSec: 600,
            graceSec: 5,
            onLog: async () => {},
            onRuntimeProgress,
          }),
        ).rejects.toBeInstanceOf(SandboxRunBudgetExhaustedError);
        expect(runner.execute).not.toHaveBeenCalled();
        expect(onRuntimeProgress).not.toHaveBeenCalled();
      });

      it("does not start a process session bridge", async () => {
        vi.useFakeTimers({ now: NOW });
        const runner = fakeRunner();
        await expect(
          startAdapterExecutionTargetProcessSessionBridge({
            runId: "run-1",
            target: sandbox(at(offsetMs), { runner: runner as never }),
            adapterKey: "acpx",
            command: "agent",
            args: [],
            cwd: "/workspace",
            env: {},
            timeoutSec: 600,
          } as never),
        ).rejects.toBeInstanceOf(SandboxRunBudgetExhaustedError);
        expect(runner.execute).not.toHaveBeenCalled();
      });
    });
  }

  it("launches with the budget measured at launch, not at resolve time", async () => {
    vi.useFakeTimers({ now: NOW });
    const runner = fakeRunner();
    const target = sandbox(at(60 * MIN), { runner: runner as never });
    const { timeoutSec } = resolveAdapterExecutionTargetTimeout(target, 0);
    // Preparation took ten minutes between resolving the timeout and launch.
    vi.setSystemTime(NOW + 10 * MIN);
    await runAdapterExecutionTargetProcess("run-1", target, "claude", [], {
      cwd: "/workspace",
      env: {},
      timeoutSec,
      graceSec: 5,
      onLog: async () => {},
      useSession: true,
    });
    expect(runner.execute).toHaveBeenCalledTimes(1);
    const input = runner.execute.mock.calls[0]![0];
    expect(input.timeoutMs).toBe(45 * MIN);
    expect(input.commandTimeoutMs).toBe(45 * MIN);
  });

  it("passes timeouts through unchanged when no shutdown time is known", async () => {
    const runner = fakeRunner();
    await runAdapterExecutionTargetProcess("run-1", sandbox(undefined, { runner: runner as never }), "claude", [], {
      cwd: "/workspace",
      env: {},
      timeoutSec: 0,
      graceSec: 5,
      onLog: async () => {},
      useSession: true,
    });
    const input = runner.execute.mock.calls[0]![0];
    expect(input.timeoutMs).toBeUndefined();
    expect(input.commandTimeoutMs).toBe(0);
  });

  it("reports the deadline as shutdown minus headroom", () => {
    expect(sandboxRunDeadlineAt(sandbox(at(60 * MIN)), NOW)).toBe(at(60 * MIN - SANDBOX_POD_SHUTDOWN_HEADROOM_MS));
    expect(sandboxRunDeadlineEnv(sandbox(at(60 * MIN)), NOW)).toEqual({
      PAPERCLIP_RUN_DEADLINE_AT: at(60 * MIN - SANDBOX_POD_SHUTDOWN_HEADROOM_MS),
    });
  });

  it("survives a target round-trip", () => {
    const shutdownAt = at(60 * MIN);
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

// The server puts the earliest known shutdown time on the sandbox target.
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
