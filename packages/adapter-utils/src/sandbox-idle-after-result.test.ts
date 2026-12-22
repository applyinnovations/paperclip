import { execFileSync } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAdapterExecutionTargetProcess, type AdapterSandboxExecutionTarget } from "./execution-target.js";
import {
  idleAfterResultJsonFields,
  createIdleAfterResultMonitor,
  isIdleAfterResultCleanupFailure,
  resolveIdleAfterResultMs,
  type IdleAfterResultStopEvidence,
} from "./sandbox-idle-after-result.js";
import {
  createSandboxRunLogTailFactory,
  type SandboxRunLogTailFactory,
  type SandboxRunLogTailHandle,
} from "./sandbox-run-log-stream.js";
import { buildSandboxRunSignalScript, createSandboxRunProcessControl, type SandboxRunProcessControl } from "./sandbox-run-process-control.js";
import { runChildProcess } from "./server-utils.js";

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function createSandboxRoot(prefix: string): Promise<string> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(rootDir);
  return rootDir;
}

// CI runs inside a Nix shell with no /bin/bash, so take bash from PATH.
function resolveBashPath(): string {
  for (const dir of [...(process.env.PATH ?? "").split(path.delimiter), "/bin", "/usr/bin"]) {
    if (!dir) continue;
    const candidate = path.join(dir, "bash");
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return "bash";
}

function createLocalSandboxRunner() {
  const bashPath = resolveBashPath();
  let counter = 0;
  return {
    execute: async (input: {
      command: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
      stdin?: string;
      timeoutMs?: number;
      onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
      onSpawn?: (meta: { pid: number; startedAt: string }) => Promise<void>;
    }) => {
      counter += 1;
      const command = input.command === "bash" ? bashPath : input.command;
      return runChildProcess(`sandbox-idle-run-${counter}`, command, input.args ?? [], {
        cwd: input.cwd ?? process.cwd(),
        env: input.env ?? {},
        stdin: input.stdin,
        timeoutSec: Math.max(1, Math.ceil((input.timeoutMs ?? 30_000) / 1000)),
        graceSec: 5,
        onLog: input.onLog ?? (async () => {}),
        onSpawn: input.onSpawn
          ? async (meta) => input.onSpawn?.({ pid: meta.pid, startedAt: meta.startedAt })
          : undefined,
      });
    },
  };
}

async function waitForCondition(predicate: () => boolean, message: string, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(message);
}

function combinedStream(
  events: Array<{ stream: "stdout" | "stderr"; chunk: string }>,
  stream: "stdout" | "stderr",
): string {
  return events.filter((event) => event.stream === stream).map((event) => event.chunk).join("");
}

describe("resolveIdleAfterResultMs", () => {
  it("is off unless the config or PAPERCLIP_IDLE_AFTER_RESULT_SEC sets a window", () => {
    expect(resolveIdleAfterResultMs(undefined, {})).toBe(0);
    expect(resolveIdleAfterResultMs(undefined, { PAPERCLIP_IDLE_AFTER_RESULT_SEC: "" })).toBe(0);
    expect(resolveIdleAfterResultMs(undefined, { PAPERCLIP_IDLE_AFTER_RESULT_SEC: "nope" })).toBe(0);
    expect(resolveIdleAfterResultMs(undefined, { PAPERCLIP_IDLE_AFTER_RESULT_SEC: "300" })).toBe(300_000);
  });

  it("prefers a valid adapter config value, including 0, over the server default", () => {
    const env = { PAPERCLIP_IDLE_AFTER_RESULT_SEC: "300" };
    expect(resolveIdleAfterResultMs(0, env)).toBe(0);
    expect(resolveIdleAfterResultMs(90, env)).toBe(90_000);
    expect(resolveIdleAfterResultMs("45", env)).toBe(45_000);
    expect(resolveIdleAfterResultMs(-1, env)).toBe(300_000);
  });
});

describe("idle-after-result result fields", () => {
  const evidence: IdleAfterResultStopEvidence = {
    kind: "idle_after_result",
    stopped: true,
    stopReason: "idle_after_result",
    idleMs: 300_000,
    signal: "SIGTERM",
    forceKilled: false,
    rawExitCode: 143,
    cleanupConfirmed: true,
    survivingProcesses: 0,
  };

  it("adds the stop reason only to a succeeded run", () => {
    expect(idleAfterResultJsonFields({}, true)).toEqual({});
    expect(idleAfterResultJsonFields({ idleAfterResult: evidence }, true)).toEqual({
      stopReason: "idle_after_result",
      idleAfterResult: evidence,
    });
    expect(idleAfterResultJsonFields({ idleAfterResult: evidence }, false)).toEqual({ idleAfterResult: evidence });
    const unconfirmed = { ...evidence, cleanupConfirmed: false };
    expect(idleAfterResultJsonFields({ idleAfterResult: unconfirmed }, true)).toEqual({ stopReason: "idle_after_result_cleanup_unconfirmed", idleAfterResult: unconfirmed });
    expect(isIdleAfterResultCleanupFailure({ idleAfterResult: unconfirmed })).toBe(true);
    expect(isIdleAfterResultCleanupFailure({ idleAfterResult: evidence })).toBe(false);
    expect(isIdleAfterResultCleanupFailure({})).toBe(false);
  });
});

describe("idle after terminal result", () => {
  const RESULT_LINE = JSON.stringify({ type: "result", subtype: "success", result: "done" });
  const hasTerminalResult = ({ stdout }: { stdout: string }) =>
    stdout.split("\n").some((line) => line.includes('"type":"result"'));

  async function runIdleScenario(
    name: string,
    script: string,
    opts: {
      idleAfterResultMs: number;
      wrapTail?: (factory: SandboxRunLogTailFactory) => SandboxRunLogTailFactory;
    },
  ) {
    const rootDir = await createSandboxRoot(`paperclip-idle-after-result-${name}-`);
    const target: AdapterSandboxExecutionTarget = {
      kind: "remote",
      transport: "sandbox",
      providerKey: "local-test",
      remoteCwd: rootDir,
      timeoutMs: 30_000,
      streamRunLogs: true,
      runner: createLocalSandboxRunner(),
    };
    const baseTail = createSandboxRunLogTailFactory({
      runner: target.runner!,
      remoteCwd: rootDir,
      logsDir: path.posix.join(rootDir, ".paperclip-runtime", "bridge", "logs"),
      shellCommand: "bash",
      pollIntervalMs: 25,
    });
    const runLogTail = opts.wrapTail ? opts.wrapTail(baseTail) : baseTail;
    const events: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
    const startedAt = Date.now();
    const result = await runAdapterExecutionTargetProcess(`run-idle-${name}`, target, process.execPath, ["-e", script], {
      cwd: rootDir,
      env: {},
      timeoutSec: 20,
      graceSec: 1,
      runLogTail,
      terminalResultCleanup: { hasTerminalResult, idleAfterResultMs: opts.idleAfterResultMs },
      onLog: async (stream, chunk) => { events.push({ stream, chunk }); },
    });
    return { result, events, elapsedMs: Date.now() - startedAt };
  }

  function isAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  it("ends a run that stays silent after its result and stops its detached background children", async () => {
    // The agent prints its result, then a detached background child (its own
    // process group, like a `run_in_background` poll loop) keeps it alive.
    const script = [
      "const { spawn } = require('node:child_process');",
      "const bg = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });",
      "process.stdout.write('bg=' + bg.pid + '\\n');",
      `process.stdout.write(${JSON.stringify(RESULT_LINE + "\n")});`,
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const { result, events, elapsedMs } = await runIdleScenario("silent", script, { idleAfterResultMs: 300 });

    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(result.idleAfterResult).toMatchObject({
      kind: "idle_after_result",
      stopped: true,
      stopReason: "idle_after_result",
      idleMs: 300,
    });
    expect(result.idleAfterResult?.rawExitCode).not.toBe(0);
    expect(elapsedMs).toBeLessThan(15_000);
    expect(combinedStream(events, "stderr")).toContain("stop reason: idle_after_result");
    const bgPid = Number(/bg=(\d+)/.exec(result.stdout)?.[1]);
    expect(bgPid).toBeGreaterThan(0);
    await waitForCondition(() => !isAlive(bgPid), "background child survived the idle stop", 5_000);
  }, 20_000);

  // A CLI that exits on SIGTERM must not end the cleanup: its detached child
  // ignores SIGTERM, keeps no wrapper pipe open, and must be SIGKILLed before
  // the run returns (and so before the workspace restore starts).
  const TERM_IGNORING_CHILD_SCRIPT = [
    "const { spawn } = require('node:child_process');",
    "const bg = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\"], { detached: true, stdio: 'ignore' });",
    "bg.unref();",
    "process.stdout.write('bg=' + bg.pid + '\\n');",
    `process.stdout.write(${JSON.stringify(RESULT_LINE + "\n")});`,
    "setInterval(() => {}, 1000);",
  ].join("\n");

  it("SIGKILLs a detached child that ignores SIGTERM after the CLI exited, before the run returns", async () => {
    const { result, events } = await runIdleScenario("term-ignoring-child", TERM_IGNORING_CHILD_SCRIPT, {
      idleAfterResultMs: 300,
    });
    const bgPid = Number(/bg=(\d+)/.exec(result.stdout)?.[1]);
    expect(bgPid).toBeGreaterThan(0);
    const aliveAtReturn = isAlive(bgPid);
    if (aliveAtReturn) process.kill(bgPid, "SIGKILL");

    expect(aliveAtReturn).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.errorCode ?? null).toBeNull();
    expect(result.idleAfterResult).toMatchObject({
      stopReason: "idle_after_result",
      signal: "SIGKILL",
      forceKilled: true,
      cleanupConfirmed: true,
      survivingProcesses: 0,
    });
    expect(combinedStream(events, "stderr")).toContain("stop reason: idle_after_result");
  }, 20_000);

  // Wraps the real tail, replacing its process control's signal and/or count execs.
  function overrideTail(
    overrides: (control: SandboxRunProcessControl) => Partial<Pick<SandboxRunProcessControl, "signalProcess" | "countMarkedProcesses">>,
  ) {
    return (factory: SandboxRunLogTailFactory): SandboxRunLogTailFactory => ({
      create() {
        const handle = factory.create();
        const control = handle.processControl!;
        return Object.assign(Object.create(handle) as SandboxRunLogTailHandle, {
          wrapCommand: handle.wrapCommand.bind(handle),
          start: handle.start.bind(handle),
          finish: handle.finish.bind(handle),
          abort: handle.abort.bind(handle),
          processControl: { ...control, ...overrides(control) },
        });
      },
    });
  }

  it("reports an idle stop as failed when the SIGKILL exec fails and a child survives", async () => {
    const { result, events } = await runIdleScenario("kill-exec-fails", TERM_IGNORING_CHILD_SCRIPT, {
      idleAfterResultMs: 300,
      wrapTail: overrideTail((control) => {
        const signalProcess = control.signalProcess;
        return {
          signalProcess: async (signal: "TERM" | "KILL") => (signal === "KILL" ? false : signalProcess(signal)),
        };
      }),
    });
    const bgPid = Number(/bg=(\d+)/.exec(result.stdout)?.[1]);
    expect(bgPid).toBeGreaterThan(0);
    const aliveAtReturn = isAlive(bgPid);
    if (aliveAtReturn) process.kill(bgPid, "SIGKILL");

    expect(aliveAtReturn).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.errorCode).toBe("idle_after_result_cleanup_failed");
    expect(result.idleAfterResult).toMatchObject({ cleanupConfirmed: false, survivingProcesses: 1 });
    expect(combinedStream(events, "stderr")).toContain("survived SIGKILL");
  }, 20_000);

  // TERM and KILL both succeed, but the survivor count is unknown. A
  // successful signal exec is no proof (it ignores per-process kill errors
  // and cannot audit detached children without /proc), so this must not be reported
  // as a confirmed, successful cleanup.
  for (const [label, countMarkedProcesses] of [
    ["returns null", async () => null],
    ["throws", async () => { throw new Error("count exec lost"); }],
  ] as const) {
    it(`reports an idle stop as failed when the survivor count ${label} after successful TERM and KILL`, async () => {
      const signals: string[] = [];
      const { result, events } = await runIdleScenario(`count-${label.replace(/\s+/g, "-")}`, TERM_IGNORING_CHILD_SCRIPT, {
        idleAfterResultMs: 300,
        wrapTail: overrideTail((control) => {
          const signalProcess = control.signalProcess;
          return {
            signalProcess: async (signal: "TERM" | "KILL") => {
              signals.push(signal);
              return signalProcess(signal);
            },
            countMarkedProcesses,
          };
        }),
      });
      const bgPid = Number(/bg=(\d+)/.exec(result.stdout)?.[1]);
      if (bgPid > 0 && isAlive(bgPid)) process.kill(bgPid, "SIGKILL");

      expect(signals).toEqual(["TERM", "KILL"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.errorCode).toBe("idle_after_result_cleanup_failed");
      expect(result.idleAfterResult).toMatchObject({
        signal: "SIGKILL",
        cleanupConfirmed: false,
        survivingProcesses: null,
      });
      expect(combinedStream(events, "stderr")).toContain("could not be counted");
    }, 20_000);
  }

  it("keeps the run going while output continues after a result", async () => {
    // A background task that finishes inside the window wakes the agent,
    // which writes more output and then exits by itself.
    const script = [
      `process.stdout.write(${JSON.stringify(RESULT_LINE + "\n")});`,
      "let n = 0;",
      "const t = setInterval(() => { process.stdout.write('tick ' + (++n) + '\\n'); if (n === 8) { clearInterval(t); process.exit(0); } }, 150);",
    ].join("\n");
    const { result } = await runIdleScenario("busy", script, { idleAfterResultMs: 900 });

    expect(result.exitCode).toBe(0);
    expect(result.idleAfterResult ?? null).toBeNull();
    expect(result.stdout).toContain("tick 8");
  }, 20_000);

  it("never stops a run that has not produced a result", async () => {
    const script = "setTimeout(() => { process.stdout.write('late\\n'); process.exit(3); }, 1200);";
    const { result } = await runIdleScenario("no-result", script, { idleAfterResultMs: 200 });

    expect(result.exitCode).toBe(3);
    expect(result.idleAfterResult ?? null).toBeNull();
  }, 20_000);
});

describe("sandbox cleanup diagnostics", () => {
  it.each(["TERM", "KILL"] as const)("targets only the CLI tree without proc using %s", (signal) => {
    const script = buildSandboxRunSignalScript(signal, "test-pid", "test-marker").replace("/proc/self", "/dev/null");
    expect(script).not.toMatch(/ps .*eww/);
    const output = execFileSync(resolveBashPath(), ["-c", [
      "cat() { echo 100; }",
      // Wrapper 90, sibling tee 101, and unrelated process 200 must survive.
      "ps() { printf '103 102\\n100 90\\n90 1\\n102 100\\n101 90\\n200 1\\n'; }",
      'kill() { echo "$2 $3"; }',
      script,
    ].join("\n")], { encoding: "utf8" });
    expect(output.trim().split("\n").sort()).toEqual([100, 102, 103].map(pid => `${signal} ${pid}`));
  });

  it.each([
    [3, "Darwin", false, 0, "proc_unavailable", /\/proc is unavailable on Darwin/, null],
    [0, "2", false, 0, "surviving_processes", /2 marked process.*survived SIGKILL/, 2],
    [0, "1", false, 9, "signal_exec_failed", /SIGKILL exec failed \(exit 9\)/, 1],
    [0, "0junk", false, 0, "count_exec_failed", /invalid output/, null],
    [0, "0", true, 0, "count_exec_failed", /timed out/, null],
    [2, "", false, 0, "count_exec_failed", /exit 2/, null],
  ] as const)("classifies %s %s timeout=%s signal exit=%s", async (exitCode, stdout, timedOut, killExit, reason, diagnostic, survivors) => {
    vi.useFakeTimers();
    try {
      const proc = { exitCode: 137, stdout: "", stderr: "", timedOut: false, pid: null, startedAt: null, signal: null };
      const processControl = createSandboxRunProcessControl({
        runner: { execute: async ({ args }) => {
          const script = args![1]!;
          return script.includes("uname -s")
            ? { ...proc, exitCode, stdout, timedOut }
            : { ...proc, exitCode: script.includes("kill -s KILL") ? killExit : 0 };
        } },
        shellCommand: "sh", remoteCwd: "/", logsDir: "/", baseName: "test",
        env: {}, timeoutMs: 1000, isStreaming: () => true,
      });
      const monitor = createIdleAfterResultMonitor({ processControl } as SandboxRunLogTailHandle, {
        graceSec: 1, onLog: async () => {},
        terminalResultCleanup: { idleAfterResultMs: 10, hasTerminalResult: () => true },
      })!;
      await monitor.onLog("stdout", "done\n");
      await vi.advanceTimersByTimeAsync(10);
      const result = monitor.settle(proc);
      await vi.runAllTimersAsync();
      expect((await result).idleAfterResult).toMatchObject({
        cleanupConfirmed: false, cleanupFailureReason: reason, cleanupDiagnostic: expect.stringMatching(diagnostic),
        survivingProcesses: survivors,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
