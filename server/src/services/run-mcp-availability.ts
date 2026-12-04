/**
 * Run-start check for operator-run MCP servers (APP-2382).
 *
 * A run whose agent is allowlisted for a run-MCP server reaches it through
 * this server's /api/run-mcp proxy, at the configured API base URL. When that
 * URL does not answer as the CLI starts (for example while the server is
 * still in startup recovery and its Service has no ready endpoint), the CLI
 * drops the server for the whole run and nothing records it.
 *
 * Before the adapter starts, each of the run's servers is probed at
 * `<url>/probe` with the run's own token, retrying briefly. A server still
 * unavailable fails the run before any agent work with `run_mcp_unavailable`,
 * which is retried with the bounded bootstrap budget, so the run either has
 * its tools or shows an explicit failure. Each unavailable server is logged
 * as "run MCP unavailable at run start" and counted in
 * `paperclip_run_mcp_unavailable_total{server, reason}`.
 *
 * Metric labels carry the operator's server name and a fixed reason only:
 * no company, agent, run or user data.
 */
import { Counter, type Registry } from "@prometheus-io/client";
import type { AdapterRuntimeMcpServer } from "../adapters/index.js";
import { logger } from "../middleware/logger.js";
import { runMcpServerApplies, runMcpServersForRun, type RunMcpServerConfig } from "./run-mcp-servers.js";

export const RUN_MCP_UNAVAILABLE_CODE = "run_mcp_unavailable";

/** Total time spent probing before the run fails; the bounded retries follow. */
export const RUN_MCP_PROBE_DEADLINE_MS = 60_000;
const RUN_MCP_PROBE_ATTEMPT_TIMEOUT_MS = 5_000;
const RUN_MCP_PROBE_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000] as const;

export type RunMcpUnavailableReason =
  | "unreachable"
  | "timeout"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "credential_unavailable"
  | "status_error"
  /** PAPERCLIP_API_URL is not set, so the run has no URL for the proxy. */
  | "api_url_unconfigured"
  /** The run has no agent JWT (secret missing, or the adapter cannot carry one). */
  | "run_token_unavailable";

export type RunMcpProbeTarget = { name: string; url: string; token: string };
export type RunMcpProbeFailure = { server: string; reason: RunMcpUnavailableReason; status: number | null; attempts: number };

export type RunMcpProbeDeps = {
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  deadlineMs?: number;
  attemptTimeoutMs?: number;
  signal?: AbortSignal;
};

/** A run whose configured run-MCP servers could not be reached before dispatch. */
export class RunMcpUnavailableError extends Error {
  readonly code = RUN_MCP_UNAVAILABLE_CODE;
  readonly failures: readonly RunMcpProbeFailure[];

  constructor(failures: readonly RunMcpProbeFailure[]) {
    const names = failures.map((failure) => `"${failure.server}" (${failure.reason})`).join(", ");
    super(`Run MCP server ${names} was unavailable at run start. No agent work had started. Paperclip retries automatically.`);
    this.name = "RunMcpUnavailableError";
    this.failures = failures;
  }
}

export function findRunMcpUnavailableError(error: unknown): RunMcpUnavailableError | null {
  for (let cause = error, depth = 0; cause && depth < 4; cause = (cause as { cause?: unknown }).cause, depth++) {
    if (cause instanceof RunMcpUnavailableError) return cause;
  }
  return null;
}

function reasonForStatus(status: number): RunMcpUnavailableReason {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 503) return "credential_unavailable";
  return "status_error";
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

async function probeOnce(target: RunMcpProbeTarget, deps: RunMcpProbeDeps): Promise<{ ok: true } | { ok: false; reason: RunMcpUnavailableReason; status: number | null }> {
  const timeout = AbortSignal.timeout(deps.attemptTimeoutMs ?? RUN_MCP_PROBE_ATTEMPT_TIMEOUT_MS);
  const signal = deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(`${target.url.replace(/\/+$/, "")}/probe`, {
      method: "GET",
      headers: { Authorization: `Bearer ${target.token}`, Accept: "application/json" },
      redirect: "error",
      signal,
    });
  } catch {
    return { ok: false, reason: timeout.aborted ? "timeout" : "unreachable", status: null };
  }
  await response.body?.cancel().catch(() => undefined);
  if (response.status >= 200 && response.status < 300) return { ok: true };
  return { ok: false, reason: reasonForStatus(response.status), status: response.status };
}

/**
 * Probe each server until it answers or the deadline passes. Returns the
 * servers still unavailable; an empty list means every server answered.
 * An aborted signal stops waiting and reports what is still unavailable.
 */
