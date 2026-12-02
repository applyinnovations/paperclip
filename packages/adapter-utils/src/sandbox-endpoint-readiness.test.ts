import { execFile } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionTarget } from "./execution-target.js";
import {
  buildSandboxEndpointWaitScript,
  sandboxEndpointUnreachableMessage,
  sandboxEndpointsFromUrls,
  waitForSandboxEndpoints,
} from "./sandbox-endpoint-readiness.js";

const execFileAsync = promisify(execFile);

const sandboxTarget = {
  kind: "remote",
  transport: "sandbox",
  remoteCwd: "/workspace",
} as unknown as AdapterExecutionTarget;

const SERVICE_URLS = [
  "http://paperclip.paperclip.svc.cluster.local:3100/api/mcp/project-tools",
  "http://paperclip.paperclip.svc.cluster.local:3100/api/run-mcp/grafana",
  "http://paperclip.paperclip.svc.cluster.local:3100",
];

function shellResult(exitCode: number, stdout = "") {
  return { exitCode, signal: null, timedOut: false, stdout, stderr: "", pid: null, startedAt: new Date().toISOString() };
}

async function runScript(script: string): Promise<{ code: number; stdout: string }> {
  try {
    const { stdout } = await execFileAsync("sh", ["-c", script], { timeout: 30_000 });
    return { code: 0, stdout };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string };
    return { code: failed.code ?? -1, stdout: failed.stdout ?? "" };
  }
}

