import { beforeEach, describe, expect, it, vi } from "vitest";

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
} as const;

function idleStoppedProcResult() {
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
      ? { ...result, idleAfterResult: undefined, stdout: "2.1.284 (Claude Code)" }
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

  it("asks the execution target to end the run after 5 min of silence following the result", async () => {
    mockExecutionResult(idleStoppedProcResult());

    await execute(buildContext() as never);

    expect(lastClaudeInvocationOptions().terminalResultCleanup?.idleAfterResultMs).toBe(300_000);
  });

  it("honours idleAfterResultSec, including 0 to disable", async () => {
    mockExecutionResult(idleStoppedProcResult());

    await execute(buildContext({ idleAfterResultSec: 0 }) as never);

    expect(lastClaudeInvocationOptions().terminalResultCleanup?.idleAfterResultMs).toBe(0);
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
});