export async function probeRunMcpServers(
  targets: readonly RunMcpProbeTarget[],
  deps: RunMcpProbeDeps = {},
): Promise<RunMcpProbeFailure[]> {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;
  const deadline = now() + (deps.deadlineMs ?? RUN_MCP_PROBE_DEADLINE_MS);
  return (await Promise.all(targets.map(async (target): Promise<RunMcpProbeFailure | null> => {
    for (let attempt = 1; ; attempt++) {
      const result = await probeOnce(target, deps);
      if (result.ok) {
        if (attempt > 1) logger.info({ server: target.name, attempts: attempt }, "run MCP available at run start after retry");
        return null;
      }
      const wait = RUN_MCP_PROBE_BACKOFF_MS[Math.min(attempt - 1, RUN_MCP_PROBE_BACKOFF_MS.length - 1)];
      if (deps.signal?.aborted || now() + wait >= deadline) {
        return { server: target.name, reason: result.reason, status: result.status, attempts: attempt };
      }
      await sleep(wait, deps.signal);
    }
  }))).filter((failure): failure is RunMcpProbeFailure => failure !== null);
}

let probeDeadlineOverrideMs: number | null = null;

/**
 * The run's run-MCP servers, each proven to answer through the run's own URL
 * before the CLI starts. Applicability (company and agent allowlist) is decided
 * first, so an allowlisted run whose servers cannot be built (no API URL, no
 * run token) fails just like one whose servers do not answer: each server is
 * logged and counted, a line goes to the run log, and RunMcpUnavailableError
 * fails the run before agent work. A run with no applicable server gets [].
 */
export async function resolveRunMcpServersAtRunStart(input: {
  servers: readonly RunMcpServerConfig[];
  runId: string;
  agentId: string;
  companyId: string;
  agentUrlKey: string;
  runToken: string | null;
  apiBaseUrl: string | null;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  signal?: AbortSignal;
}): Promise<AdapterRuntimeMcpServer[]> {
  const applicable = input.servers.filter((server) => runMcpServerApplies(server, input));
  if (applicable.length === 0) return [];
  const missing: RunMcpUnavailableReason | null = !input.apiBaseUrl ? "api_url_unconfigured"
    : !input.runToken ? "run_token_unavailable" : null;
  const servers = missing ? [] : runMcpServersForRun(applicable, input);
  const failures: RunMcpProbeFailure[] = missing
    ? applicable.map((server) => ({ server: server.name, reason: missing, status: null, attempts: 0 }))
    : await probeRunMcpServers(servers, {
      signal: input.signal,
      ...(probeDeadlineOverrideMs === null ? {} : { deadlineMs: probeDeadlineOverrideMs }),
    });
  if (failures.length > 0) {
    for (const failure of failures) {
      recordRunMcpUnavailable({ runId: input.runId, agentId: input.agentId, companyId: input.companyId, failure });
      await input.onLog("stderr", `[paperclip] MCP server "${failure.server}" unavailable at run start (${failure.reason}).\n`);
    }
    throw new RunMcpUnavailableError(failures);
  }
  for (const server of servers) {
    await input.onLog("stdout", `[paperclip] MCP server "${server.name}" added through the Paperclip run proxy.\n`);
  }
  return servers;
}

/** For tests that exercise the real probe against a server that never answers. */
export function setRunMcpProbeDeadlineForTests(ms: number | null): void {
  probeDeadlineOverrideMs = ms;
}

const unavailableCounts = new Map<string, { server: string; reason: RunMcpUnavailableReason; count: number }>();

/** Log and count one server unavailable at run start. Never throws. */
export function recordRunMcpUnavailable(input: { runId: string; agentId: string; companyId: string; failure: RunMcpProbeFailure }): void {
  try {
    const { failure } = input;
    const key = `${failure.server}\u0000${failure.reason}`;
    const entry = unavailableCounts.get(key);
    if (entry) entry.count++;
    else unavailableCounts.set(key, { server: failure.server, reason: failure.reason, count: 1 });
    logger.warn(
      { runId: input.runId, agentId: input.agentId, companyId: input.companyId, server: failure.server,
        reason: failure.reason, status: failure.status, attempts: failure.attempts },
      "run MCP unavailable at run start",
    );
  } catch {
    // Diagnostics must never change the run's outcome.
  }
}

/** Registers `paperclip_run_mcp_unavailable_total` on the process metrics registry. */
export function registerRunMcpUnavailableMetrics(registry: Registry): void {
  new Counter({
    name: "paperclip_run_mcp_unavailable_total",
    help: "Run-MCP servers this process found unavailable when a run started, by server and reason. The run fails before agent work and is retried.",
    labelNames: ["server", "reason"],
    registers: [registry],
    collect() {
      this.reset();
      for (const { server, reason, count } of unavailableCounts.values()) {
        this.inc({ server, reason }, count);
      }
    },
  });
}

/** For tests. */
export function resetRunMcpUnavailableCountsForTest(): void {
  unavailableCounts.clear();
}
