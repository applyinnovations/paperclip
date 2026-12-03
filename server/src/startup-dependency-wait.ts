import { logger as defaultLogger } from "./middleware/logger.js";

/**
 * Startup waits for a dependency (the identity provider, PostgreSQL) that is
 * briefly unreachable instead of exiting: a restart costs a crash back-off on
 * top of the outage and repeats the whole boot. Only transient network
 * failures are retried; a configuration error still fails at once.
 */
export const STARTUP_DEPENDENCY_WAIT_MESSAGE = "Paperclip server waiting for startup dependency";

export type StartupDependency = "oidc" | "database";

export type StartupWaitOptions = {
  /** Total time to keep retrying, from the first attempt. 0 disables retries. */
  maxWaitMs?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  logger?: { warn: (obj: object, msg: string) => void };
};

const DEFAULT_MAX_WAIT_MS = 300_000;
const DEFAULT_INITIAL_DELAY_MS = 1_000;
const DEFAULT_MAX_DELAY_MS = 15_000;

/** `PAPERCLIP_STARTUP_DEPENDENCY_WAIT_MS`, default 300000 (5 minutes). */
export function startupDependencyMaxWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PAPERCLIP_STARTUP_DEPENDENCY_WAIT_MS?.trim();
  if (!raw) return DEFAULT_MAX_WAIT_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`PAPERCLIP_STARTUP_DEPENDENCY_WAIT_MS must be a non-negative number of milliseconds, got "${raw}".`);
  }
  return value;
}

// Network failures that a dependency restart or reschedule produces. ENOTFOUND
// is left out on purpose: a name that does not resolve is usually a typo, and
// a resolver that is briefly unavailable reports EAI_AGAIN instead.
const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETUNREACH",
  "ENETDOWN",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
  // postgres.js
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  // PostgreSQL SQLSTATEs while the server starts, stops or is full.
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
  "53300", // too_many_connections
]);

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const pending: unknown[] = [error];
  while (pending.length > 0 && chain.length < 10) {
    const current = pending.shift();
    if (current === undefined || current === null || chain.includes(current)) continue;
    chain.push(current);
    if (typeof current !== "object") continue;
    const { cause, errors } = current as { cause?: unknown; errors?: unknown };
    if (cause !== undefined) pending.push(cause);
    if (Array.isArray(errors)) pending.push(...errors);
  }
  return chain;
}

/** True when the error, or anything in its cause chain, is a transient network failure. */
export function isTransientNetworkError(error: unknown): boolean {
  return errorChain(error).some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const { code, name } = entry as { code?: unknown; name?: unknown };
    if (typeof code === "string" && TRANSIENT_NETWORK_CODES.has(code)) return true;
    return name === "TimeoutError";
  });
}

/**
 * One line naming every error in the cause chain, so a log or exit message
 * says what actually failed ("fetch failed: connect ECONNREFUSED 10.0.0.5:443")
 * rather than only the outermost wrapper.
 */
export function describeErrorCause(error: unknown): string {
  const parts: string[] = [];
  for (const entry of errorChain(error)) {
    let text: string;
    if (entry instanceof Error || (entry && typeof entry === "object" && "message" in entry)) {
      const { message, code, name } = entry as { message?: unknown; code?: unknown; name?: unknown };
      text = typeof message === "string" && message ? message : typeof name === "string" ? name : "";
      if (typeof code === "string" && code && !text.includes(code)) text = text ? `${text} (${code})` : code;
    } else {
      text = String(entry);
    }
    if (text && !parts.includes(text)) parts.push(text);
  }
  return parts.join(": ") || "unknown error";
}

/**
 * Runs `attempt` until it succeeds, a non-transient error occurs, or the next
 * retry would pass `maxWaitMs`; then the last error is thrown unchanged. Each
 * failed attempt is logged with `STARTUP_DEPENDENCY_WAIT_MESSAGE`.
 */
export async function waitForStartupDependency<T>(
  dependency: StartupDependency,
  attempt: () => Promise<T>,
  options: StartupWaitOptions & { isTransient?: (error: unknown) => boolean } = {},
): Promise<T> {
  const isTransient = options.isTransient ?? isTransientNetworkError;
  const maxWaitMs = options.maxWaitMs ?? startupDependencyMaxWaitMs();
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const log = options.logger ?? defaultLogger;
  const startedAt = now();
  let delayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  for (let attemptNumber = 1; ; attemptNumber++) {
    try {
      return await attempt();
    } catch (error) {
      const elapsedMs = now() - startedAt;
      if (!isTransient(error) || elapsedMs + delayMs > maxWaitMs) throw error;
      log.warn(
        { dependency, attempt: attemptNumber, elapsedMs, retryInMs: delayMs, maxWaitMs, cause: describeErrorCause(error), err: error },
        STARTUP_DEPENDENCY_WAIT_MESSAGE,
      );
      await sleep(delayMs);
      delayMs = Math.min(delayMs * 2, maxDelayMs);
    }
  }
}
