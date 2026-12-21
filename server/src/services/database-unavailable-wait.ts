/**
 * Transient PostgreSQL unavailability during run bootstrap/setup.
 *
 * When run setup fails before any provider work starts because Postgres is
 * temporarily unavailable (connection limit 53300, starting/shutting down
 * 57P03, or connection refused/timed out/unreachable to the database host/port),
 * the run waits in its own uncharged `database_unavailable_wait` lane with
 * exponential backoff spanning ~1 hour instead of burning the issue's bounded
 * retry budget, moving the issue to `blocked`, or putting the agent in `error`.
 *
 * Metrics extend `paperclip_environment_provider_unavailable_total` with
 * `reason="database_unavailable"` so existing outage/exhaustion alerting sees
 * database waits alongside environment provider waits.
 */
import { logger } from "../middleware/logger.js";
import { recordEnvironmentProviderWait, type EnvironmentProviderWaitOutcome } from "./environment-provider-wait-metrics.js";

export const DATABASE_UNAVAILABLE_CODE = "database_unavailable";
export const DATABASE_UNAVAILABLE_WAIT_RETRY_REASON = "database_unavailable_wait";
export const DATABASE_UNAVAILABLE_WAIT_KEY = "databaseUnavailableWait";
export const DATABASE_UNAVAILABLE_EXHAUSTED_REASON = "database unavailable for ~1h at run setup";

/**
 * Exponential backoff covering ~1 hour (30s -> 1m -> 2m -> 4m -> 8m -> 10m cap,
 * bounded by a 60-minute ceiling and 12 attempts). Absorbs bursts such as the
 * 48-minute connection exhaustion incident while recovering quickly from brief
 * primary restarts.
 */
export const DATABASE_UNAVAILABLE_WAIT = {
  delaysMs: [30_000, 60_000, 2 * 60_000, 4 * 60_000, 8 * 60_000, 10 * 60_000],
  ceilingMs: 60 * 60_000,
  maxAttempts: 12,
  wakeReason: "database_unavailable_retry",
} as const;

export type DatabaseUnavailableCause =
  | "connection_limit"
  | "database_starting_or_shutting_down"
  | "unreachable";

export interface DatabaseUnavailableClassification {
  code: string | null;
  cause: DatabaseUnavailableCause;
}

export interface DatabaseUnavailableWait {
  waitingSince: string;
  cause: DatabaseUnavailableCause | null;
}

export interface DatabaseUnavailableClassifierOptions {
  databaseUrl?: string | null;
  databasePort?: number | null;
}

const DEFAULT_POSTGRES_PORT = 5432;
const MAX_CAUSE_NODES = 32;
const MAX_CAUSE_DEPTH = 6;
const NETWORK_ERRNOS: ReadonlySet<string> = new Set(["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH"]);
const CONNECTION_LIMIT_RE = /\b(?:too many connections|too many clients)\b/i;
const DATABASE_LIFECYCLE_RE = /\bthe database system is (?:shutting down|starting up|not yet accepting connections|in recovery mode)\b/i;
const NETWORK_ERRNO_RE = /\b(ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH)\b/i;
const HOST_PORT_RE = /(?:\[([0-9a-fA-F:]+)\]|([0-9a-zA-Z._-]+)):(\d{1,5})\b/g;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

type WaitRun = {
  errorCode?: string | null;
  scheduledRetryReason?: string | null;
  scheduledRetryAttempt?: number | null;
  contextSnapshot?: Record<string, unknown> | null;
  resultJson?: Record<string, unknown> | null;
};

type LaneOptions = {
  now?: Date;
  retryReason?: string;
  wakeReason?: string;
  maxAttempts?: number;
  delayMs?: number;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function own(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function normalizeHost(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/^\[|\]$/g, "").toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function parsePort(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535) return value;
  if (typeof value === "string" && /^\d{1,5}$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535) return parsed;
  }
  return null;
}

function isIpLiteral(host: string): boolean {
  return IPV4_RE.test(host) || host.includes(":");
}

