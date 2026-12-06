// Fork tests (APP-1954) for the per-request phase timing in
// sandbox-callback-bridge-timing.ts and its two call sites in the queue worker.
// Upstream's sandbox-callback-bridge.test.ts is unchanged.
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeSpanRunner } from "./acpx-engine/startup-timing.js";
import {
  createFileSystemSandboxCallbackBridgeQueueClient,
  sandboxCallbackBridgeDirectories,
  startSandboxCallbackBridgeWorker,
} from "./sandbox-callback-bridge.js";
import { createBridgeRequestTiming } from "./sandbox-callback-bridge-timing.js";

describe("sandbox callback bridge request timing", () => {
  const cleanupDirs: string[] = [];
  const cleanupFns: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanupFns.length > 0) await cleanupFns.pop()!().catch(() => undefined);
    while (cleanupDirs.length > 0) await rm(cleanupDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  });

  async function queueWithRequests(prefix: string, ids: string[]) {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), prefix));
    cleanupDirs.push(rootDir);
    const queueDir = path.posix.join(rootDir, "queue");
    const directories = sandboxCallbackBridgeDirectories(queueDir);
    await mkdir(directories.requestsDir, { recursive: true });
    // Atomic publication, as the gateway does it.
    const client = createFileSystemSandboxCallbackBridgeQueueClient();
    for (const id of ids) {
      await client.writeTextFile(
        path.posix.join(directories.requestsDir, `${id}.json`),
        `${JSON.stringify({ id, method: "GET", path: "/api/agents/me", query: "", headers: {}, body: "", createdAt: new Date().toISOString() })}\n`,
      );
    }
    return { queueDir, directories };
  }

  // Records the run-level error the worker surfaces under the
  // `sandbox.callbackBridge.workerFailed` span and re-throws, like the real runner.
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

  it("reports each closed phase and the open one", () => {
    let clock = 1_000;
    const timing = createBridgeRequestTiming(() => clock);
    expect(timing.describe()).toBe("phase start, 0ms");
    timing.enter("stat");
    clock += 400;
    timing.enter("read");
    clock += 450;
    timing.enter("forward");
    clock += 9_000;
    expect(timing.elapsedMs()).toBe(9_850);
    expect(timing.describe()).toBe("phase forward, 9850ms: stat 400ms, read 450ms, forward 9000ms");
  });

  it("names the phase and each phase's time when a request times out, keeping the caller's message plain", async () => {
    // A slow API forward and a slow sandbox exec end in the same "timed out
    // after" error. The run trace and the server log must say which one took the
    // time, while the 504 the caller gets keeps its plain message.
    const { queueDir, directories } = await queueWithRequests("paperclip-bridge-timing-timeout-", ["req-slow"]);
    const { runtimeSpan, workerErrors } = createWorkerErrorCapture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const worker = await startSandboxCallbackBridgeWorker({
        client: createFileSystemSandboxCallbackBridgeQueueClient(),
        queueDir,
        iterationTimeoutMs: 100,
        watchdogTimeoutMs: 10_000,
        abortedHandlerGraceMs: 50,
        runtimeSpan,
        authorizeRequest: async () => null,
        // The forwarded API call outlasts the budget, then honours the abort.
        handleRequest: (_request, options) => new Promise((_resolve, reject) => {
          options?.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
        }),
      });
      cleanupFns.push(() => worker.stop({ drainTimeoutMs: 10 }));

      let responseFile = "";
      await vi.waitFor(async () => {
        responseFile = (await readdir(directories.responsesDir)).find((name) => name.endsWith(".json")) ?? "";
        expect(responseFile).not.toBe("");
      }, { timeout: 3_000 });
      const response = JSON.parse(await readFile(path.posix.join(directories.responsesDir, responseFile), "utf8"));
      expect(response.status).toBe(504);
      expect(response.body).not.toContain("phase ");
      const timing = /^Sandbox callback bridge worker failed: Sandbox callback bridge process request req-slow\.json timed out after 100ms\. \(phase forward, (\d+)ms: stat (\d+)ms, read (\d+)ms, authorize (\d+)ms, forward (\d+)ms\)$/
        .exec(workerErrors[0] ?? "");
      expect(timing, workerErrors[0]).not.toBeNull();
      // The open phase is named, the total covers the 100ms budget and the
      // phases never add up to more than the total. How the budget splits
      // between phases depends on the host's load, so a fixed floor on
      // `forward` alone flaked on a busy CI node (84ms of 100ms).
      const [totalMs, ...phaseMs] = timing!.slice(1).map(Number);
      expect(totalMs).toBeGreaterThanOrEqual(99);
      expect(phaseMs.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(totalMs);
      await worker.stop({ drainTimeoutMs: 10 });
    } finally {
      warn.mockRestore();
    }
  });

  it("logs where the time went for a request that finishes past half its budget", async () => {
    const { queueDir, directories } = await queueWithRequests("paperclip-bridge-timing-slow-", ["req-a", "req-b"]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const worker = await startSandboxCallbackBridgeWorker({
        client: createFileSystemSandboxCallbackBridgeQueueClient(),
        queueDir,
        iterationTimeoutMs: 1_000,
        watchdogTimeoutMs: 10_000,
        authorizeRequest: async () => null,
        // req-a is slow (over half the budget), req-b is fast.
        handleRequest: async (request) => {
          if (request.id === "req-a") await new Promise((resolve) => setTimeout(resolve, 600));
          return { status: 200, body: "ok" };
        },
      });
      cleanupFns.push(() => worker.stop({ drainTimeoutMs: 10 }));

      await vi.waitFor(async () => {
        expect((await readdir(directories.responsesDir)).filter((name) => name.endsWith(".json")).sort())
          .toEqual(["req-a.json", "req-b.json"]);
      }, { timeout: 5_000 });
      const slowLines = warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("slow request"));
      expect(slowLines).toHaveLength(1);
      expect(slowLines[0]).toMatch(
        /^\[paperclip\] sandbox callback bridge slow request req-a\.json: phase respond, \d+ms: stat \d+ms, read \d+ms, authorize \d+ms, forward (\d+)ms, respond \d+ms$/,
      );
      expect(Number(/forward (\d+)ms/.exec(slowLines[0])![1])).toBeGreaterThanOrEqual(590);
      await worker.stop({ drainTimeoutMs: 10 });
    } finally {
      warn.mockRestore();
    }
  });
});