async function listen(port = 0): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const bound = (server.address() as net.AddressInfo).port;
  return {
    port: bound,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

async function refusedPort(): Promise<number> {
  const { port, close } = await listen();
  await close();
  return port;
}

describe("sandboxEndpointsFromUrls", () => {
  it("dedupes MCP and broker URLs on the same Service into one endpoint", () => {
    expect(sandboxEndpointsFromUrls([...SERVICE_URLS, "https://broker.example.com/x", null, ""])).toEqual([
      { host: "paperclip.paperclip.svc.cluster.local", port: 3100 },
      { host: "broker.example.com", port: 443 },
    ]);
  });

  it("skips loopback bridges, relative paths and non-http schemes", () => {
    expect(sandboxEndpointsFromUrls([
      "http://127.0.0.1:38733/api",
      "http://localhost:3100",
      "/api/mcp/project-tools",
      "file:///etc/passwd",
      "http://[::1]:3100/",
    ])).toEqual([]);
  });
});

describe("waitForSandboxEndpoints", () => {
  afterEach(() => vi.restoreAllMocks());

  it("does nothing for non-sandbox targets", async () => {
    const runShell = vi.fn();
    const result = await waitForSandboxEndpoints({
      runId: "run-1",
      target: { kind: "local" } as AdapterExecutionTarget,
      urls: SERVICE_URLS,
      onLog: async () => {},
      runShell,
    });
    expect(result).toEqual({ status: "skipped", reason: "not_sandbox" });
    expect(runShell).not.toHaveBeenCalled();
  });

  it("reports ready when the in-sandbox probe succeeds", async () => {
    const runShell = vi.fn().mockResolvedValue(shellResult(0));
    const result = await waitForSandboxEndpoints({ runId: "run-1", target: sandboxTarget, urls: SERVICE_URLS, onLog: async () => {}, runShell });
    expect(result.status).toBe("ready");
    expect(runShell).toHaveBeenCalledTimes(1);
    expect(runShell.mock.calls[0]?.[2]).toContain("paperclip.paperclip.svc.cluster.local:3100");
  });

  it("reports the endpoints that never came up so the run fails visibly", async () => {
    const runShell = vi.fn().mockResolvedValue(
      shellResult(3, "paperclip-endpoints-unreachable: paperclip.paperclip.svc.cluster.local:3100\n"),
    );
    const result = await waitForSandboxEndpoints({ runId: "run-1", target: sandboxTarget, urls: SERVICE_URLS, onLog: async () => {}, runShell, waitSec: 60 });
    expect(result).toEqual({ status: "unreachable", unreachable: ["paperclip.paperclip.svc.cluster.local:3100"], waitedSec: 60 });
    if (result.status !== "unreachable") throw new Error("unreachable expected");
    expect(sandboxEndpointUnreachableMessage(result)).toContain("agent was not started");
  });

  it("does not block the run when the probe itself cannot run", async () => {
    const logs: string[] = [];
    const runShell = vi.fn().mockRejectedValue(new Error("sandbox exec failed"));
    const result = await waitForSandboxEndpoints({
      runId: "run-1", target: sandboxTarget, urls: SERVICE_URLS, runShell,
      onLog: async (_stream, chunk) => { logs.push(chunk); },
    });
    expect(result).toEqual({ status: "skipped", reason: "probe_failed" });
    expect(logs.join("")).toContain("sandbox exec failed");
  });
});

describe("buildSandboxEndpointWaitScript", () => {
  it("rejects hosts that could inject shell", () => {
    expect(() => buildSandboxEndpointWaitScript({
      endpoints: [{ host: "x;rm -rf /", port: 80 }], waitSec: 1, intervalSec: 1,
    })).toThrow(/unsafe endpoint/);
  });

  it("returns once a listening endpoint accepts connections", async () => {
    const server = await listen();
    try {
      const { code } = await runScript(buildSandboxEndpointWaitScript({
        endpoints: [{ host: "127.0.0.1", port: server.port }], waitSec: 10, intervalSec: 1,
      }));
      expect(code).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("waits through refused connections until the endpoint comes up", async () => {
    const port = await refusedPort();
    const script = buildSandboxEndpointWaitScript({ endpoints: [{ host: "127.0.0.1", port }], waitSec: 20, intervalSec: 1 });
    const pending = runScript(script);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const server = await listen(port);
    try {
      const { code, stdout } = await pending;
      expect(code).toBe(0);
      expect(stdout).toContain("Waiting up to 20s");
      expect(stdout).toMatch(/reachable after \d+s/);
    } finally {
      await server.close();
    }
  }, 30_000);

  it("gives up after the bound and names the refused endpoint", async () => {
    const port = await refusedPort();
    const { code, stdout } = await runScript(buildSandboxEndpointWaitScript({
      endpoints: [{ host: "127.0.0.1", port }], waitSec: 2, intervalSec: 1,
    }));
    expect(code).toBe(3);
    expect(stdout).toContain(`paperclip-endpoints-unreachable: 127.0.0.1:${port}`);
  }, 30_000);
});

describe("waitForSandboxEndpoints through a sandbox runner", () => {
  const SERVICE_HOST = "paperclip.paperclip.svc.cluster.local";

  // Runs the probe for real; the fixture resolves the cluster Service name to
  // loopback the way cluster DNS resolves it to the Service IP.
  function localSandbox(): AdapterExecutionTarget {
    return {
      kind: "remote", transport: "sandbox", providerKey: "fixture", remoteCwd: process.cwd(),
      runner: {
        async execute(input: { command: string; args?: string[]; timeoutMs?: number; onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void> }) {
          const startedAt = new Date().toISOString();
          const args = (input.args ?? []).map((arg) => arg.replaceAll(SERVICE_HOST, "127.0.0.1"));
          try {
            const result = await execFileAsync(input.command, args, { timeout: input.timeoutMs });
            if (result.stdout) await input.onLog?.("stdout", result.stdout);
            return { ...result, exitCode: 0, signal: null, timedOut: false, pid: null, startedAt };
          } catch (error) {
            const failed = error as { code?: number; stdout?: string; stderr?: string; killed?: boolean };
            if (failed.stdout) await input.onLog?.("stdout", failed.stdout);
            return { stdout: failed.stdout ?? "", stderr: failed.stderr ?? "", exitCode: failed.code ?? 1,
              signal: null, timedOut: failed.killed === true, pid: null, startedAt };
          }
        },
      },
    } as unknown as AdapterExecutionTarget;
  }

  it("is ready when the Paperclip Service accepts connections", async () => {
    const server = await listen();
    try {
      const result = await waitForSandboxEndpoints({
        runId: "run-1", target: localSandbox(), onLog: async () => {}, waitSec: 5,
        urls: [`http://${SERVICE_HOST}:${server.port}/api/mcp/project-tools`],
      });
      expect(result).toMatchObject({ status: "ready" });
    } finally {
      await server.close();
    }
  });

  it("fails visibly when the Paperclip Service keeps refusing connections", async () => {
    const port = await refusedPort();
    const logs: string[] = [];
    const result = await waitForSandboxEndpoints({
      runId: "run-1", target: localSandbox(), waitSec: 2, intervalSec: 1,
      onLog: async (_stream, chunk) => { logs.push(chunk); },
      urls: [`http://${SERVICE_HOST}:${port}/api/run-mcp/grafana`, `http://${SERVICE_HOST}:${port}`],
    });
    expect(result).toEqual({ status: "unreachable", unreachable: [`127.0.0.1:${port}`], waitedSec: 2 });
    expect(logs.join("")).toContain("Waiting up to 2s for Paperclip endpoints");
    expect(logs.join("")).not.toContain("paperclip-endpoints-unreachable:");
  }, 30_000);
});
