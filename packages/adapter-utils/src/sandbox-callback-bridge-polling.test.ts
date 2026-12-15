// Fork tests (APP-5508) for adaptive idle polling backoff and the bounded
// transport-error circuit breaker in sandbox-callback-bridge-polling.ts and
// their call sites in sandbox-callback-bridge.ts and sandbox-run-log-stream.ts.
// Upstream test suites remain unchanged.
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeSpanRunner } from "./acpx-engine/startup-timing.js";
import {
  createFileSystemSandboxCallbackBridgeQueueClient,
  sandboxCallbackBridgeDirectories,
  startSandboxCallbackBridgeWorker,
  type SandboxCallbackBridgeQueueClient,
} from "./sandbox-callback-bridge.js";
import {
  createAdaptivePollBackoff,
  createBridgePollCircuitBreaker,
  createCancelableSleep,
  DEFAULT_BRIDGE_MAX_CONSECUTIVE_POLL_FAILURES,
  DEFAULT_BRIDGE_MAX_CONSECUTIVE_TRANSPORT_ERRORS,
  DEFAULT_BRIDGE_MAX_IDLE_POLL_INTERVAL_MS,
  DEFAULT_TAIL_MAX_IDLE_POLL_INTERVAL_MS,
  isFatalBridgeTransportError,
  resolveWatchdogSafeMaxIdlePollIntervalMs,
} from "./sandbox-callback-bridge-polling.js";
import { createSandboxRunLogTailFactory } from "./sandbox-run-log-stream.js";
import type { RunProcessResult } from "./server-utils.js";

function encodeTailTick(stdout: Buffer, stderr: Buffer): string {
  return [
    "__PAPERCLIP_RUN_LOG_STDOUT__",
    stdout.toString("base64"),
    "__PAPERCLIP_RUN_LOG_STDERR__",
    stderr.toString("base64"),
    "__PAPERCLIP_RUN_LOG_END__",
    "",
  ].join("\n");
}

function createWorkerErrorCapture(): { runtimeSpan: RuntimeSpanRunner; workerErrors: string[] } {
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
  return { runtimeSpan, workerErrors };
}

