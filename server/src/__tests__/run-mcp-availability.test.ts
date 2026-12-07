import { Registry } from "@prometheus-io/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../middleware/logger.js";
import {
  findRunMcpUnavailableError,
  probeRunMcpServers,
  recordRunMcpUnavailable,
  registerRunMcpUnavailableMetrics,
  resetRunMcpUnavailableCountsForTest,
  RUN_MCP_UNAVAILABLE_CODE,
  RunMcpUnavailableError,
} from "../services/run-mcp-availability.js";
import { isTransientWorkspacePreparationCode } from "../services/heartbeat/retries.js";

const GRAFANA = { name: "grafana", url: "http://paperclip:3100/api/run-mcp/grafana", token: "run-jwt" };
const KUBERNETES = { name: "kubernetes", url: "http://paperclip:3100/api/run-mcp/kubernetes/", token: "run-jwt" };

/** A clock that advances only when the probe sleeps. */
function clock() {
  let now = 0;
  const sleeps: number[] = [];
  return { now: () => now, sleeps, sleep: async (ms: number) => { sleeps.push(ms); now += ms; } };
}

function refused(): never {
  throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
}

afterEach(() => {
  resetRunMcpUnavailableCountsForTest();
  vi.restoreAllMocks();
});

describe("run MCP probe at run start", () => {
  it("probes each server at its /probe URL with the run's own token", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const failures = await probeRunMcpServers([GRAFANA, KUBERNETES], { fetch: fetch as unknown as typeof globalThis.fetch, ...clock() });
    expect(failures).toEqual([]);
    const calls = fetch.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([url]) => url).sort()).toEqual([
      "http://paperclip:3100/api/run-mcp/grafana/probe",
      "http://paperclip:3100/api/run-mcp/kubernetes/probe",
    ]);
    expect(calls[0][1]).toMatchObject({ method: "GET", redirect: "error", headers: { Authorization: "Bearer run-jwt" } });
  });

  it("waits through a server that is not Ready yet, then succeeds", async () => {
    // Startup recovery: the Service has no ready endpoint, so connections are
    // refused until the pod turns Ready.
    let ready = false;
    const time = clock();
    const fetch = vi.fn(async () => (ready ? new Response(null, { status: 204 }) : refused()));
    const sleep = async (ms: number) => { await time.sleep(ms); if (time.now() >= 7_000) ready = true; };
    const failures = await probeRunMcpServers([GRAFANA], { fetch: fetch as unknown as typeof globalThis.fetch, now: time.now, sleep });
    expect(failures).toEqual([]);
    expect(time.sleeps).toEqual([1_000, 2_000, 4_000]);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("reports a server still unreachable at the deadline, without waiting past it", async () => {
    const time = clock();
    const fetch = vi.fn(async () => refused());
    const failures = await probeRunMcpServers([GRAFANA], { fetch: fetch as unknown as typeof globalThis.fetch, ...time, deadlineMs: 60_000 });
    expect(failures).toEqual([{ server: "grafana", reason: "unreachable", status: null, attempts: expect.any(Number) }]);
    expect(time.now()).toBeLessThan(60_000);
    expect(time.sleeps.slice(0, 5)).toEqual([1_000, 2_000, 4_000, 8_000, 8_000]);
  });

  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [404, "not_found"],
    [503, "credential_unavailable"],
    [500, "status_error"],
  ] as const)("names HTTP %i as %s", async (status, reason) => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: "x" }), { status }));
    const [failure] = await probeRunMcpServers([GRAFANA], { fetch: fetch as unknown as typeof globalThis.fetch, ...clock(), deadlineMs: 0 });
    expect(failure).toEqual({ server: "grafana", reason, status, attempts: 1 });
  });

  it("names an attempt that timed out", async () => {
    const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
    }));
    const [failure] = await probeRunMcpServers([GRAFANA], { fetch: fetch as unknown as typeof globalThis.fetch, ...clock(), deadlineMs: 0, attemptTimeoutMs: 5 });
    expect(failure).toMatchObject({ server: "grafana", reason: "timeout" });
  });

  it("stops waiting when the run is cancelled", async () => {
    const controller = new AbortController();
    const time = clock();
    const fetch = vi.fn(async () => { controller.abort(); return refused(); });
    const failures = await probeRunMcpServers([GRAFANA], { fetch: fetch as unknown as typeof globalThis.fetch, ...time, signal: controller.signal });
    expect(failures).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(time.sleeps).toEqual([]);
  });
});

describe("run MCP unavailable reporting", () => {
  it("logs the run, agent and server, and counts by server and reason only", async () => {
    const warn = vi.spyOn(logger, "warn");
    const failure = { server: "grafana", reason: "unreachable" as const, status: null, attempts: 9 };
    recordRunMcpUnavailable({ runId: "run-1", agentId: "agent-1", companyId: "company-1", failure });
    recordRunMcpUnavailable({ runId: "run-2", agentId: "agent-1", companyId: "company-1", failure });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-1", agentId: "agent-1", server: "grafana", reason: "unreachable" }),
      "run MCP unavailable at run start",
    );
    const registry = new Registry();
    registerRunMcpUnavailableMetrics(registry);
    const text = await registry.metrics();
    expect(text).toContain('paperclip_run_mcp_unavailable_total{server="grafana",reason="unreachable"} 2');
    expect(text).not.toContain("run-1");
    expect(text).not.toContain("company-1");
  });

  it("is a retryable pre-dispatch failure that names each server", () => {
    const error = new RunMcpUnavailableError([{ server: "grafana", reason: "unreachable", status: null, attempts: 9 }]);
    expect(error.code).toBe(RUN_MCP_UNAVAILABLE_CODE);
    expect(error.message).toContain('"grafana" (unreachable)');
    expect(findRunMcpUnavailableError(new Error("wrapped", { cause: error }))).toBe(error);
    expect(isTransientWorkspacePreparationCode(RUN_MCP_UNAVAILABLE_CODE)).toBe(true);
  });
});
