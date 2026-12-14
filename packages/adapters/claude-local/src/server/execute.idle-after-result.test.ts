import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runAdapterExecutionTargetProcess } = vi.hoisted(() => ({
  runAdapterExecutionTargetProcess: vi.fn(),
}));

vi.mock("./acp.js", () => ({
  createClaudeAcpExecutor: () => vi.fn(),
  resolveClaudeExecutionEngineForRun: async () => ({ engine: "cli", explicit: true }),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => undefined),
    ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(async () => undefined),
    resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => "claude"),
    runAdapterExecutionTargetProcess,
  };
});

import { execute } from "./execute.js";

const IDLE_EVIDENCE = {
  kind: "idle_after_result",
  stopped: true,
  stopReason: "idle_after_result",
  idleMs: 300_000,
  signal: "SIGTERM",
  forceKilled: false,
  rawExitCode: 143,
  cleanupConfirmed: true,
  survivingProcesses: 0,
} as const;

function idleStoppedProcResult(): {
  exitCode: number;
  signal: null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  pid: number;
  startedAt: string;
  errorCode?: string;
  idleAfterResult: Record<string, unknown>;
} {
  return {
    // runAdapterExecutionTargetProcess reports an idle stop as a clean exit.
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: [
      JSON.stringify({ type: "system", subtype: "init", session_id: "claude-session-1", model: "claude-sonnet" }),
      JSON.stringify({ type: "result", session_id: "claude-session-1", subtype: "success", is_error: false, result: "Opened the PR." }),
    ].join("\n"),
    stderr: "",
    pid: 321,
    startedAt: new Date().toISOString(),
    idleAfterResult: IDLE_EVIDENCE,
  };
}

function mockExecutionResult(result: ReturnType<typeof idleStoppedProcResult>) {
  runAdapterExecutionTargetProcess.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) =>
    args.includes("--version")
      ? { ...result, exitCode: 0, errorCode: undefined, idleAfterResult: undefined, stdout: "2.1.284 (Claude Code)" }
      : result,
  );
}

function buildContext(config: Record<string, unknown> = {}) {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Claude Coder",
      adapterType: "claude_local",
      adapterConfig: {},
    },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { engine: "cli", ...config },
    context: {},
    onLog: vi.fn(async () => {}),
  };
}

function lastClaudeInvocationOptions() {
  const call = runAdapterExecutionTargetProcess.mock.calls.findLast(
    (args: unknown[]) => !(args[3] as string[]).includes("--version"),
  );
  return call?.[4] as { terminalResultCleanup?: { idleAfterResultMs?: number } };
}

describe("claude_local idle after result (APP-1422)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("leaves the idle stop off by default", async () => {
    vi.stubEnv("PAPERCLIP_IDLE_AFTER_RESULT_SEC", "");
    mockExecutionResult(idleStoppedProcResult());

    await execute(buildContext() as never);

    expect(lastClaudeInvocationOptions().terminalResultCleanup?.idleAfterResultMs).toBe(0);
  });

  it("takes the window from PAPERCLIP_IDLE_AFTER_RESULT_SEC", async () => {
    vi.stubEnv("PAPERCLIP_IDLE_AFTER_RESULT_SEC", "300");
    mockExecutionResult(idleStoppedProcResult());

    await execute(buildContext() as never);

    expect(lastClaudeInvocationOptions().terminalResultCleanup?.idleAfterResultMs).toBe(300_000);
  });

  it("lets idleAfterResultSec override the server default, including 0 to disable", async () => {
    vi.stubEnv("PAPERCLIP_IDLE_AFTER_RESULT_SEC", "300");
    mockExecutionResult(idleStoppedProcResult());

    await execute(buildContext({ idleAfterResultSec: 0 }) as never);
    expect(lastClaudeInvocationOptions().terminalResultCleanup?.idleAfterResultMs).toBe(0);

    await execute(buildContext({ idleAfterResultSec: 60 }) as never);
    expect(lastClaudeInvocationOptions().terminalResultCleanup?.idleAfterResultMs).toBe(60_000);
  });

  it("reports an idle-stopped run as a success with stop reason idle_after_result", async () => {
    mockExecutionResult(idleStoppedProcResult());

    const result = await execute(buildContext() as never);

    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(result.errorMessage).toBeNull();
    expect(result.errorCode).toBeNull();
    expect(result.sessionId).toBe("claude-session-1");
    expect(result.resultJson).toMatchObject({
      stopReason: "idle_after_result",
      idleAfterResult: IDLE_EVIDENCE,
    });
  });

  it.each([
    { cleanupFailureReason: "proc_unavailable", cleanupDiagnostic: "/proc is unavailable on Darwin", survivingProcesses: null },
    { cleanupFailureReason: "surviving_processes", cleanupDiagnostic: "1 marked process survived SIGKILL", survivingProcesses: 1 },
  ])("preserves a completed result despite $cleanupFailureReason", async (details) => {
    const evidence = { ...IDLE_EVIDENCE, signal: "SIGKILL", forceKilled: true, cleanupConfirmed: false, ...details };
    mockExecutionResult({
      ...idleStoppedProcResult(),
      exitCode: 137,
      errorCode: "idle_after_result_cleanup_failed",
      idleAfterResult: evidence,
    });

    expect(await execute(buildContext() as never)).toMatchObject({
      exitCode: 0, signal: null, errorCode: null, errorMessage: null,
      sessionId: "claude-session-1", sessionParams: { sessionId: "claude-session-1" },
      summary: "Opened the PR.",
      resultJson: {
        result: "Opened the PR.",
        stopReason: "idle_after_result_cleanup_unconfirmed",
        idleAfterResult: evidence,
      },
    });
  });

  it.each([
    ["refusal", [{ type: "result", subtype: "success", stop_reason: "refusal" }]],
    ["prompt_blocked_by_hook", [
      { type: "system", subtype: "informational", prompt_submit_outcome: { kind: "blocked_by_hook" } },
      { type: "result", subtype: "success" },
    ]],
  ] as const)("never preserves a %s as success", async (stopReason, events) => {
    mockExecutionResult({
      ...idleStoppedProcResult(), exitCode: 1, stdout: events.map(event => JSON.stringify(event)).join("\n"),
      idleAfterResult: { ...IDLE_EVIDENCE, cleanupConfirmed: false },
    });
    const result = await execute(buildContext() as never);
    expect(result.exitCode).toBe(1);
    expect(result.resultJson?.stopReason).toBe(stopReason);
  });

  it.each(["unparseable", JSON.stringify({ type: "result", subtype: "error", is_error: true })])(
    "fails with the cleanup diagnostic without a successful result (%s)", async (stdout) => {
      const cleanupDiagnostic = "SIGKILL exec failed (exit 2)";
      mockExecutionResult({
        ...idleStoppedProcResult(), stdout, exitCode: 137, errorCode: "idle_after_result_cleanup_failed",
        idleAfterResult: { ...IDLE_EVIDENCE, cleanupConfirmed: false, cleanupDiagnostic },
      });
      const result = await execute(buildContext() as never);
      expect(result).toMatchObject({
        exitCode: 1, errorCode: "idle_after_result_cleanup_failed", errorMessage: expect.stringContaining(cleanupDiagnostic),
      });
      expect(result.resultJson?.stopReason).toBeUndefined();
    },
  );
});
