import { execFile } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionTarget } from "./execution-target.js";
import {
  buildSandboxEndpointWaitScript,
  sandboxEndpointUnreachableMessage,
  sandboxEndpointWaitFailure,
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

async function runScript(script: string, env?: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string }> {
  try {
    const { stdout } = await execFileAsync("sh", ["-c", script], { timeout: 30_000, env: env ?? process.env });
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

// An HTTP proxy that answers every request with 502, the way a forward proxy
// does when its upstream refuses the connection.
async function badGatewayProxy(): Promise<{ url: string; hits: () => number; close: () => Promise<void> }> {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(502).end("bad gateway");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits: () => hits,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** A clock that only moves when the code under test sleeps. */
function fakeClock() {
  let nowMs = 1_000_000;
  return {
    now: () => nowMs,
    sleep: vi.fn(async (ms: number) => { nowMs += ms; }),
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

  it("retries a sandbox exec failure within the bound, then fails instead of launching", async () => {
    const logs: string[] = [];
    const clock = fakeClock();
    const runShell = vi.fn().mockRejectedValue(new Error("sandbox exec failed"));
    const result = await waitForSandboxEndpoints({
      runId: "run-1", target: sandboxTarget, urls: SERVICE_URLS, runShell, waitSec: 10, intervalSec: 2, ...clock,
      onLog: async (_stream, chunk) => { logs.push(chunk); },
    });
    expect(result).toEqual({ status: "probe_failed", reason: "exec_error", detail: "sandbox exec failed", attempts: 6 });
    expect(runShell).toHaveBeenCalledTimes(6);
    expect(clock.sleep).toHaveBeenCalledTimes(5);
    expect(logs.join("")).toContain("sandbox exec failed); retrying.");
    // Each retry only waits for the time left in the original bound.
    expect(runShell.mock.calls.at(-1)?.[2]).toContain("Waiting up to 0s");
  });

  it("is ready once a transient sandbox exec failure clears", async () => {
    const clock = fakeClock();
    const runShell = vi.fn()
      .mockRejectedValueOnce(new Error("pod not ready"))
      .mockResolvedValueOnce(shellResult(0));
    const result = await waitForSandboxEndpoints({
      runId: "run-1", target: sandboxTarget, urls: SERVICE_URLS, runShell, waitSec: 10, onLog: async () => {}, ...clock,
    });
    expect(result.status).toBe("ready");
    expect(runShell).toHaveBeenCalledTimes(2);
  });

  it("fails on an unexpected probe exit that persists through the bound", async () => {
    const clock = fakeClock();
    const runShell = vi.fn().mockResolvedValue({ ...shellResult(127), stderr: "sh: not found\n" });
    const result = await waitForSandboxEndpoints({
      runId: "run-1", target: sandboxTarget, urls: SERVICE_URLS, runShell, waitSec: 4, intervalSec: 2, onLog: async () => {}, ...clock,
    });
    expect(result).toMatchObject({ status: "probe_failed", reason: "unexpected_exit", attempts: 3 });
    if (result.status !== "probe_failed") throw new Error("probe_failed expected");
    expect(result.detail).toContain("sh: not found");
  });

  it("fails at once when the sandbox has no tool to open a TCP connection", async () => {
    const clock = fakeClock();
    const runShell = vi.fn().mockResolvedValue(shellResult(4));
    const result = await waitForSandboxEndpoints({
      runId: "run-1", target: sandboxTarget, urls: SERVICE_URLS, runShell, onLog: async () => {}, ...clock,
    });
    expect(result).toMatchObject({ status: "probe_failed", reason: "no_probe_tool", attempts: 1 });
    expect(clock.sleep).not.toHaveBeenCalled();
  });
});

describe("sandboxEndpointWaitFailure", () => {
  it("lets the agent launch only when endpoints are ready or there is nothing to wait for", () => {
    expect(sandboxEndpointWaitFailure({ status: "ready", endpoints: [] })).toBeNull();
    expect(sandboxEndpointWaitFailure({ status: "skipped", reason: "not_sandbox" })).toBeNull();
    expect(sandboxEndpointWaitFailure({ status: "skipped", reason: "no_endpoints" })).toBeNull();
  });

  it("returns a visible pre-launch failure for unreachable endpoints", () => {
    const failure = sandboxEndpointWaitFailure({ status: "unreachable", unreachable: ["paperclip:3100"], waitedSec: 300 });
    expect(failure).toMatchObject({
      exitCode: 1,
      errorCode: "runtime_endpoint_unreachable",
      resultJson: {
        endpointCheck: "unreachable",
        unreachableEndpoints: ["paperclip:3100"],
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      },
    });
    expect(failure?.errorMessage).toContain("paperclip:3100");
  });

  it("returns a visible pre-launch failure when reachability could not be checked", () => {
    const failure = sandboxEndpointWaitFailure({ status: "probe_failed", reason: "exec_error", detail: "boom", attempts: 3 });
    expect(failure).toMatchObject({
      exitCode: 1,
      errorCode: "runtime_endpoint_unreachable",
      resultJson: { endpointCheck: "probe_failed", probeFailure: "exec_error", executionRecovery: { providerWorkStarted: false } },
    });
    expect(failure?.errorMessage).toContain("agent was not started");
    expect(failure?.errorMessage).toContain("boom");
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

  it("ignores an inherited HTTP proxy that answers for a refused endpoint", async () => {
    const port = await refusedPort();
    const proxy = await badGatewayProxy();
    try {
      // Sanity: curl through this proxy "succeeds" (502) for the refused target.
      const viaProxy = await runScript(`curl -s -o /dev/null http://127.0.0.1:${port}/`, {
        ...process.env, http_proxy: proxy.url, HTTP_PROXY: proxy.url, no_proxy: "", NO_PROXY: "",
      });
      expect(viaProxy.code).toBe(0);
      expect(proxy.hits()).toBe(1);

      const { code, stdout } = await runScript(buildSandboxEndpointWaitScript({
        endpoints: [{ host: "127.0.0.1", port }], waitSec: 2, intervalSec: 1,
      }), {
        ...process.env,
        http_proxy: proxy.url, HTTP_PROXY: proxy.url, https_proxy: proxy.url, HTTPS_PROXY: proxy.url,
        all_proxy: proxy.url, ALL_PROXY: proxy.url, no_proxy: "", NO_PROXY: "",
      });
      expect(code).toBe(3);
      expect(stdout).toContain(`paperclip-endpoints-unreachable: 127.0.0.1:${port}`);
      expect(proxy.hits()).toBe(1);
    } finally {
      await proxy.close();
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
