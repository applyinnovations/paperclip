// Fork tests (APP-4889) for the in-sandbox run-log tail long-poll, tick
// rate-limiting, and combined idle-minute exec budget across bridge + tail.
import { execFile as execFileCb } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeSpanRunner } from "./acpx-engine/startup-timing.js";
import type { CommandManagedRuntimeRunner } from "./command-managed-runtime.js";
import {
  createCommandManagedSandboxCallbackBridgeQueueClient,
  startSandboxCallbackBridgeWorker,
} from "./sandbox-callback-bridge.js";
import {
  computeNextTailSleepMs,
  DEFAULT_TAIL_LONG_POLL_TICK_TIMEOUT_MS,
  DEFAULT_TAIL_LONG_POLL_WAIT_MS,
  DEFAULT_TAIL_MIN_TICK_GAP_MS,
  resolveTailLongPollConfig,
} from "./sandbox-run-log-long-poll.js";
import { createSandboxRunLogTailFactory } from "./sandbox-run-log-stream.js";
import type { RunProcessResult } from "./server-utils.js";

describe("sandbox run-log tail long-poll and idle exec budget", () => {
  const cleanupDirs: string[] = [];
  const cleanupFns: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanupFns.length > 0) await cleanupFns.pop()!().catch(() => undefined);
    while (cleanupDirs.length > 0) await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  });

  function createLocalShellRunner(): {
    runner: CommandManagedRuntimeRunner;
    scripts: string[];
  } {
    const scripts: string[] = [];
    const runner: CommandManagedRuntimeRunner = {
      execute: async (input) => {
        const args = input.args ?? [];
        const script = args[args.length - 1] ?? "";
        scripts.push(script);
        const cmd = input.command === "sh" ? "/bin/sh" : input.command;
        return await new Promise<RunProcessResult>((resolve) => {
          const child = execFileCb(
            cmd,
            args,
            {
              cwd: input.cwd,
              env: { ...process.env, ...input.env },
              timeout: input.timeoutMs ?? 30_000,
              maxBuffer: 16 * 1024 * 1024,
            },
            (error, stdout, stderr) => {
              if (!error) {
                resolve({
                  exitCode: 0,
                  signal: null,
                  timedOut: false,
                  stdout: String(stdout),
                  stderr: String(stderr),
                  pid: child.pid ?? null,
                  startedAt: new Date().toISOString(),
                });
                return;
              }
              const err = error as NodeJS.ErrnoException & { killed?: boolean; code?: string | number | null };
              resolve({
                exitCode: typeof err.code === "number" ? err.code : null,
                signal: null,
                timedOut: Boolean(err.killed),
                stdout: String(stdout),
                stderr: String(stderr),
                pid: child.pid ?? null,
                startedAt: new Date().toISOString(),
              });
            },
          );
          if (input.stdin !== undefined && child.stdin) {
            child.stdin.end(input.stdin);
          }
        });
      },
    };
    return { runner, scripts };
  }

  function encodeTailTick(stdoutChunk: Buffer, stderrChunk: Buffer): string {
    return [
      "__PAPERCLIP_RUN_LOG_STDOUT__",
      stdoutChunk.length > 0 ? stdoutChunk.toString("base64") : "",
      "__PAPERCLIP_RUN_LOG_STDERR__",
      stderrChunk.length > 0 ? stderrChunk.toString("base64") : "",
      "__PAPERCLIP_RUN_LOG_END__",
    ].join("\n");
  }

  function parseSimulatedWaitMs(script: string): number {
    const checksMatch = /(?:if \[ "\$i" -ge (\d+) \]|while \[ "\$i" -lt (\d+) \])/.exec(script);
    const sleepMatch = /\bsleep ([0-9]+(?:\.[0-9]+)?)\b/.exec(script);
    const checks = Number(checksMatch?.[1] ?? checksMatch?.[2] ?? "0");
    const sleepSec = Number(sleepMatch?.[1] ?? "0");
    return checks > 0 && sleepSec > 0 ? Math.round(checks * sleepSec * 1000) : 0;
  }

  it("resolves default tail long-poll config strictly below tickTimeoutMs and respects small test overrides", () => {
    const defaults = resolveTailLongPollConfig({ defaultPollIntervalMs: 250 });
    expect(defaults.tickTimeoutMs).toBe(DEFAULT_TAIL_LONG_POLL_TICK_TIMEOUT_MS);
    expect(defaults.longPollWaitMs).toBe(DEFAULT_TAIL_LONG_POLL_WAIT_MS);
    expect(defaults.longPollWaitMs).toBeLessThan(defaults.tickTimeoutMs);
    expect(defaults.minTickGapMs).toBe(DEFAULT_TAIL_MIN_TICK_GAP_MS);

    const fastTest = resolveTailLongPollConfig({
      pollIntervalMs: 1,
      tickTimeoutMs: 50,
      defaultPollIntervalMs: 250,
    });
    expect(fastTest.longPollWaitMs).toBe(0);
    expect(fastTest.minTickGapMs).toBe(1);

    expect(computeNextTailSleepMs({ elapsedMs: 20, pollIntervalMs: 250, minTickGapMs: 1_000 })).toBe(980);
    expect(computeNextTailSleepMs({ elapsedMs: 30_000, pollIntervalMs: 250, minTickGapMs: 1_000 })).toBe(250);
  });

  it("delivers stdout and stderr chunks promptly mid-wait in order on POSIX sh and dedupes on finish", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-tail-longpoll-order-"));
    cleanupDirs.push(rootDir);
    const logsDir = path.join(rootDir, "logs");
    await mkdir(logsDir, { recursive: true });
    const stdoutLog = path.join(logsDir, "run-1-stdout.log");
    const stderrLog = path.join(logsDir, "run-1-stderr.log");
    const statusFile = path.join(logsDir, "run-1-status");
    await writeFile(stdoutLog, "");
    await writeFile(stderrLog, "");

    const { runner } = createLocalShellRunner();
    const events: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
    const tail = createSandboxRunLogTailFactory({
      runner,
      remoteCwd: rootDir,
      logsDir,
      shellCommand: "sh",
      pollIntervalMs: 40,
      minTickGapMs: 40,
      longPollWaitMs: 3_000,
      tickTimeoutMs: 6_000,
    }).create();
    cleanupFns.push(() => tail.abort());

    tail.start(async (stream, chunk) => {
      events.push({ stream, chunk });
    });

    // Wait until the first tick is inside its 3 s in-sandbox wait loop.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const wroteAt = Date.now();
    await appendFile(stdoutLog, "line-1-héllo\n", "utf8");
    await appendFile(stderrLog, "err-1\n", "utf8");

    await vi.waitFor(() => {
      const out = events.filter((e) => e.stream === "stdout").map((e) => e.chunk).join("");
      const err = events.filter((e) => e.stream === "stderr").map((e) => e.chunk).join("");
      expect(out).toBe("line-1-héllo\n");
      expect(err).toBe("err-1\n");
    }, { timeout: 1_500 });
    expect(Date.now() - wroteAt).toBeLessThan(1_200);

    await appendFile(stdoutLog, "line-2\n", "utf8");
    await vi.waitFor(() => {
      const out = events.filter((e) => e.stream === "stdout").map((e) => e.chunk).join("");
      expect(out).toBe("line-1-héllo\nline-2\n");
    }, { timeout: 1_500 });

    // Writing the status file wakes any idle wait promptly so finish() returns fast.
    const finishStartedAt = Date.now();
    await writeFile(statusFile, "0", "utf8");
    await tail.finish({ stdout: "line-1-héllo\nline-2\nfinal-tail\n", stderr: "err-1\n" });
    expect(Date.now() - finishStartedAt).toBeLessThan(1_000);

    expect(events.filter((e) => e.stream === "stdout").map((e) => e.chunk).join(""))
      .toBe("line-1-héllo\nline-2\nfinal-tail\n");
    expect(events.filter((e) => e.stream === "stderr").map((e) => e.chunk).join(""))
      .toBe("err-1\n");
  });

  it("caps chatty output streaming to at most 1 tick per second with default options", async () => {
    vi.useFakeTimers();
    let tickCount = 0;
    const chunks: string[] = [];
    const runner: CommandManagedRuntimeRunner = {
      execute: vi.fn(async () => {
        tickCount += 1;
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: encodeTailTick(Buffer.from(`line-${tickCount}\n`, "utf8"), Buffer.alloc(0)),
          stderr: "",
          pid: null,
          startedAt: new Date().toISOString(),
        };
      }),
    };

    const tail = createSandboxRunLogTailFactory({
      runner,
      remoteCwd: "/workspace",
      logsDir: "/workspace/logs",
    }).create();

    tail.start(async (stream, chunk) => {
      if (stream === "stdout") chunks.push(chunk);
    });

    // Advance 5 full seconds of continuous output.
    await vi.advanceTimersByTimeAsync(5_000);
    await tail.abort();

    // First tick at 250 ms, then at most 1/s (1250, 2250, 3250, 4250 ms) = 5 ticks.
    expect(tickCount).toBeLessThanOrEqual(5);
    expect(tickCount).toBeGreaterThanOrEqual(4);
    expect(chunks.length).toBe(tickCount);
  });

  it("keeps combined bridge + run-log tail execs to <= 10 per idle minute per sandbox", async () => {
    vi.useFakeTimers();
    let bridgeExecs = 0;
    let tailExecs = 0;
    const workerErrors: string[] = [];
    const runtimeSpan: RuntimeSpanRunner = async (name, work) => {
      try {
        return await work();
      } catch (error) {
        if (name === "sandbox.callbackBridge.workerFailed") {
          workerErrors.push(error instanceof Error ? error.message : String(error));
        }
        throw error;
      }
    };

    const countingRunner: CommandManagedRuntimeRunner = {
      execute: vi.fn((input) => {
        const script = input.args?.[input.args.length - 1] ?? "";
        const isBridgeWait = script.includes("__PAPERCLIP_BRIDGE_POLL_START__");
        const isTailTick = script.includes("__PAPERCLIP_RUN_LOG_STDOUT__");
        if (!isBridgeWait && !isTailTick) {
          // Startup mkdir -p or stop-time failPendingRequests listJsonFiles.
          return Promise.resolve({
            exitCode: 0,
            signal: null,
            timedOut: false,
            stdout: "",
            stderr: "",
            pid: null,
            startedAt: new Date().toISOString(),
          });
        }
        if (isBridgeWait) bridgeExecs += 1;
        if (isTailTick) tailExecs += 1;

        const waitMs = parseSimulatedWaitMs(script);
        return new Promise<RunProcessResult>((resolve) => {
          setTimeout(() => {
            resolve({
              exitCode: 0,
              signal: null,
              timedOut: false,
              stdout: isBridgeWait
                ? "__PAPERCLIP_BRIDGE_POLL_START__\n__PAPERCLIP_BRIDGE_POLL_END__\n"
                : encodeTailTick(Buffer.alloc(0), Buffer.alloc(0)),
              stderr: "",
              pid: null,
              startedAt: new Date().toISOString(),
            });
          }, waitMs);
        });
      }),
    };

    const client = createCommandManagedSandboxCallbackBridgeQueueClient({
      runner: countingRunner,
      remoteCwd: "/workspace",
      shellCommand: "sh",
    });

    const worker = await startSandboxCallbackBridgeWorker({
      client,
      queueDir: "/workspace/.paperclip-runtime/bridge",
      runtimeSpan,
      authorizeRequest: async () => null,
      handleRequest: async () => ({ status: 200, body: "ok" }),
    });
    const tail = createSandboxRunLogTailFactory({
      runner: countingRunner,
      remoteCwd: "/workspace",
      logsDir: "/workspace/.paperclip-runtime/bridge/logs",
      shellCommand: "sh",
    }).create();
    tail.start(async () => {});

    // Simulate one full idle minute (60,000 ms) with production defaults.
    await vi.advanceTimersByTimeAsync(60_000);

    const totalIdleExecs = bridgeExecs + tailExecs;
    expect(bridgeExecs).toBeGreaterThanOrEqual(6);
    expect(tailExecs).toBeGreaterThanOrEqual(1);
    expect(totalIdleExecs).toBeLessThanOrEqual(10);
    expect(workerErrors).toEqual([]);

    await tail.abort();
    const stopPromise = worker.stop({ drainTimeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(20);
    await stopPromise;
  });

  it("aborts promptly even while a long-poll tail tick is in flight and suppresses late emissions", async () => {
    let resolveTick!: (result: RunProcessResult) => void;
    const runner: CommandManagedRuntimeRunner = {
      execute: vi.fn(() => new Promise<RunProcessResult>((resolve) => { resolveTick = resolve; })),
    };
    const events: string[] = [];
    const tail = createSandboxRunLogTailFactory({
      runner,
      remoteCwd: "/workspace",
      logsDir: "/workspace/logs",
      pollIntervalMs: 10,
      tickTimeoutMs: 35_000,
    }).create();

    tail.start(async (_stream, chunk) => {
      events.push(chunk);
    });
    await vi.waitFor(() => expect(runner.execute).toHaveBeenCalledTimes(1), { timeout: 1_000 });

    const abortStartedAt = Date.now();
    await tail.abort();
    expect(Date.now() - abortStartedAt).toBeLessThan(200);

    // A late resolution of the abandoned tick must not emit after abort().
    resolveTick({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: encodeTailTick(Buffer.from("late-chunk\n", "utf8"), Buffer.alloc(0)),
      stderr: "",
      pid: null,
      startedAt: new Date().toISOString(),
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual([]);
  });
});