function parseDatabaseTarget(options?: DatabaseUnavailableClassifierOptions): {
  host: string | null;
  ports: ReadonlySet<number>;
} {
  const ports = new Set<number>([DEFAULT_POSTGRES_PORT]);
  const explicitPort = parsePort(options?.databasePort);
  if (explicitPort !== null) ports.add(explicitPort);
  const rawUrl = options && "databaseUrl" in options
    ? options.databaseUrl?.trim()
    : process.env.DATABASE_URL?.trim();
  let host: string | null = null;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      host = normalizeHost(parsed.hostname);
      const urlPort = parsePort(parsed.port);
      if (urlPort !== null) ports.add(urlPort);
    } catch {
      // Ignore unparseable URLs; default port 5432 still applies.
    }
  }
  return { host, ports };
}

function collectCauseNodes(error: unknown): unknown[] {
  const nodes: unknown[] = [];
  const seen = new Set<unknown>();
  const queue: Array<{ value: unknown; depth: number }> = [{ value: error, depth: 0 }];
  while (queue.length > 0 && nodes.length < MAX_CAUSE_NODES) {
    const next = queue.shift()!;
    const { value, depth } = next;
    if (value == null || depth > MAX_CAUSE_DEPTH) continue;
    if (typeof value === "object") {
      if (seen.has(value)) continue;
      seen.add(value);
    }
    nodes.push(value);
    if (typeof value !== "object") continue;
    const cause = own(value, "cause");
    if (cause !== undefined && cause !== null) {
      queue.push({ value: cause, depth: depth + 1 });
    }
    const errors = own(value, "errors");
    if (Array.isArray(errors)) {
      for (const inner of errors) {
        if (inner !== undefined && inner !== null) {
          queue.push({ value: inner, depth: depth + 1 });
        }
      }
    }
  }
  return nodes;
}

function extractMessage(node: unknown): string | null {
  if (typeof node === "string") return node;
  const message = own(node, "message");
  return typeof message === "string" && message.length > 0 ? message : null;
}

function extractHostPortsFromMessage(message: string): Array<{ host: string; port: number }> {
  const matches: Array<{ host: string; port: number }> = [];
  HOST_PORT_RE.lastIndex = 0;
  for (let match = HOST_PORT_RE.exec(message); match; match = HOST_PORT_RE.exec(message)) {
    const host = normalizeHost(match[1] ?? match[2]);
    const port = parsePort(match[3]);
    if (host && port !== null) matches.push({ host, port });
  }
  return matches;
}

function endpointMatchesDatabase(
  host: string | null,
  port: number | null,
  target: { host: string | null; ports: ReadonlySet<number> },
): boolean {
  if (port !== null) {
    if (!target.ports.has(port)) return false;
    // If both the configured DB host and the error host are DNS names (not
    // resolved IPs) and they differ, this targets a different service on that port.
    if (host && target.host && !isIpLiteral(host) && !isIpLiteral(target.host) && host !== target.host) {
      return false;
    }
    return true;
  }
  return Boolean(host && target.host && host === target.host);
}

function nodeTargetsDatabase(node: unknown, target: { host: string | null; ports: ReadonlySet<number> }): boolean {
  const port = parsePort(own(node, "port"));
  const host = normalizeHost(own(node, "address") ?? own(node, "hostname") ?? own(node, "host"));
  if (port !== null || host !== null) {
    if (endpointMatchesDatabase(host, port, target)) return true;
    // Structured port explicitly targets a non-DB port (e.g. :443 or :8080).
    if (port !== null) return false;
  }
  const message = extractMessage(node);
  if (!message) return false;
  const endpoints = extractHostPortsFromMessage(message);
  if (endpoints.length > 0) {
    return endpoints.some((ep) => endpointMatchesDatabase(ep.host, ep.port, target));
  }
  if (target.host && !isIpLiteral(target.host) && message.toLowerCase().includes(target.host)) {
    return true;
  }
  return false;
}

/**
 * Classify whether a bootstrap/setup error indicates transient PostgreSQL
 * unavailability. Walks `cause` and `AggregateError.errors`. Matches SQLSTATE
 * `code` first, then network errno targeting the database host/port, then
 * message text as a fallback.
 */
