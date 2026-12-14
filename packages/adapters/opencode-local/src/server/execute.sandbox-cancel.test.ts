import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";

// APP-1494: a direct OpenCode CLI run on a sandbox must hand Stop to the host's
// stopRemoteStartup (lease release with cancelActiveWork) while the remote
// command is still running, instead of waiting for it to exit on its own.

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
    resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => "sandbox://fixture/lease/remote :: opencode"),
    runAdapterExecutionTargetProcess: mocks.runProcess,
  };
});

import { execute } from "./execute.js";

const roots: string[] = [];

async function sandboxContext(stop: () => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-sandbox-cancel-"));
  roots.push(root);
  vi.stubEnv("XDG_CONFIG_HOME", path.join(root, "config"));
  const controller = new AbortController();
  // The remote command never exits by itself (the 2026-12-01 mac-lanes incident).
  const remoteExecute = vi.fn((): Promise<RunProcessResult> => new Promise(() => {}));
  const ctx: AdapterExecutionContext = {
    runId: "run-cancel",
    agent: { id: "agent-1", companyId: "company-1", name: "OpenCode", adapterType: "opencode_local", adapterConfig: {} },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: { command: "opencode", model: "openai/gpt-5.4-mini" },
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
  mocks.runProcess.mockImplementation(async (_runId: string, target: { runner: { execute: (input: unknown) => Promise<RunProcessResult> } }) =>
    target.runner.execute({ command: "opencode" }));
  return { ctx, controller, remoteExecute };
}

describe("OpenCode CLI sandbox cancellation", () => {
  afterEach(async () => {
    vi.unstubAllEnvs();
    mocks.runProcess.mockReset();
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  it("releases the sandbox on Stop while a remote execute is still pending", async () => {
    let confirmStop!: () => void;
    const receipt = new Promise<void>(resolve => { confirmStop = resolve; });
    const f = await sandboxContext(() => receipt);
    let settled = false;
    const execution = execute(f.ctx).finally(() => { settled = true; });
    await vi.waitFor(() => expect(f.remoteExecute).toHaveBeenCalled(), { timeout: 10_000 });
    expect(f.ctx.onCancellationReady).toHaveBeenCalledOnce();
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

  it("does not start OpenCode when Stop arrived before registration", async () => {
    const f = await sandboxContext(async () => {});
    f.ctx.onCancellationReady = vi.fn(async () => { f.controller.abort(); });
    expect(await execute(f.ctx)).toMatchObject({
      errorCode: "cancelled",
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    });
    expect(f.remoteExecute).not.toHaveBeenCalled();
    expect(f.ctx.stopRemoteStartup).toHaveBeenCalledOnce();
  });
});
