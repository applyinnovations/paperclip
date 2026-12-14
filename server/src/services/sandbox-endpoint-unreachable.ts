/**
 * Structured logging and Prometheus counting for runs that fail with
 * `runtime_endpoint_unreachable` (sandbox endpoint readiness wait failure).
 *
 * `claude-local` and `codex-local` wait inside the sandbox for MCP and broker
 * `host:port` endpoints before launching the agent CLI (`sandbox-endpoint-readiness.ts`).
 * When an endpoint never accepts a connection or the probe itself fails, the run
 * settles as `failed` with `errorCode: "runtime_endpoint_unreachable"`.
 *
 * `run-completion.ts` only logs `"heartbeat run failed"` for generic failure
 * codes (`adapter_failed`, `setup_failed`), and `paperclip_runs_total` carries
 * no error code label. This module emits one structured server warning line for
 * every `runtime_endpoint_unreachable` run failure — including runs with no
 * issue — and counts it in
 * `paperclip_run_sandbox_endpoint_unreachable_total{endpoint_check}`.
 *
 * Metric labels carry only the closed `endpoint_check` value (`unreachable`,
 * `probe_failed`, `unknown`): no company, agent, run, issue, or host data.
 * Log fields carry validated `host:port` strings only, never URLs or credentials.
 */
import { SANDBOX_ENDPOINT_UNREACHABLE_ERROR_CODE } from "@paperclipai/adapter-utils/sandbox-endpoint-readiness";
import { Counter, type Registry } from "@prometheus-io/client";
import { logger } from "../middleware/logger.js";

export const SANDBOX_ENDPOINT_UNREACHABLE_LOG_MESSAGE = "run sandbox endpoints unreachable";

export type SandboxEndpointCheckOutcome = "unreachable" | "probe_failed" | "unknown";

const SAFE_HOST = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/;
const SAFE_PROBE_FAILURE = /^[a-z0-9_]{1,64}$/;
const MAX_LOGGED_ENDPOINTS = 32;

export function normalizeEndpointCheck(value: unknown): SandboxEndpointCheckOutcome {
  if (value === "unreachable" || value === "probe_failed") return value;
  return "unknown";
}

/**
 * Extracts validated `host:port` pairs from `resultJson.unreachableEndpoints`.
 * Rejects URLs, credentials, paths, whitespace, and malformed entries so no
 * secrets or free-form strings ever reach the server log.
 */
export function extractUnreachableEndpoints(resultJson: unknown): string[] {
  if (!resultJson || typeof resultJson !== "object" || Array.isArray(resultJson)) return [];
  const rawList = (resultJson as Record<string, unknown>).unreachableEndpoints;
  if (!Array.isArray(rawList)) return [];
  const seen = new Set<string>();
  const endpoints: string[] = [];
  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    const colon = trimmed.lastIndexOf(":");
    if (colon <= 0 || colon === trimmed.length - 1) continue;
    const host = trimmed.slice(0, colon).toLowerCase();
    const portText = trimmed.slice(colon + 1);
    if (!SAFE_HOST.test(host) || !/^\d{1,5}$/.test(portText)) continue;
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) continue;
    const normalized = `${host}:${port}`;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    endpoints.push(normalized);
    if (endpoints.length >= MAX_LOGGED_ENDPOINTS) break;
  }
  return endpoints;
}

function extractProbeFailure(resultJson: unknown): string | undefined {
  if (!resultJson || typeof resultJson !== "object" || Array.isArray(resultJson)) return undefined;
  const raw = (resultJson as Record<string, unknown>).probeFailure;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return SAFE_PROBE_FAILURE.test(trimmed) ? trimmed : undefined;
}

const unreachableCounts = new Map<SandboxEndpointCheckOutcome, number>();

export interface SandboxEndpointUnreachableRecordInput {
  runId: string;
  agentId: string;
  companyId: string;
  issueId?: string | null;
  resultJson: unknown;
}

/** Logs and counts one `runtime_endpoint_unreachable` run failure. Never throws. */
export function recordSandboxEndpointUnreachableFailure(input: SandboxEndpointUnreachableRecordInput): void {
  try {
    const resultRecord =
      input.resultJson && typeof input.resultJson === "object" && !Array.isArray(input.resultJson)
        ? (input.resultJson as Record<string, unknown>)
        : null;
    const endpointCheck = normalizeEndpointCheck(resultRecord?.endpointCheck);
    const unreachableEndpoints = extractUnreachableEndpoints(resultRecord);
    const probeFailure = extractProbeFailure(resultRecord);
    unreachableCounts.set(endpointCheck, (unreachableCounts.get(endpointCheck) ?? 0) + 1);
    logger.warn(
      {
        runId: input.runId,
        agentId: input.agentId,
        companyId: input.companyId,
        ...(input.issueId ? { issueId: input.issueId } : {}),
        errorCode: SANDBOX_ENDPOINT_UNREACHABLE_ERROR_CODE,
        endpointCheck,
        unreachableEndpoints,
        ...(probeFailure ? { probeFailure } : {}),
      },
      SANDBOX_ENDPOINT_UNREACHABLE_LOG_MESSAGE,
    );
  } catch {
    // Diagnostics must never change the run's outcome.
  }
}

/**
 * Records a `runtime_endpoint_unreachable` failure when a run settles as
 * `failed` with `errorCode === "runtime_endpoint_unreachable"`.
 */
export function recordSandboxEndpointUnreachableIfApplicable(input: {
  runId: string;
  agentId: string;
  companyId: string;
  issueId?: string | null;
  outcome: string;
  errorCode: string | null | undefined;
  resultJson: unknown;
}): void {
  if (input.outcome !== "failed" || input.errorCode !== SANDBOX_ENDPOINT_UNREACHABLE_ERROR_CODE) return;
  recordSandboxEndpointUnreachableFailure(input);
}

/** Registers `paperclip_run_sandbox_endpoint_unreachable_total` on the process metrics registry. */
export function registerSandboxEndpointUnreachableMetrics(registry: Registry): void {
  new Counter({
    name: "paperclip_run_sandbox_endpoint_unreachable_total",
    help: "Runs this process failed with runtime_endpoint_unreachable because sandbox endpoints were unreachable or could not be probed before agent start, by endpoint_check.",
    labelNames: ["endpoint_check"],
    registers: [registry],
    collect() {
      this.reset();
      for (const [endpointCheck, count] of unreachableCounts.entries()) {
        this.inc({ endpoint_check: endpointCheck }, count);
      }
    },
  });
}

/** For tests. */
export function resetSandboxEndpointUnreachableCountsForTest(): void {
  unreachableCounts.clear();
}
