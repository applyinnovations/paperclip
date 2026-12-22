/**
 * Process-level Prometheus histogram for environment lease acquisition latency
 * on the opt-in `/metrics` listener (`process-metrics.ts`).
 *
 * Exports `paperclip_environment_acquire_duration_seconds{provider,outcome}`
 * with standard `_bucket`, `_sum`, and `_count` series so monitoring can alert
 * on p95 acquire latency approaching the host RPC deadline before sandboxes
 * begin timing out.
 *
 * Labels are strictly bounded and PII-free (no company, agent, issue,
 * environment name, or run IDs):
 * - `provider`: closed provider/driver key (`kubernetes`, `mac-lanes`,
 *   `daytona`, `e2b`, `modal`, `novita`, `cloudflare`, `boxd`, `createos`,
 *   `exe-dev`, `fake`, `local`, `ssh`, `plugin`, or `other`).
 * - `outcome`: closed outcome (`succeeded`, `timeout`, `failed`).
 */
import {
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  readEnvironmentAcquireErrorDiagnostic,
  readEnvironmentAcquisitionDiagnostic,
} from "@paperclipai/plugin-sdk";
import type { Environment } from "@paperclipai/shared";
import { Histogram, type Registry } from "@prometheus-io/client";
import { getEnvironmentAcquisitionDiagnostic } from "./environment-acquisition-diagnostics.js";
import { EnvironmentProviderUnavailableError } from "./environment-provider-unavailable-error.js";

/**
 * Histogram bucket upper bounds (seconds) covering fast/warm acquires (0.5s–10s)
 * and slow Kubernetes cold starts up to the 300s+ budget.
 */
export const ENVIRONMENT_ACQUIRE_DURATION_BUCKETS = [
  0.5, 1, 2, 5, 10, 15, 20, 30, 45, 60, 120, 300,
] as const;

const KNOWN_SANDBOX_PROVIDERS = new Set<string>([
  "kubernetes",
  "mac-lanes",
  "daytona",
  "e2b",
  "modal",
  "novita",
  "cloudflare",
  "boxd",
  "createos",
  "exe-dev",
  "fake",
]);

export const ENVIRONMENT_ACQUIRE_PROVIDERS = [
  "kubernetes",
  "mac-lanes",
  "daytona",
  "e2b",
  "modal",
  "novita",
  "cloudflare",
  "boxd",
  "createos",
  "exe-dev",
  "fake",
  "local",
  "ssh",
  "plugin",
  "other",
] as const;

export type EnvironmentAcquireProvider = (typeof ENVIRONMENT_ACQUIRE_PROVIDERS)[number];

export type EnvironmentAcquireOutcome = "succeeded" | "timeout" | "failed";

const KNOWN_PROVIDERS_SET = new Set<string>(ENVIRONMENT_ACQUIRE_PROVIDERS);

const TIMEOUT_ERROR_CODES = new Set<string>([
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "CONNECT_TIMEOUT",
  "ERR_TIMEOUT",
  "ABORT_ERR",
]);

const TIMEOUT_ERROR_NAMES = new Set<string>([
  "TimeoutError",
  "AcquireDeadlineError",
  "SandboxCrTimeoutError",
  "JobTimeoutError",
]);

const TIMEOUT_MESSAGE_PATTERN =
  /\b(?:timed\s+out|deadline\s+exceeded|did not reach ready phase within \d+\s*ms|did not complete within \d+\s*ms|exceeded.*(?:startup|acquire)\s+budget)\b/i;

const acquireDurationHistogram = new Histogram({
  name: "paperclip_environment_acquire_duration_seconds",
  help: "Duration of environment lease acquisition attempts in seconds, by provider and outcome.",
  labelNames: ["provider", "outcome"] as const,
  buckets: [...ENVIRONMENT_ACQUIRE_DURATION_BUCKETS],
  registers: [],
});

/** Normalize a raw provider/driver string into the closed `provider` label set. */
export function normalizeEnvironmentAcquireProvider(raw: unknown): EnvironmentAcquireProvider {
  if (typeof raw !== "string") return "other";
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return "other";
  return KNOWN_PROVIDERS_SET.has(normalized)
    ? (normalized as EnvironmentAcquireProvider)
    : "other";
}

/** Resolve the bounded `provider` label from an environment definition. */
export function resolveEnvironmentAcquireProvider(
  environment: Pick<Environment, "driver" | "config" | "pluginDriver">,
): EnvironmentAcquireProvider {
  const driver = typeof environment.driver === "string" ? environment.driver.trim().toLowerCase() : "";
  if (driver === "local" || driver === "ssh") {
    return driver;
  }
  const config =
    environment.config && typeof environment.config === "object" && !Array.isArray(environment.config)
      ? environment.config
      : null;
  if (driver === "sandbox") {
    const rawProvider = typeof config?.provider === "string" ? config.provider.trim().toLowerCase() : "";
    return KNOWN_SANDBOX_PROVIDERS.has(rawProvider)
      ? (rawProvider as EnvironmentAcquireProvider)
      : "other";
  }
  if (driver === "plugin") {
    const rawDriverKey =
      typeof config?.driverKey === "string"
        ? config.driverKey
        : typeof environment.pluginDriver?.driverKey === "string"
          ? environment.pluginDriver.driverKey
          : "";
    const normalizedDriverKey = rawDriverKey.trim().toLowerCase();
    return KNOWN_SANDBOX_PROVIDERS.has(normalizedDriverKey)
      ? (normalizedDriverKey as EnvironmentAcquireProvider)
      : "plugin";
  }
  return "other";
}

