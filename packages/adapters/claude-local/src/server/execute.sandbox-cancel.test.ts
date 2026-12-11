import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";

const mocks = vi.hoisted(() => ({
  runProcess: vi.fn(),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => undefined),
    ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(async () => undefined),
    prepareAdapterExecutionTargetRuntime: vi.fn(async () => ({
      workspaceRemoteDir: "/remote/workspace",
      runtimeRootDir: "/remote/workspace/.paperclip-runtime",
      assetDirs: {},
      restoreWorkspace: async () => undefined,
    })),
    startAdapterExecutionTargetPaperclipBridge: vi.fn(async () => null),
    resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => "sandbox://fixture/lease/remote :: claude"),
    runAdapterExecutionTargetProcess: mocks.runProcess,
  };
});

vi.mock("./sandbox-cli-version.js", async () => {
  const actual = await vi.importActual<typeof import("./sandbox-cli-version.js")>("./sandbox-cli-version.js");
  return { ...actual, prepareCompatibleClaudeCommand: vi.fn(async () => ({ command: "claude", version: "2.1.284" })) };
});

import { execute } from "./execute.js";

function successfulRun(): RunProcessResult {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s-1", model: "claude-sonnet" }),
      JSON.stringify({ type: "result", session_id: "s-1", result: "done", usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 } }),
    ].join("\n"),
    stderr: "",
    pid: null,
    startedAt: new Date().toISOString(),
  };
}

const roots: string[] = [];

async function sandboxContext(stop: () => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-sandbox-cancel-"));
  roots.push(root);
  const controller = new AbortController();
  const remoteExecute = vi.fn(async () => successfulRun());
  const ctx: AdapterExecutionContext = {
    runId: "run-cancel",
    agent: { id: "agent-1", companyId: "company-1", name: "Claude", adapterType: "claude_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { engine: "cli", command: "claude" },
    context: { paperclipWorkspace: { cwd: root, source: "project_primary" } },
    onLog: async () => {},
    onMeta: async () => {},
    signal: controller.signal,
    stopRemoteStartup: vi.fn(stop),
    onCancellationReady: vi.fn(async () => {}),
    executionTarget: {
      kind: "remote", transport: "sandbox", providerKey: "fixture", leaseId: "lease-1", remoteCwd: "/remote/workspace",
      runner: { execute: remoteExecute },
    },
  } as AdapterExecutionContext;
  mocks.runProcess.mockImplementation(async (_runId: string, target: { runner: { execute: (input: unknown) => Promise<RunProcessResult> } }) => {
    expect(ctx.onCancellationReady).toHaveBeenCalledOnce();
    return target.runner.execute({ command: "claude" });
  });
  return { ctx, controller, remoteExecute };
}

describe("claude CLI sandbox cancellation", () => {
  afterEach(async () => {
    mocks.runProcess.mockReset();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  it("releases the sandbox on Stop during a long execute instead of waiting for the remote command", async () => {
    let confirmStop!: () => void;
    const receipt = new Promise<void>(resolve => { confirmStop = resolve; });
    const f = await sandboxContext(() => receipt);
    // The remote command never exits by itself (the 2026-12-01 mac-lanes incident).
    f.remoteExecute.mockImplementation(() => new Promise(() => {}));
    let settled = false;
    const execution = execute(f.ctx).finally(() => { settled = true; });
    await vi.waitFor(() => expect(f.remoteExecute).toHaveBeenCalledOnce());
    f.controller.abort(new Error("Cancelled by operator"));
    await vi.waitFor(() => expect(f.ctx.stopRemoteStartup).toHaveBeenCalledOnce(), { timeout: 2_000 });
    // Ownership is retained until the host proves the sandbox stopped.
    expect(settled).toBe(false);
    confirmStop();
    expect(await execution).toMatchObject({
      errorCode: "cancelled",
      resultJson: { executionCancellation: { state: "acknowledged" } },
    });
  });

  it("does not start Claude when Stop arrived before registration", async () => {
    const f = await sandboxContext(async () => {});
    f.ctx.onCancellationReady = vi.fn(async () => { f.controller.abort(); });
    expect(await execute(f.ctx)).toMatchObject({
      errorCode: "cancelled",
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    });
    expect(mocks.runProcess).not.toHaveBeenCalled();
    expect(f.ctx.stopRemoteStartup).toHaveBeenCalledOnce();
  });

  it("does not stop the sandbox after a normal completed run", async () => {
    const f = await sandboxContext(async () => {});
    expect(await execute(f.ctx)).toMatchObject({ exitCode: 0 });
    f.controller.abort();
    expect(f.ctx.stopRemoteStartup).not.toHaveBeenCalled();
  });
});
