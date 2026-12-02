import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";

// APP-1891: the adapter must not launch the agent when the sandbox endpoint
// wait reports unreachable endpoints or could not establish reachability.

const { runChildProcess, ensureCommandResolvable, resolveCommandForLogs, endpointWaitOverride } = vi.hoisted(() => ({
  runChildProcess: vi.fn(async (_runId: string, _command: string, args: string[]): Promise<RunProcessResult> => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: args.includes("--version") ? "2.1.284 (Claude Code)\n" : "",
    stderr: "",
    pid: 123,
    startedAt: new Date().toISOString(),
  })),
  ensureCommandResolvable: vi.fn(async () => undefined),
  resolveCommandForLogs: vi.fn(async () => "/usr/bin/claude"),
  // Returns a wait result to force, or undefined to run the real helper.
  endpointWaitOverride: vi.fn<(input: unknown) => Promise<unknown>>(async () => undefined),
}));

vi.mock("@paperclipai/adapter-utils/server-utils", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/server-utils")>(
    "@paperclipai/adapter-utils/server-utils",
  );
  return { ...actual, ensureCommandResolvable, resolveCommandForLogs, runChildProcess };
});

vi.mock("@paperclipai/adapter-utils/sandbox-endpoint-readiness", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/sandbox-endpoint-readiness")>(
    "@paperclipai/adapter-utils/sandbox-endpoint-readiness",
  );
  return {
    ...actual,
    waitForSandboxEndpoints: async (input: Parameters<typeof actual.waitForSandboxEndpoints>[0]) =>
      ((await endpointWaitOverride(input)) as Awaited<ReturnType<typeof actual.waitForSandboxEndpoints>> | undefined)
        ?? actual.waitForSandboxEndpoints(input),
  };
});

import { execute } from "./execute.js";

describe("claude_local sandbox endpoint wait", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  function agentLaunches() {
    return runChildProcess.mock.calls.filter((call) => !call[2].includes("--version"));
  }

  async function run() {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "paperclip-claude-endpoint-wait-"));
    cleanupDirs.push(rootDir);
    vi.stubEnv("PAPERCLIP_HOME", rootDir);
    const onLog = vi.fn(async (_stream: "stdout" | "stderr", _chunk: string) => {});
    const result = await execute({
      runId: "run-endpoint-wait",
      agent: { id: "agent-1", companyId: "company-1", name: "Coder", adapterType: "claude_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { model: "claude-opus-5", engine: "cli", command: "claude", cwd: rootDir, paperclipRuntimeSkills: [] },
      context: {},
      onLog,
    });
    return { result, onLog };
  }

  it.each([
    ["unreachable", { status: "unreachable", unreachable: ["paperclip.paperclip.svc.cluster.local:3100"], waitedSec: 300 }],
    ["probe_failed", { status: "probe_failed", reason: "exec_error", detail: "sandbox exec failed", attempts: 3 }],
  ])("does not launch the agent when the wait is %s", async (endpointCheck, waitResult) => {
    endpointWaitOverride.mockResolvedValueOnce(waitResult);
    const { result, onLog } = await run();

    expect(endpointWaitOverride).toHaveBeenCalledTimes(1);
    expect(agentLaunches()).toHaveLength(0);
    expect(result).toMatchObject({
      exitCode: 1,
      errorCode: "runtime_endpoint_unreachable",
      resultJson: { endpointCheck, executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    });
    expect(onLog).toHaveBeenCalledWith("stderr", expect.stringContaining("the agent was not started"));
  });

  it("launches the agent when there is nothing to wait for", async () => {
    await run();
    expect(endpointWaitOverride).toHaveBeenCalledTimes(1);
    expect(agentLaunches()).toHaveLength(1);
  });
});