function ownProperty(value: unknown, key: string): unknown {
  try {
    return value && typeof value === "object"
      ? Object.getOwnPropertyDescriptor(value, key)?.value
      : undefined;
  } catch {
    return undefined;
  }
}

function isTimeoutErrorNode(
  cause: unknown,
  run?: { id: string; companyId: string },
): boolean {
  if (!cause || typeof cause !== "object") return false;

  if (cause instanceof EnvironmentProviderUnavailableError) {
    return cause.providerFailure.category === "timeout";
  }

  if (cause instanceof JsonRpcCallError && cause.code === PLUGIN_RPC_ERROR_CODES.TIMEOUT) {
    return true;
  }

  const rpcAcquisition = readEnvironmentAcquisitionDiagnostic(cause);
  if (rpcAcquisition && rpcAcquisition.elapsedMs >= rpcAcquisition.budgetMs) {
    return true;
  }

  if (run) {
    const capturedAcquisition = getEnvironmentAcquisitionDiagnostic(cause, run);
    if (capturedAcquisition && capturedAcquisition.elapsedMs >= capturedAcquisition.budgetMs) {
      return true;
    }
  }

  const acquireEnvelope = readEnvironmentAcquireErrorDiagnostic(cause);
  if (acquireEnvelope) {
    if (acquireEnvelope.httpStatus === 408 || acquireEnvelope.httpStatus === 504) {
      return true;
    }
    if (acquireEnvelope.errorCode && TIMEOUT_ERROR_CODES.has(acquireEnvelope.errorCode)) {
      return true;
    }
  }

  if (ownProperty(cause, "timedOut") === true) {
    return true;
  }

  const status = ownProperty(cause, "status") ?? ownProperty(cause, "statusCode");
  if (status === 408 || status === 504) {
    return true;
  }

  const code = ownProperty(cause, "code");
  if (typeof code === "string" && TIMEOUT_ERROR_CODES.has(code)) {
    return true;
  }

  const name = ownProperty(cause, "name");
  if (typeof name === "string" && TIMEOUT_ERROR_NAMES.has(name)) {
    return true;
  }

  // Worker-side timeout classes (such as SandboxCrTimeoutError/JobTimeoutError)
  // cross JSON-RPC as WORKER_ERROR with their error message intact when no
  // errno code was attached. Match only unambiguous timeout phrasing.
  if (
    cause instanceof JsonRpcCallError &&
    cause.code === PLUGIN_RPC_ERROR_CODES.WORKER_ERROR &&
    TIMEOUT_MESSAGE_PATTERN.test(cause.message)
  ) {
    return true;
  }

  return false;
}

/**
 * Classify a failed lease acquisition into `timeout` vs `failed`.
 * Walks `cause` chains and `AggregateError.errors` safely (bounded depth,
 * cycle-safe) and never throws.
 */
export function classifyEnvironmentAcquireFailureOutcome(
  error: unknown,
  run?: { id: string; companyId: string },
): Exclude<EnvironmentAcquireOutcome, "succeeded"> {
  try {
    const visited = new Set<unknown>();
    const stack: Array<{ node: unknown; depth: number }> = [{ node: error, depth: 0 }];
    while (stack.length > 0) {
      const current = stack.pop()!;
      const { node, depth } = current;
      if (!node || typeof node !== "object" || depth > 5 || visited.has(node)) {
        continue;
      }
      visited.add(node);

      if (isTimeoutErrorNode(node, run)) {
        return "timeout";
      }

      const cause = ownProperty(node, "cause");
      if (cause && typeof cause === "object") {
        stack.push({ node: cause, depth: depth + 1 });
      }

      const aggregateErrors = ownProperty(node, "errors");
      if (Array.isArray(aggregateErrors)) {
        for (const inner of aggregateErrors) {
          if (inner && typeof inner === "object") {
            stack.push({ node: inner, depth: depth + 1 });
          }
        }
      }
    }
  } catch {
    // Classification must never throw or alter error propagation.
  }
  return "failed";
}

/** Record one environment lease acquisition duration sample. Never throws. */
export function recordEnvironmentAcquireDuration(
  provider: EnvironmentAcquireProvider,
  outcome: EnvironmentAcquireOutcome,
  durationSeconds: number,
): void {
  try {
    if (!Number.isFinite(durationSeconds)) return;
    const boundedProvider = normalizeEnvironmentAcquireProvider(provider);
    const boundedDuration = durationSeconds < 0 ? 0 : durationSeconds;
    acquireDurationHistogram.observe({ provider: boundedProvider, outcome }, boundedDuration);
  } catch {
    // Metrics must never affect lease acquisition or error propagation.
  }
}

/** Registers `paperclip_environment_acquire_duration_seconds` on the process metrics registry. */
export function registerEnvironmentAcquireMetrics(registry: Registry): void {
  registry.registerMetric(acquireDurationHistogram);
}

/** Tests only. */
export function resetEnvironmentAcquireMetricsForTest(): void {
  acquireDurationHistogram.reset();
}
