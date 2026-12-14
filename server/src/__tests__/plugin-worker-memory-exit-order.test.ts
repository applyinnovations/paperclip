// APP-2077: Node can emit a child's `exit` before its stderr is drained, and V8's
// heap-exhaustion message often arrives in that gap. This test forces that order
// (exit, then the fatal stderr line, then close) on a real worker process and
// checks the exit is still reported as heap exhaustion.
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";

vi.mock("../middleware/logger.js", () => {
  const mockLogger: Record<string, unknown> = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(() => mockLogger),
  };
  return { logger: mockLogger, httpLogger: vi.fn() };
});

const reorder = vi.hoisted(() => ({ children: [] as Array<{ order: string[] }> }));

/**
 * Wraps the real `fork`: the child's stderr reaches the manager only after the
 * child's `exit` has been emitted, and its `close` only after that stderr ends.
 */
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    fork: (...args: Parameters<typeof actual.fork>) => {
      const child: ChildProcess = actual.fork(...args);
      const order: string[] = [];
      reorder.children.push({ order });
      const realStderr = child.stderr!;
      const held: Buffer[] = [];
      let realStderrEnded = false;
      let exited = false;
      let pendingClose: unknown[] | null = null;
      const delayed = new PassThrough();

      realStderr.on("data", (chunk: Buffer) => held.push(chunk));
      realStderr.on("end", () => {
        realStderrEnded = true;
        flush();
      });
      delayed.on("end", () => {
        order.push("stderr-end");
        setImmediate(() => {
          if (pendingClose) {
            order.push("close");
            originalEmit("close", ...pendingClose);
          }
        });
      });

      function flush() {
        if (!exited || !realStderrEnded) return;
        // Deliver what stderr carried only now, after `exit`.
        setImmediate(() => {
          if (held.length > 0) order.push("stderr-data");
          for (const chunk of held.splice(0)) delayed.write(chunk);
          delayed.end();
        });
      }

      const originalEmit = child.emit.bind(child) as (event: string, ...rest: unknown[]) => boolean;
      (child as unknown as { emit: typeof originalEmit }).emit = (event: string, ...rest: unknown[]) => {
        if (event === "exit") {
          order.push("exit");
          const result = originalEmit(event, ...rest);
          exited = true;
          flush();
          return result;
        }
        if (event === "close") {
          pendingClose = rest;
          return true;
        }
        return originalEmit(event, ...rest);
      };
      Object.defineProperty(child, "stderr", { value: delayed, configurable: true });
      return child;
    },
  };
});

import { logger } from "../middleware/logger.js";
import { createPluginWorkerHandle } from "../services/plugin-worker-manager.js";
import { PLUGIN_WORKER_MAX_OLD_SPACE_ENV, PLUGIN_WORKER_MEMORY_SAMPLE_ENV } from "../services/plugin-worker-memory.js";

const MEMORY_WORKER_ENTRYPOINT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "plugin-worker-memory.cjs",
);

const MANIFEST: PaperclipPluginManifestV1 = {
  id: "test.memory",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "Memory test plugin",
  description: "Memory test plugin",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: [],
  entrypoints: { worker: "dist/worker.js" },
};

const HEAP_EXIT_MESSAGE = "plugin worker exited: V8 heap exhausted (--max-old-space-size)";

describe("plugin worker heap-exhaustion report when stderr drains after exit", () => {
  const savedEnv: Record<string, string | undefined> = {};
  const setEnv = (name: string, value: string) => {
    if (!(name in savedEnv)) savedEnv[name] = process.env[name];
    process.env[name] = value;
  };

  afterEach(() => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
      delete savedEnv[name];
    }
  });

  it("reports v8-heap-exhausted with lastMemory when the fatal line arrives between exit and close", async () => {
    setEnv(PLUGIN_WORKER_MAX_OLD_SPACE_ENV, "1024,test.memory=48");
    setEnv(PLUGIN_WORKER_MEMORY_SAMPLE_ENV, "100");
    vi.mocked(logger.error).mockClear();
    const handle = createPluginWorkerHandle("plugin-db-id", {
      entrypointPath: MEMORY_WORKER_ENTRYPOINT,
      manifest: MANIFEST,
      config: {},
      instanceInfo: { instanceId: "instance-1", hostVersion: "1.0.0" },
      apiVersion: 1,
      hostHandlers: {},
      crashRecovery: { minBackoffMs: 20 },
    });
    try {
      await handle.start();
      const firstPid = handle.diagnostics().pid;
      await vi.waitFor(() => expect(handle.diagnostics().memory?.heapUsed).toBeGreaterThan(0), { timeout: 5_000 });

      const crashes: Array<{ signal: string | null; willRestart: boolean }> = [];
      handle.on("crash", (payload) => crashes.push(payload));
      await handle.call("configChanged", { config: { leakHeap: true } } as never);
      await vi.waitFor(() => expect(crashes).toHaveLength(1), { timeout: 20_000 });
      expect(crashes[0]).toMatchObject({ signal: "SIGABRT", willRestart: true });

      // The first process saw exit, then its stderr (the fatal line), then close.
      await vi.waitFor(() => expect(reorder.children[0]!.order).toContain("close"), { timeout: 5_000 });
      expect(reorder.children[0]!.order).toEqual(["exit", "stderr-data", "stderr-end", "close"]);

      const errorCalls = vi.mocked(logger.error).mock.calls;
      const exitLog = errorCalls.find((call) => call[1] === HEAP_EXIT_MESSAGE)?.[0] as
        | Record<string, unknown>
        | undefined;
      expect(errorCalls.map((call) => String(call[1]))).not.toContain("plugin worker exited unexpectedly");
      expect(exitLog).toMatchObject({ exitReason: "v8-heap-exhausted", signal: "SIGABRT", maxOldSpaceMb: 48 });
      expect(exitLog!.lastMemory).toMatchObject({ heapUsedMb: expect.any(Number), rssMb: expect.any(Number) });

      // Restart and backoff are unchanged: a new process comes up.
      await vi.waitFor(() => expect(handle.status).toBe("running"), { timeout: 10_000 });
      expect(handle.diagnostics().pid).not.toBe(firstPid);
    } finally {
      await handle.stop().catch(() => undefined);
    }
  }, 40_000);
});