export function classifyDatabaseUnavailableError(
  error: unknown,
  options?: DatabaseUnavailableClassifierOptions,
): DatabaseUnavailableClassification | null {
  const nodes = collectCauseNodes(error);
  const target = parseDatabaseTarget(options);

  // 1. Structured SQLSTATE code first.
  for (const node of nodes) {
    const code = own(node, "code");
    if (code === "53300") return { code: "53300", cause: "connection_limit" };
    if (code === "57P03") return { code: "57P03", cause: "database_starting_or_shutting_down" };
  }

  // 2. Structured network errno to the database host/port.
  for (const node of nodes) {
    const code = own(node, "code");
    if (typeof code === "string" && NETWORK_ERRNOS.has(code) && nodeTargetsDatabase(node, target)) {
      return { code, cause: "unreachable" };
    }
  }

  // 3. Message text fallback.
  for (const node of nodes) {
    const message = extractMessage(node);
    if (!message) continue;
    if (CONNECTION_LIMIT_RE.test(message)) return { code: null, cause: "connection_limit" };
    if (DATABASE_LIFECYCLE_RE.test(message)) return { code: null, cause: "database_starting_or_shutting_down" };
    const errnoMatch = NETWORK_ERRNO_RE.exec(message);
    if (errnoMatch && nodeTargetsDatabase(node, target)) {
      return { code: errnoMatch[1]!.toUpperCase(), cause: "unreachable" };
    }
  }

  return null;
}

export function isDatabaseUnavailableRun(run: { errorCode?: string | null }): boolean {
  return run.errorCode === DATABASE_UNAVAILABLE_CODE;
}

function readDatabaseUnavailableCause(resultJson: unknown): DatabaseUnavailableCause | null {
  const raw = record(record(resultJson).databaseUnavailable).cause;
  if (raw === "connection_limit" || raw === "database_starting_or_shutting_down" || raw === "unreachable") {
    return raw;
  }
  return null;
}

export function readDatabaseUnavailableWait(contextSnapshot: unknown): DatabaseUnavailableWait | null {
  const wait = record(record(contextSnapshot)[DATABASE_UNAVAILABLE_WAIT_KEY]);
  const waitingSince = wait.waitingSince;
  if (typeof waitingSince !== "string" || !Number.isFinite(Date.parse(waitingSince))) return null;
  const cause = wait.cause === "connection_limit"
    || wait.cause === "database_starting_or_shutting_down"
    || wait.cause === "unreachable"
    ? wait.cause
    : null;
  return { waitingSince, cause };
}

export function databaseUnavailableWaitFor(run: WaitRun, now: Date): DatabaseUnavailableWait {
  const saved = readDatabaseUnavailableWait(run.contextSnapshot);
  const waitingSince = saved ? saved.waitingSince : now.toISOString();
  const cause = readDatabaseUnavailableCause(run.resultJson) ?? saved?.cause ?? null;
  return { waitingSince, cause };
}

function databaseWaitConsumedCount(run: WaitRun): number {
  const accounting = record(record(run.contextSnapshot).executionRetryAccounting);
  const saved = typeof accounting.databaseWaits === "number" && Number.isSafeInteger(accounting.databaseWaits) && accounting.databaseWaits >= 0
    ? accounting.databaseWaits
    : 0;
  const direct = run.scheduledRetryReason === DATABASE_UNAVAILABLE_WAIT_RETRY_REASON
    && typeof run.scheduledRetryAttempt === "number"
    && Number.isSafeInteger(run.scheduledRetryAttempt)
    && run.scheduledRetryAttempt >= 0
    ? run.scheduledRetryAttempt
    : 0;
  return Math.max(saved, direct);
}

