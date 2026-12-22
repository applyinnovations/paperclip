// Fork tests (APP-4889) for the in-sandbox long-poll + folded request read
// seam in sandbox-callback-bridge-long-poll.ts. Upstream's
// sandbox-callback-bridge.test.ts is unchanged.
import { execFile as execFileCb } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeSpanRunner } from "./acpx-engine/startup-timing.js";
import type { CommandManagedRuntimeRunner } from "./command-managed-runtime.js";
import {
  createCommandManagedSandboxCallbackBridgeQueueClient,
  sandboxCallbackBridgeDirectories,
  startSandboxCallbackBridgeWorker,
} from "./sandbox-callback-bridge.js";
import { sandboxBridgeEnvelopeLimit } from "./sandbox-callback-bridge-body.js";
import {
  computeBridgeLongPollWaitMs,
  DEFAULT_BRIDGE_LONG_POLL_WAIT_MS,
  parseBridgeLongPollOutput,
} from "./sandbox-callback-bridge-long-poll.js";
import type { RunProcessResult } from "./server-utils.js";

const execFile = promisify(execFileCb);

describe("sandbox callback bridge long-poll", () => {
  const cleanupDirs: string[] = [];
  const cleanupFns: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (cleanupFns.length > 0) await cleanupFns.pop()!().catch(() => undefined);
    while (cleanupDirs.length > 0) await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  });

  function createCountingShellRunner(): {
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

  async function writeAtomicRequest(requestsDir: string, fileName: string, body: string) {
    const tempPath = path.join(requestsDir, `${fileName}.tmp`);
    const finalPath = path.join(requestsDir, fileName);
    await writeFile(tempPath, body, "utf8");
    // Ensure POSIX rename atomicity just like the in-sandbox gateway.
    await execFile("mv", [tempPath, finalPath]);
  }

  it("bounds the bridge long-poll wait below iteration and watchdog timeouts", () => {
    expect(computeBridgeLongPollWaitMs({
      iterationTimeoutMs: 10_000,
      watchdogTimeoutMs: 20_000,
      pollIntervalMs: 100,
    })).toBe(DEFAULT_BRIDGE_LONG_POLL_WAIT_MS);

    const shortWait = computeBridgeLongPollWaitMs({
      iterationTimeoutMs: 800,
      watchdogTimeoutMs: 2_000,
      pollIntervalMs: 50,
    });
    expect(shortWait).toBeGreaterThan(0);
    expect(shortWait).toBeLessThan(800);

    expect(computeBridgeLongPollWaitMs({
      iterationTimeoutMs: 100,
      watchdogTimeoutMs: 200,
      pollIntervalMs: 100,
    })).toBe(0);
  });

  it("parses empty, ok, oversize, deferred, missing, and grown items", () => {
    const okPayload = JSON.stringify({ id: "req-1", method: "GET", path: "/api/agents/me", body: "" });
    const okB64 = Buffer.from(okPayload, "utf8").toString("base64");
    const grownB64 = Buffer.from("x".repeat(65), "utf8").toString("base64");
    const stdout = [
      "__PAPERCLIP_BRIDGE_POLL_START__",
      `__PAPERCLIP_BRIDGE_POLL_ITEM__ OK ${Buffer.byteLength(okPayload)} b.json`,
      okB64,
      "__PAPERCLIP_BRIDGE_POLL_ITEM_END__ OK",
      "__PAPERCLIP_BRIDGE_POLL_ITEM__ OVERSIZE 999 a.json",
      "__PAPERCLIP_BRIDGE_POLL_ITEM_END__ OK",
      "__PAPERCLIP_BRIDGE_POLL_ITEM__ DEFERRED 50 c.json",
      "__PAPERCLIP_BRIDGE_POLL_ITEM_END__ OK",
      "__PAPERCLIP_BRIDGE_POLL_ITEM__ OK 10 gone.json",
      "",
      "__PAPERCLIP_BRIDGE_POLL_ITEM_END__ MISSING",
      "__PAPERCLIP_BRIDGE_POLL_ITEM__ OK 10 grew.json",
      grownB64,
      "__PAPERCLIP_BRIDGE_POLL_ITEM_END__ OK",
      "__PAPERCLIP_BRIDGE_POLL_END__",
    ].join("\n");

    const parsed = parseBridgeLongPollOutput(stdout, 64);
    expect(parsed).toEqual([
      { fileName: "a.json", size: 999 },
      { fileName: "b.json", size: Buffer.byteLength(okPayload), raw: okPayload },
      { fileName: "c.json", size: 50 },
      { fileName: "grew.json", size: 65 },
    ]);

    expect(parseBridgeLongPollOutput("__PAPERCLIP_BRIDGE_POLL_START__\n__PAPERCLIP_BRIDGE_POLL_END__\n", 64)).toEqual([]);
    expect(() => parseBridgeLongPollOutput("truncated output", 64)).toThrow(/unparseable/i);
  });

  it("returns empty after the idle wait bound without tripping the watchdog (POSIX sh)", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-bridge-longpoll-idle-"));
    cleanupDirs.push(rootDir);
    const queueDir = path.join(rootDir, "queue");
    const { runner, scripts } = createCountingShellRunner();
    const { runtimeSpan, workerErrors } = createWorkerErrorCapture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const client = createCommandManagedSandboxCallbackBridgeQueueClient({
        runner,
        remoteCwd: rootDir,
        timeoutMs: 5_000,
        shellCommand: "sh",
      });
      const worker = await startSandboxCallbackBridgeWorker({
        client,
        queueDir,
        pollIntervalMs: 50,
        iterationTimeoutMs: 900,
        watchdogTimeoutMs: 1_500,
        runtimeSpan,
        authorizeRequest: async () => null,
        handleRequest: async () => ({ status: 200, body: "ok" }),
      });
      cleanupFns.push(() => worker.stop({ drainTimeoutMs: 50 }));

      // Wait past two 450 ms idle waits (~1.05 s) so multiple empty long-poll
      // iterations complete while staying well below the 1.5 s watchdog.
      await new Promise((resolve) => setTimeout(resolve, 1_050));
      const idleExecs = scripts.filter((s) => s.includes("__PAPERCLIP_BRIDGE_POLL_START__")).length;

      // Without long-poll, 1.05 s at 50 ms polling would run ~21 execs.
      // With a 450 ms wait bound, only 2–3 execs run and the watchdog never trips.
      expect(idleExecs).toBeGreaterThanOrEqual(2);
      expect(idleExecs).toBeLessThanOrEqual(4);
      expect(workerErrors).toEqual([]);
      expect(warn).not.toHaveBeenCalled();

      await worker.stop({ drainTimeoutMs: 50 });
    } finally {
      warn.mockRestore();
    }
  });

  it.each(["sh", "bash"] as const)(
    "serves a request that arrives mid-wait promptly and folds size+read into the wait exec (%s)",
    async (shellCommand) => {
      const rootDir = await mkdtemp(path.join(os.tmpdir(), `paperclip-bridge-longpoll-midwait-${shellCommand}-`));
      cleanupDirs.push(rootDir);
      const queueDir = path.join(rootDir, "queue");
      const directories = sandboxCallbackBridgeDirectories(queueDir);
      const { runner, scripts } = createCountingShellRunner();

      const client = createCommandManagedSandboxCallbackBridgeQueueClient({
        runner,
        remoteCwd: rootDir,
        timeoutMs: 10_000,
        shellCommand,
      });
      const handled: string[] = [];
      const worker = await startSandboxCallbackBridgeWorker({
        client,
        queueDir,
        pollIntervalMs: 50,
        iterationTimeoutMs: 4_000,
        watchdogTimeoutMs: 10_000,
        authorizeRequest: async () => null,
        handleRequest: async (request) => {
          handled.push(`${request.method} ${request.path}:${String(request.body)}`);
          return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true }) };
        },
      });
      cleanupFns.push(() => worker.stop({ drainTimeoutMs: 50 }));

      // Wait until the worker is blocked inside the 2 s in-sandbox wait loop.
      await new Promise((resolve) => setTimeout(resolve, 150));
      const publishedAt = Date.now();
      await writeAtomicRequest(
        directories.requestsDir,
        "req-midwait.json",
        `${JSON.stringify({
          id: "req-midwait",
          method: "POST",
          path: "/api/agents/me",
          query: "",
          headers: {},
          body: "hello-midwait",
          createdAt: new Date().toISOString(),
        })}\n`,
      );

      let responseFile = "";
      await vi.waitFor(async () => {
        responseFile = (await readdir(directories.responsesDir)).find((name) => name.endsWith(".json")) ?? "";
        expect(responseFile).toBe("req-midwait.json");
      }, { timeout: 1_500 });
      const latencyMs = Date.now() - publishedAt;

      // Prompt delivery well before the 2 s idle wait bound expires.
      expect(latencyMs).toBeLessThan(1_200);
      expect(handled).toEqual(["POST /api/agents/me:hello-midwait"]);
      const response = JSON.parse(await readFile(path.join(directories.responsesDir, responseFile), "utf8"));
      expect(response.status).toBe(200);

      // Folded reads eliminate standalone fileSize (`wc -c < ...`) and
      // readTextFile (`head -c ... | base64` outside the wait script) execs.
      const standaloneSizeExecs = scripts.filter((s) => s.startsWith("wc -c < "));
      const standaloneReadExecs = scripts.filter((s) => s.startsWith("head -c ") || s.startsWith("base64 < "));
      expect(standaloneSizeExecs).toEqual([]);
      expect(standaloneReadExecs).toEqual([]);

      await worker.stop({ drainTimeoutMs: 50 });
    },
  );

  it("still rejects oversize envelopes (413 without reading) and oversize bodies (400)", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-bridge-longpoll-oversize-"));
    cleanupDirs.push(rootDir);
    const queueDir = path.join(rootDir, "queue");
    const directories = sandboxCallbackBridgeDirectories(queueDir);
    const { runner, scripts } = createCountingShellRunner();

    const maxBodyBytes = 32;
    const maxEnvelopeBytes = sandboxBridgeEnvelopeLimit(maxBodyBytes);
    const handleRequest = vi.fn(async () => ({ status: 200, body: "unexpected" }));

    const client = createCommandManagedSandboxCallbackBridgeQueueClient({
      runner,
      remoteCwd: rootDir,
      timeoutMs: 10_000,
      shellCommand: "sh",
    });
    const worker = await startSandboxCallbackBridgeWorker({
      client,
      queueDir,
      maxBodyBytes,
      pollIntervalMs: 50,
      iterationTimeoutMs: 4_000,
      watchdogTimeoutMs: 10_000,
      authorizeRequest: async () => null,
      handleRequest,
    });
    cleanupFns.push(() => worker.stop({ drainTimeoutMs: 50 }));

    // 1. Oversize envelope (> maxEnvelopeBytes): rejected as 413 without standalone reads.
    await writeAtomicRequest(
      directories.requestsDir,
      "req-oversize-envelope.json",
      "x".repeat(maxEnvelopeBytes + 1024),
    );
    // 2. Oversize body inside an envelope <= maxEnvelopeBytes: rejected as 400.
    await writeAtomicRequest(
      directories.requestsDir,
      "req-oversize-body.json",
      `${JSON.stringify({
        id: "req-oversize-body",
        method: "POST",
        path: "/api/agents/me",
        query: "",
        headers: {},
        body: "a".repeat(maxBodyBytes + 1),
        createdAt: new Date().toISOString(),
      })}\n`,
    );

    await vi.waitFor(async () => {
      const files = (await readdir(directories.responsesDir)).filter((name) => name.endsWith(".json")).sort();
      expect(files).toEqual(["req-oversize-body.json", "req-oversize-envelope.json"]);
    }, { timeout: 3_000 });

    const envelopeResp = JSON.parse(
      await readFile(path.join(directories.responsesDir, "req-oversize-envelope.json"), "utf8"),
    );
    expect(envelopeResp.status).toBe(413);
    expect(JSON.parse(envelopeResp.body)).toEqual({
      error: "Bridge request envelope exceeded the configured size limit.",
    });

    const bodyResp = JSON.parse(
      await readFile(path.join(directories.responsesDir, "req-oversize-body.json"), "utf8"),
    );
    expect(bodyResp.status).toBe(400);
    expect(JSON.parse(bodyResp.body)).toEqual({ error: "Invalid bridge request payload." });
    expect(handleRequest).not.toHaveBeenCalled();

    expect(scripts.filter((s) => s.startsWith("wc -c < "))).toEqual([]);
    expect(scripts.filter((s) => s.startsWith("head -c ") || s.startsWith("base64 < "))).toEqual([]);

    await worker.stop({ drainTimeoutMs: 50 });
  });

  it("skips excluded guarded files inside the sandbox wait loop and returns new requests", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-bridge-longpoll-exclude-"));
    cleanupDirs.push(rootDir);
    const requestsDir = path.join(rootDir, "requests");
    await mkdir(requestsDir, { recursive: true });
    await writeAtomicRequest(requestsDir, "req-guarded.json", '{"id":"req-guarded"}\n');

    const { runner } = createCountingShellRunner();
    const client = createCommandManagedSandboxCallbackBridgeQueueClient({
      runner,
      remoteCwd: rootDir,
      timeoutMs: 10_000,
      shellCommand: "sh",
    });

    const waitPromise = client.waitForJsonFiles!(requestsDir, {
      waitMs: 2_000,
      pollIntervalMs: 50,
      maxEnvelopeBytes: 4096,
      excludeFileNames: ["req-guarded.json"],
    });

    // Give the shell loop time to skip req-guarded.json and stay waiting.
    await new Promise((resolve) => setTimeout(resolve, 150));
    await writeAtomicRequest(requestsDir, "req-fresh.json", '{"id":"req-fresh"}\n');

    const results = await waitPromise;
    expect(results).toEqual([
      {
        fileName: "req-fresh.json",
        size: Buffer.byteLength('{"id":"req-fresh"}\n'),
        raw: '{"id":"req-fresh"}\n',
      },
    ]);
  });

  it("does not forward a prefetched sibling after a recovery pass already answered it with 503", async () => {
    // A long-poll wait folds request bodies into the poll result. When a
    // recovery pass (here the watchdog's failPendingRequests) 503s and removes
    // a queued request after that poll, the loop must not forward the stale
    // prefetched body of that request: the caller already got a retry-safe 503.
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-bridge-longpoll-stale-batch-"));
    cleanupDirs.push(rootDir);
    const queueDir = path.join(rootDir, "queue");
    const directories = sandboxCallbackBridgeDirectories(queueDir);
    const { runner } = createCountingShellRunner();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const client = createCommandManagedSandboxCallbackBridgeQueueClient({
        runner,
        remoteCwd: rootDir,
        timeoutMs: 10_000,
        shellCommand: "sh",
      });
      await mkdir(directories.requestsDir, { recursive: true });
      await writeAtomicRequest(
        directories.requestsDir,
        "01-first.json",
        `${JSON.stringify({ id: "01-first", method: "POST", path: "/api/agents/me", query: "", headers: {}, body: "", createdAt: new Date().toISOString() })}\n`,
      );
      await writeAtomicRequest(
        directories.requestsDir,
        "02-second.json",
        `${JSON.stringify({ id: "02-second", method: "POST", path: "/api/agents/me", query: "", headers: {}, body: "", createdAt: new Date().toISOString() })}\n`,
      );

      const handledIds: string[] = [];
      let authorizeCalls = 0;
      const worker = await startSandboxCallbackBridgeWorker({
        client,
        queueDir,
        pollIntervalMs: 50,
        iterationTimeoutMs: 5_000,
        watchdogTimeoutMs: 300,
        abortedHandlerGraceMs: 50,
        // Stall the first request's intake with no sandbox-channel I/O so the
        // watchdog trips and 503s every queued file, including 02-second,
        // while the loop still holds 02-second's prefetched body.
        authorizeRequest: async () => {
          authorizeCalls += 1;
          if (authorizeCalls === 1) {
            await new Promise((resolve) => setTimeout(resolve, 1_000));
          }
          return null;
        },
        handleRequest: async (request) => {
          handledIds.push(request.id);
          return {
            id: request.id,
            status: 200,
            headers: { "content-type": "application/json" },
            body: "{}",
            completedAt: new Date().toISOString(),
          };
        },
      });
      cleanupFns.push(() => worker.stop({ drainTimeoutMs: 50 }));

      await vi.waitFor(async () => {
        const files = (await readdir(directories.responsesDir)).filter((name) => name.endsWith(".json")).sort();
        expect(files).toEqual(["01-first.json", "02-second.json"]);
      }, { timeout: 3_000 });
      // Let the first intake finish and the loop reach 02-second's dispatch.
      await new Promise((resolve) => setTimeout(resolve, 1_500));

      const firstResp = JSON.parse(await readFile(path.join(directories.responsesDir, "01-first.json"), "utf8"));
      const secondResp = JSON.parse(await readFile(path.join(directories.responsesDir, "02-second.json"), "utf8"));
      expect(firstResp.status).toBe(503);
      expect(secondResp.status).toBe(503);
      expect(handledIds).toEqual([]);

      await worker.stop({ drainTimeoutMs: 50 });
    } finally {
      warn.mockRestore();
    }
  });
});
