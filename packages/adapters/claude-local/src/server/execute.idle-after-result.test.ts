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

  it("fails an idle-stopped run whose process cleanup was not confirmed, even after a success result", async () => {
    const unconfirmed = {
      ...IDLE_EVIDENCE,
      signal: "SIGKILL",
      forceKilled: true,
      cleanupConfirmed: false,
      survivingProcesses: 1,
    };
    mockExecutionResult({
      ...idleStoppedProcResult(),
      exitCode: 137,
      errorCode: "idle_after_result_cleanup_failed",
      idleAfterResult: unconfirmed,
    });

    const result = await execute(buildContext() as never);

    expect(result.exitCode).toBe(137);
    expect(result.errorCode).toBe("idle_after_result_cleanup_failed");
    expect(result.errorMessage).toMatch(/could not confirm/);
    expect(result.resultJson?.stopReason).not.toBe("idle_after_result");
    expect(result.resultJson).toMatchObject({ idleAfterResult: unconfirmed });
  });

  it("fails an idle-stopped run whose survivor count is unknown, even after successful signals and a success result", async () => {
    const unknown = {
      ...IDLE_EVIDENCE,
      signal: "SIGKILL",
      forceKilled: true,
      cleanupConfirmed: false,
      survivingProcesses: null,
    };
    mockExecutionResult({
      ...idleStoppedProcResult(),
      exitCode: 1,
      errorCode: "idle_after_result_cleanup_failed",
      idleAfterResult: unknown,
    });

    const result = await execute(buildContext() as never);

    expect(result.exitCode).toBe(1);
    expect(result.errorCode).toBe("idle_after_result_cleanup_failed");
    expect(result.errorMessage).toMatch(/could not confirm/);
    expect(result.resultJson?.stopReason).not.toBe("idle_after_result");
    expect(result.resultJson).toMatchObject({ idleAfterResult: unknown });
  });
});