export function databaseUnavailableWaitRetry(run: WaitRun, now: Date) {
  const wait = databaseUnavailableWaitFor(run, now);
  const consumed = databaseWaitConsumedCount(run);
  const remainingMs = Date.parse(wait.waitingSince) + DATABASE_UNAVAILABLE_WAIT.ceilingMs - now.getTime();
  const delays = DATABASE_UNAVAILABLE_WAIT.delaysMs;
  const delayMs = Math.min(delays[Math.min(consumed, delays.length - 1)]!, Math.max(0, remainingMs));
  return {
    retryReason: DATABASE_UNAVAILABLE_WAIT_RETRY_REASON,
    wakeReason: DATABASE_UNAVAILABLE_WAIT.wakeReason,
    maxAttempts: remainingMs > 0 ? DATABASE_UNAVAILABLE_WAIT.maxAttempts : consumed,
    delayMs,
  };
}

/**
 * Hook for `scheduleBoundedRetryForRun`: routes `database_unavailable` runs
 * onto the uncharged ~1h exponential-backoff wait lane unless the caller
 * explicitly chose another lane.
 */
export function withDatabaseUnavailableWaitRetry<T extends LaneOptions>(
  run: WaitRun,
  opts: T | undefined,
): T | undefined {
  if (opts?.retryReason || !isDatabaseUnavailableRun(run)) return opts;
  const wait = databaseUnavailableWaitRetry(run, opts?.now ?? new Date());
  return { ...wait, ...opts } as T;
}

/**
 * Hook for `failedRunRetryBudgetSpent`: for a `database_unavailable` run,
 * checks only the DB wait lane's own attempt and 1h ceiling budget; spent
 * regular failure retries do not shorten the wait. Returns null for other runs.
 */
export function databaseUnavailableRetryBudgetSpent(
  run: WaitRun,
  now = new Date(),
): boolean | null {
  if (!isDatabaseUnavailableRun(run)) return null;
  const consumed = databaseWaitConsumedCount(run);
  if (consumed >= DATABASE_UNAVAILABLE_WAIT.maxAttempts) return true;
  const saved = readDatabaseUnavailableWait(run.contextSnapshot);
  if (saved && Date.parse(saved.waitingSince) + DATABASE_UNAVAILABLE_WAIT.ceilingMs <= now.getTime()) return true;
  return false;
}

/**
 * Counts one `database_unavailable_wait` lane decision on `/metrics`
 * (`paperclip_environment_provider_unavailable_total{outcome,reason="database_unavailable"}`)
 * and emits a structured warning log line. Never throws.
 */
export function recordDatabaseUnavailableWaitDecision(
  outcome: EnvironmentProviderWaitOutcome,
  run: { id: string; resultJson?: Record<string, unknown> | null },
  details?: { retryRunId?: string; attempt?: number; maxAttempts?: number; delayMs?: number },
): void {
  const cause = readDatabaseUnavailableCause(run.resultJson);
  try {
    recordEnvironmentProviderWait(outcome, DATABASE_UNAVAILABLE_CODE);
    logger.warn(
      {
        event: "database_unavailable_wait",
        outcome,
        reason: DATABASE_UNAVAILABLE_CODE,
        ...(cause ? { cause } : {}),
        runId: run.id,
        ...(details?.retryRunId ? { retryRunId: details.retryRunId } : {}),
        ...(details?.attempt !== undefined ? { attempt: details.attempt } : {}),
        ...(details?.maxAttempts !== undefined ? { maxAttempts: details.maxAttempts } : {}),
        ...(details?.delayMs !== undefined ? { delayMs: details.delayMs } : {}),
      },
      outcome === "exhausted"
        ? `database_unavailable_wait exhausted (${DATABASE_UNAVAILABLE_EXHAUSTED_REASON}); no further automatic retry will be queued`
        : "database_unavailable_wait requeued run after transient database unavailability at setup",
    );
  } catch {
    // Diagnostics must never change retry scheduling.
  }
}

export function databaseUnavailableWaitMessage(): string {
  return "Waiting for the database to become available. Paperclip continues this task automatically when it is back.";
}

export function databaseUnavailableExhaustedEventMessage(consumedAttempts: number): string {
  return `Database unavailable for ~1h at run setup; bounded wait exhausted after ${consumedAttempts} scheduled attempts; no further automatic retry will be queued`;
}