describe("sandbox callback bridge polling backoff and transport circuit breaker", () => {
  const cleanupDirs: string[] = [];
  const cleanupFns: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanupFns.length > 0) await cleanupFns.pop()!().catch(() => undefined);
    while (cleanupDirs.length > 0) await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  });

  async function createQueueFixture(prefix: string) {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), prefix));
    cleanupDirs.push(rootDir);
    const queueDir = path.posix.join(rootDir, "queue");
    const directories = sandboxCallbackBridgeDirectories(queueDir);
    await mkdir(directories.requestsDir, { recursive: true });
    return { queueDir, directories, fsClient: createFileSystemSandboxCallbackBridgeQueueClient() };
  }

  async function writeRequest(
    client: SandboxCallbackBridgeQueueClient,
    requestsDir: string,
    id: string,
  ) {
    await client.writeTextFile(
      path.posix.join(requestsDir, `${id}.json`),
      `${JSON.stringify({
        id,
        method: "GET",
        path: "/api/agents/me",
        query: "",
        headers: {},
        body: "",
        createdAt: new Date().toISOString(),
      })}\n`,
    );
  }

  describe("createAdaptivePollBackoff", () => {
    it("ramps exponentially from active interval to the idle cap and resets immediately on work", () => {
      const bridgeBackoff = createAdaptivePollBackoff({
        baseIntervalMs: 100,
        maxIntervalMs: DEFAULT_BRIDGE_MAX_IDLE_POLL_INTERVAL_MS,
      });
      expect(bridgeBackoff.nextIdleDelayMs()).toBe(100);
      expect(bridgeBackoff.nextIdleDelayMs()).toBe(200);
      expect(bridgeBackoff.nextIdleDelayMs()).toBe(400);
      expect(bridgeBackoff.nextIdleDelayMs()).toBe(800);
      expect(bridgeBackoff.nextIdleDelayMs()).toBe(1_600);
      expect(bridgeBackoff.nextIdleDelayMs()).toBe(2_000);
      expect(bridgeBackoff.nextIdleDelayMs()).toBe(2_000);
      expect(bridgeBackoff.currentDelayMs()).toBe(2_000);

      bridgeBackoff.reset();
      expect(bridgeBackoff.currentDelayMs()).toBe(100);
      expect(bridgeBackoff.nextIdleDelayMs()).toBe(100);
      expect(bridgeBackoff.nextIdleDelayMs()).toBe(200);

      // Combined steady-state idle poll rate for bridge (30/min) + log tail (30/min) stays < 100/min.
      const combinedIdlePollsPerMin =
        60_000 / DEFAULT_BRIDGE_MAX_IDLE_POLL_INTERVAL_MS +
        60_000 / DEFAULT_TAIL_MAX_IDLE_POLL_INTERVAL_MS;
      expect(combinedIdlePollsPerMin).toBeLessThan(100);
    });

    it("never overflows after long idle streaks and respects baseIntervalMs > maxIntervalMs", () => {
      const backoff = createAdaptivePollBackoff({ baseIntervalMs: 250, maxIntervalMs: 2_000 });
      for (let i = 0; i < 200; i += 1) {
        const delay = backoff.nextIdleDelayMs();
        expect(Number.isFinite(delay)).toBe(true);
        expect(delay).toBeGreaterThanOrEqual(250);
        expect(delay).toBeLessThanOrEqual(2_000);
      }

      const floored = createAdaptivePollBackoff({ baseIntervalMs: 3_000, maxIntervalMs: 500 });
      expect(floored.nextIdleDelayMs()).toBe(3_000);
      expect(floored.nextIdleDelayMs()).toBe(3_000);
    });
  });

  describe("resolveWatchdogSafeMaxIdlePollIntervalMs", () => {
    it("clamps idle backoff safely below watchdogTimeoutMs / 4 while honoring pollIntervalMs floor", () => {
      expect(resolveWatchdogSafeMaxIdlePollIntervalMs({ pollIntervalMs: 100, watchdogTimeoutMs: 20_000 })).toBe(2_000);
      expect(resolveWatchdogSafeMaxIdlePollIntervalMs({ pollIntervalMs: 100, watchdogTimeoutMs: 1_000 })).toBe(250);
      expect(resolveWatchdogSafeMaxIdlePollIntervalMs({ pollIntervalMs: 100, watchdogTimeoutMs: 50 })).toBe(100);
      expect(
        resolveWatchdogSafeMaxIdlePollIntervalMs({
          pollIntervalMs: 100,
          watchdogTimeoutMs: 20_000,
          requestedMaxIdlePollIntervalMs: 600,
        }),
      ).toBe(600);
    });
  });

  describe("isFatalBridgeTransportError", () => {
    it("detects HTTP/2, broken pipe, IPC close, connection refused, and dead worker errors across cause chains", () => {
      const fatalCases: unknown[] = [
        new Error("[internal] Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM"),
        new Error("list /remote/requests failed: NGHTTP2_PROTOCOL_ERROR"),
        Object.assign(new Error("session died"), { code: "ERR_HTTP2_SESSION_ERROR" }),
        Object.assign(new Error("goaway"), { code: "ERR_HTTP2_GOAWAY_SESSION" }),
        new Error("Remote server sent GOAWAY frame"),
        new Error("HTTP/2 session closed unexpectedly"),
        Object.assign(new Error("write failed"), { code: "EPIPE" }),
        new Error("write EPIPE: broken pipe"),
        Object.assign(new Error("ipc closed"), { code: "ERR_IPC_CHANNEL_CLOSED" }),
        new Error("Channel closed"),
        Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }),
        new Error("sandbox plugin worker exited with code 137"),
        new Error("RPC transport closed"),
        "NGHTTP2_ENHANCE_YOUR_CALM",
        new Error("outer wrapper", {
          cause: new Error("mid wrapper", {
            cause: new Error("[internal] Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM"),
          }),
        }),
        new AggregateError([Object.assign(new Error("refused"), { code: "ECONNREFUSED" })], "all failed"),
      ];

      for (const sample of fatalCases) {
        expect(isFatalBridgeTransportError(sample), String(sample)).toBe(true);
      }
    });

    it("does not misclassify transient resets, timeouts, or file-not-found errors, and survives cyclic causes", () => {
      const cyclic: { message: string; cause?: unknown } = { message: "transient hiccup" };
      cyclic.cause = cyclic;

      const nonFatalCases: unknown[] = [
        new Error("list requests failed: kex_exchange_identification: read: Connection reset by peer"),
        new Error("Sandbox callback bridge list requests timed out after 10000ms."),
        new Error("cat: ghost.json: No such file or directory"),
        new Error("exit code 1"),
        cyclic,
        null,
        undefined,
      ];

      for (const sample of nonFatalCases) {
        expect(isFatalBridgeTransportError(sample), String(sample)).toBe(false);
      }
    });
  });

  describe("createBridgePollCircuitBreaker", () => {
    it("trips after 5 consecutive fatal transport errors and resets after transient 1-4 failure recovery", () => {
      const breaker = createBridgePollCircuitBreaker();
      const h2Error = new Error("[internal] Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM");

      for (let i = 1; i < DEFAULT_BRIDGE_MAX_CONSECUTIVE_TRANSPORT_ERRORS; i += 1) {
        const outcome = breaker.recordPollFailure(h2Error);
        expect(outcome.tripped).toBe(false);
        expect(outcome.isTransportError).toBe(true);
        expect(outcome.consecutiveTransportErrors).toBe(i);
      }

      // A single healthy idle poll resets the streak.
      breaker.recordPollSuccess({ idle: true });
      expect(breaker.isOpen()).toBe(false);

      // Now fail 5 times consecutively -> trips on the 5th.
      let finalOutcome = breaker.recordPollFailure(h2Error);
      for (let i = 2; i <= DEFAULT_BRIDGE_MAX_CONSECUTIVE_TRANSPORT_ERRORS; i += 1) {
        finalOutcome = breaker.recordPollFailure(h2Error);
      }
      expect(finalOutcome.tripped).toBe(true);
      expect(finalOutcome.reason).toBe("transport_error");
      expect(finalOutcome.consecutiveTransportErrors).toBe(5);
      expect(breaker.isOpen()).toBe(true);
      expect(breaker.formatTripReason(finalOutcome)).toContain("5 consecutive transport errors");
    });

    it("trips after 20 consecutive unrecognized poll failures", () => {
      const breaker = createBridgePollCircuitBreaker();
      const genericError = new Error("list failed: unknown gateway hiccup");

      for (let i = 1; i < DEFAULT_BRIDGE_MAX_CONSECUTIVE_POLL_FAILURES; i += 1) {
        const outcome = breaker.recordPollFailure(genericError);
        expect(outcome.tripped).toBe(false);
        expect(outcome.isTransportError).toBe(false);
      }
      const tripped = breaker.recordPollFailure(genericError);
      expect(tripped.tripped).toBe(true);
      expect(tripped.reason).toBe("poll_failure_limit");
      expect(tripped.consecutiveFailures).toBe(20);
      expect(breaker.isOpen()).toBe(true);
      expect(breaker.formatTripReason(tripped)).toContain("20 consecutive poll failures");
    });

    it("counts transport failures during request processing but ignores non-transport request timeouts", () => {
      const breaker = createBridgePollCircuitBreaker({ maxConsecutiveTransportErrors: 2 });
      const timeoutError = new Error("Sandbox callback bridge process request req-1.json timed out after 10000ms.");
      expect(breaker.recordRequestTransportFailure(timeoutError).tripped).toBe(false);
      expect(breaker.recordRequestTransportFailure(timeoutError).tripped).toBe(false);

      const h2Error = new Error("NGHTTP2_ENHANCE_YOUR_CALM");
      expect(breaker.recordPollFailure(h2Error).tripped).toBe(false);
      // Listing succeeded with work; transport streak stays until a request actually succeeds.
      breaker.recordPollSuccess({ idle: false });
      const trip = breaker.recordRequestTransportFailure(h2Error);
      expect(trip.tripped).toBe(true);
      expect(trip.reason).toBe("transport_error");
    });
  });

  describe("createCancelableSleep", () => {
    it("wakes immediately when wake() is called during a long sleep", async () => {
      const sleeper = createCancelableSleep();
      const startedAt = Date.now();
      const pending = sleeper.sleep(10_000);
      setTimeout(() => sleeper.wake(), 20);
      await pending;
      expect(Date.now() - startedAt).toBeLessThan(500);
    });
  });

  describe("startSandboxCallbackBridgeWorker adaptive backoff and circuit breaker", () => {
    it("backs off exponentially while idle, snaps back when requests arrive, and wakes immediately on stop()", async () => {
      const { queueDir, directories, fsClient } = await createQueueFixture("paperclip-bridge-backoff-");
      const listTimestamps: number[] = [];
      const client: SandboxCallbackBridgeQueueClient = {
        ...fsClient,
        listJsonFiles: async (dirPath) => {
          listTimestamps.push(Date.now());
          return fsClient.listJsonFiles(dirPath);
        },
      };

      const worker = await startSandboxCallbackBridgeWorker({
        client,
        queueDir,
        pollIntervalMs: 15,
        maxIdlePollIntervalMs: 240,
        watchdogTimeoutMs: 10_000,
        authorizeRequest: async () => null,
        handleRequest: async (req) => ({ status: 200, body: req.id }),
      });
      cleanupFns.push(() => worker.stop({ drainTimeoutMs: 50 }));

      // Let the idle worker run ~450ms: fixed 15ms polling would do ~30 polls;
      // exponential backoff (15 -> 30 -> 60 -> 120 -> 240) does far fewer.
      await new Promise((resolve) => setTimeout(resolve, 450));
      const idleCalls = listTimestamps.length;
      expect(idleCalls).toBeLessThanOrEqual(10);
      expect(idleCalls).toBeGreaterThanOrEqual(4);
      const idleGaps = listTimestamps.slice(1).map((ts, index) => ts - listTimestamps[index]!);
      expect(Math.max(...idleGaps)).toBeGreaterThanOrEqual(100);

      // Enqueue a request and confirm it is relayed promptly and resets backoff.
      await writeRequest(fsClient, directories.requestsDir, "req-wake");
      await vi.waitFor(async () => {
        expect(await readdir(directories.responsesDir)).toContain("req-wake.json");
      }, { timeout: 2_000 });
      const response = JSON.parse(await readFile(path.posix.join(directories.responsesDir, "req-wake.json"), "utf8"));
      expect(response.status).toBe(200);
      expect(response.body).toBe("req-wake");

      // After active work, the immediate next idle gap resets back near pollIntervalMs.
      const countAtActivity = listTimestamps.length;
      await vi.waitFor(() => {
        expect(listTimestamps.length).toBeGreaterThanOrEqual(countAtActivity + 2);
      }, { timeout: 1_000 });
      const postActivityGap = listTimestamps[countAtActivity + 1]! - listTimestamps[countAtActivity]!;
      expect(postActivityGap).toBeLessThan(120);

      // Wait until the worker enters a long idle sleep, then verify stop() wakes immediately.
      await worker.stop({ drainTimeoutMs: 100 });
    });

    it("wakes an idle worker sleeping on a multi-second backoff immediately on stop()", async () => {
      const { queueDir, fsClient } = await createQueueFixture("paperclip-bridge-stop-wake-");
      let listCalls = 0;
      const client: SandboxCallbackBridgeQueueClient = {
        ...fsClient,
        listJsonFiles: async (dirPath) => {
          listCalls += 1;
          return fsClient.listJsonFiles(dirPath);
        },
      };

      const worker = await startSandboxCallbackBridgeWorker({
        client,
        queueDir,
        pollIntervalMs: 50,
        maxIdlePollIntervalMs: 5_000,
        watchdogTimeoutMs: 30_000,
        authorizeRequest: async () => null,
        handleRequest: async () => ({ status: 200, body: "ok" }),
      });
      cleanupFns.push(() => worker.stop({ drainTimeoutMs: 50 }));

      // Wait for at least 5 idle polls so backoff exceeds 800ms.
      await vi.waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(5), { timeout: 3_000 });

      const stopStartedAt = Date.now();
      await worker.stop({ drainTimeoutMs: 2_000 });
      expect(Date.now() - stopStartedAt).toBeLessThan(500);
    });

    it("never false-trips the watchdog when watchdogTimeoutMs is shorter than the default 2s idle cap", async () => {
      const { queueDir, fsClient } = await createQueueFixture("paperclip-bridge-watchdog-clamp-");
      const { runtimeSpan, workerErrors } = createWorkerErrorCapture();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const worker = await startSandboxCallbackBridgeWorker({
          client: fsClient,
          queueDir,
          pollIntervalMs: 15,
          watchdogTimeoutMs: 250,
          runtimeSpan,
          authorizeRequest: async () => null,
          handleRequest: async () => ({ status: 200, body: "ok" }),
        });
        cleanupFns.push(() => worker.stop({ drainTimeoutMs: 50 }));

        await new Promise((resolve) => setTimeout(resolve, 450));
        expect(workerErrors).toEqual([]);
        await worker.stop({ drainTimeoutMs: 50 });
      } finally {
        warn.mockRestore();
      }
    });

    it("circuit-breaks after 5 consecutive NGHTTP2_ENHANCE_YOUR_CALM errors and stops making RPCs including on stop()", async () => {
      const { runtimeSpan, workerErrors } = createWorkerErrorCapture();
      const warnings: string[] = [];
      const warn = vi.spyOn(console, "warn").mockImplementation((msg: unknown) => {
        warnings.push(String(msg));
      });
      const listJsonFiles = vi.fn(async (): Promise<string[]> => {
        throw new Error("[internal] Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM");
      });
      const readTextFile = vi.fn(async () => "");
      const writeTextFile = vi.fn(async () => {});

      try {
        const worker = await startSandboxCallbackBridgeWorker({
          client: {
            makeDir: async () => {},
            makeDirs: async () => {},
            listJsonFiles,
            readTextFile,
            writeTextFile,
            rename: async () => {},
            remove: async () => {},
          },
          queueDir: "/virtual-bridge/h2-storm",
          pollIntervalMs: 5,
          watchdogTimeoutMs: 10_000,
          runtimeSpan,
          authorizeRequest: async () => null,
          handleRequest: async () => ({ status: 200, body: "ok" }),
        });
        cleanupFns.push(() => worker.stop({ drainTimeoutMs: 50 }));

        await vi.waitFor(() => {
          expect(workerErrors.some((msg) => msg.includes("circuit breaker open after 5 consecutive transport errors"))).toBe(true);
        }, { timeout: 3_000 });

        const callsAtTrip = listJsonFiles.mock.calls.length;
        expect(callsAtTrip).toBe(5);

        // Wait longer than the failure backoff to prove polling has completely stopped.
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(listJsonFiles.mock.calls.length).toBe(5);

        // Calling stop() after circuit breaker open must not issue extra RPCs to the dead transport.
        await worker.stop({ drainTimeoutMs: 100 });
        expect(listJsonFiles.mock.calls.length).toBe(5);
        expect(readTextFile).not.toHaveBeenCalled();
        expect(writeTextFile).not.toHaveBeenCalled();
        expect(warnings.some((line) => line.includes("transient poll failure 5"))).toBe(false);
        expect(workerErrors.some((msg) => msg.includes("transient poll failure 1; retrying"))).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });

    it("recovers cleanly when 1-4 HTTP/2 transport errors clear before the circuit breaker threshold", async () => {
      const { queueDir, directories, fsClient } = await createQueueFixture("paperclip-bridge-h2-recover-");
      const { runtimeSpan, workerErrors } = createWorkerErrorCapture();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let listCalls = 0;

      const client: SandboxCallbackBridgeQueueClient = {
        ...fsClient,
        listJsonFiles: async (dirPath) => {
          listCalls += 1;
          if (listCalls <= 4) {
            throw new Error("[internal] Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM");
          }
          return fsClient.listJsonFiles(dirPath);
        },
      };

      try {
        const worker = await startSandboxCallbackBridgeWorker({
          client,
          queueDir,
          pollIntervalMs: 5,
          watchdogTimeoutMs: 10_000,
          runtimeSpan,
          authorizeRequest: async () => null,
          handleRequest: async (req) => ({ status: 200, body: `ok:${req.id}` }),
        });
        cleanupFns.push(() => worker.stop({ drainTimeoutMs: 50 }));

        await writeRequest(fsClient, directories.requestsDir, "req-recovered");
        await vi.waitFor(async () => {
          expect(await readdir(directories.responsesDir)).toContain("req-recovered.json");
        }, { timeout: 3_000 });

        const response = JSON.parse(
          await readFile(path.posix.join(directories.responsesDir, "req-recovered.json"), "utf8"),
        );
        expect(response.status).toBe(200);
        expect(response.body).toBe("ok:req-recovered");
        expect(workerErrors.some((msg) => msg.includes("circuit breaker open"))).toBe(false);
        await worker.stop({ drainTimeoutMs: 50 });
      } finally {
        warn.mockRestore();
      }
    });

    it("caps unrecognized persistent poll failures at maxConsecutivePollFailures", async () => {
      const { runtimeSpan, workerErrors } = createWorkerErrorCapture();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const listJsonFiles = vi.fn(async (): Promise<string[]> => {
        throw new Error("list requests failed: opaque upstream gateway error");
      });

      try {
        const worker = await startSandboxCallbackBridgeWorker({
          client: {
            makeDir: async () => {},
            makeDirs: async () => {},
            listJsonFiles,
            readTextFile: async () => "",
            writeTextFile: async () => {},
            rename: async () => {},
            remove: async () => {},
          },
          queueDir: "/virtual-bridge/generic-storm",
          pollIntervalMs: 2,
          maxConsecutivePollFailures: 6,
          watchdogTimeoutMs: 10_000,
          runtimeSpan,
          authorizeRequest: async () => null,
          handleRequest: async () => ({ status: 200, body: "ok" }),
        });
        cleanupFns.push(() => worker.stop({ drainTimeoutMs: 50 }));

        await vi.waitFor(() => {
          expect(workerErrors.some((msg) => msg.includes("circuit breaker open after 6 consecutive poll failures"))).toBe(true);
        }, { timeout: 3_000 });

        expect(listJsonFiles).toHaveBeenCalledTimes(6);
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(listJsonFiles).toHaveBeenCalledTimes(6);
        await worker.stop({ drainTimeoutMs: 50 });
        expect(listJsonFiles).toHaveBeenCalledTimes(6);
      } finally {
        warn.mockRestore();
      }
    });

    it("aborts in-flight handlers without hammering the dead transport when the circuit breaker opens", async () => {
      const { runtimeSpan, workerErrors } = createWorkerErrorCapture();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let listCalls = 0;
      let handlerStarted!: () => void;
      const startedPromise = new Promise<void>((resolve) => {
        handlerStarted = resolve;
      });
      let handlerAborted = false;
      const writeResponseFile = vi.fn(async () => ({ wrote: true }));
      const writeTextFile = vi.fn(async () => {});

      const client: SandboxCallbackBridgeQueueClient = {
        makeDir: async () => {},
        makeDirs: async () => {},
        listJsonFiles: async () => {
          listCalls += 1;
          if (listCalls === 1) {
            return ["req-inflight.json"];
          }
          throw new Error("[internal] Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM");
        },
        readTextFile: async () =>
          JSON.stringify({
            id: "req-inflight",
            method: "POST",
            path: "/api/issues/1/comments",
            query: "",
            headers: {},
            body: "{}",
            createdAt: new Date().toISOString(),
          }),
        writeTextFile,
        writeResponseFile,
        rename: async () => {},
        remove: async () => {},
      };

      try {
        const worker = await startSandboxCallbackBridgeWorker({
          client,
          queueDir: "/virtual-bridge/inflight-trip",
          pollIntervalMs: 5,
          iterationTimeoutMs: 40,
          abortedHandlerGraceMs: 250,
          watchdogTimeoutMs: 10_000,
          maxConsecutiveTransportErrors: 3,
          runtimeSpan,
          authorizeRequest: async () => null,
          handleRequest: (_req, options) =>
            new Promise((_resolve, reject) => {
              handlerStarted();
              options?.signal.addEventListener(
                "abort",
                () => {
                  handlerAborted = true;
                  reject(options.signal.reason);
                },
                { once: true },
              );
            }),
        });
        cleanupFns.push(() => worker.stop({ drainTimeoutMs: 50 }));

        await startedPromise;
        await vi.waitFor(() => {
          expect(workerErrors.some((msg) => msg.includes("circuit breaker open after 3 consecutive transport errors"))).toBe(true);
        }, { timeout: 3_000 });

        expect(handlerAborted).toBe(true);
        const writesAtTrip = writeResponseFile.mock.calls.length + writeTextFile.mock.calls.length;
        const listsAtTrip = listCalls;

        // Wait past abortedHandlerGraceMs to confirm no backstop timers keep hammering the dead client.
        await new Promise((resolve) => setTimeout(resolve, 350));
        expect(writeResponseFile.mock.calls.length + writeTextFile.mock.calls.length).toBe(writesAtTrip);
        expect(listCalls).toBe(listsAtTrip);

        await worker.stop({ drainTimeoutMs: 50 });
        expect(listCalls).toBe(listsAtTrip);
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe("createSandboxRunLogTailFactory adaptive idle backoff", () => {
    it("backs off exponentially when no log bytes arrive and snaps back when output resumes", async () => {
      const tickTimestamps: number[] = [];
      let emitNext = false;
      const chunks: string[] = [];

      const runner = {
        execute: vi.fn(async (): Promise<RunProcessResult> => {
          tickTimestamps.push(Date.now());
          const out = emitNext ? Buffer.from("line\n", "utf8") : Buffer.alloc(0);
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            stdout: encodeTailTick(out, Buffer.alloc(0)),
            stderr: "",
            pid: null,
            startedAt: new Date().toISOString(),
          };
        }),
      };

      const tail = createSandboxRunLogTailFactory({
        runner,
        remoteCwd: "/workspace",
        logsDir: "/workspace/.paperclip-runtime/claude/paperclip-bridge/queue/logs",
        pollIntervalMs: 15,
        maxIdlePollIntervalMs: 240,
        tickTimeoutMs: 500,
      }).create();

      tail.start(async (_stream, chunk) => {
        chunks.push(chunk);
      });
      cleanupFns.push(() => tail.abort());

      // Idle for ~450ms: exponential backoff keeps exec count low and grows the gap.
      await new Promise((resolve) => setTimeout(resolve, 450));
      const idleTicks = tickTimestamps.length;
      expect(idleTicks).toBeLessThanOrEqual(10);
      expect(idleTicks).toBeGreaterThanOrEqual(3);
      const idleGaps = tickTimestamps.slice(1).map((ts, index) => ts - tickTimestamps[index]!);
      expect(Math.max(...idleGaps)).toBeGreaterThanOrEqual(90);

      // Resume output: backoff resets to pollIntervalMs (15ms) and streams quickly.
      emitNext = true;
      await vi.waitFor(() => {
        expect(chunks.length).toBeGreaterThanOrEqual(3);
      }, { timeout: 2_000 });
      const activeTimestamps = tickTimestamps.slice(-3);
      const activeGap = activeTimestamps[2]! - activeTimestamps[1]!;
      expect(activeGap).toBeLessThan(100);

      // Switch back to silent and verify finish() wakes an idle sleep promptly.
      emitNext = false;
      const finishStartedAt = Date.now();
      await tail.finish({ stdout: chunks.join(""), stderr: "" });
      expect(Date.now() - finishStartedAt).toBeLessThan(500);
    });
  });
});
