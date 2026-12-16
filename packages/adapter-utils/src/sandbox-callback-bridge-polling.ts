// Fork seam: adaptive idle poll backoff, cancelable sleep, and a bounded
// transport-error circuit breaker for `queue_v1` sandbox callback bridge
// polling and sandbox run-log tailing. Keeping this policy in its own module
// minimizes inline diff in upstream `sandbox-callback-bridge.ts` and
// `sandbox-run-log-stream.ts`.

export const DEFAULT_BRIDGE_MAX_IDLE_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_TAIL_MAX_IDLE_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_BRIDGE_MAX_CONSECUTIVE_TRANSPORT_ERRORS = 5;
export const DEFAULT_BRIDGE_MAX_CONSECUTIVE_POLL_FAILURES = 20;

const FATAL_TRANSPORT_CODE_PATTERNS: readonly RegExp[] = [
  /^(?:NGHTTP2_|ERR_HTTP2_)/i,
  /^ERR_IPC_CHANNEL_CLOSED$/i,
  /^EPIPE$/i,
  /^ECONNREFUSED$/i,
];

const FATAL_TRANSPORT_MESSAGE_PATTERNS: readonly RegExp[] = [
  /\bNGHTTP2_[A-Z0-9_]+\b/i,
  /\bERR_HTTP2_[A-Z0-9_]+\b/i,
  /\bGOAWAY\b/i,
  /\bhttp\/?2\s+session\s+(?:has\s+been\s+)?(?:closed|destroyed|terminated)\b/i,
  /\bERR_IPC_CHANNEL_CLOSED\b/i,
  /\bchannel closed\b/i,
  /\bEPIPE\b|\bbroken pipe\b/i,
  /\bECONNREFUSED\b/i,
  /\bplugin worker\b[^.\n]*\b(?:exited|crashed|stopped|closed|disconnected|terminated|dead|unresponsive)\b/i,
  /\bworker process\b[^.\n]*\b(?:exited|crashed|stopped|closed|disconnected|terminated)\b/i,
  /\b(?:ipc|rpc|http\/?2|duplex|plugin)\s+(?:transport|channel|session)\s+(?:is\s+)?(?:closed|destroyed|broken|terminated)\b/i,
];

function normalizePositiveInt(value: number | null | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : fallback;
}

export interface AdaptivePollBackoff {
  /** Return the next idle sleep duration (ms) and advance the idle streak. */
  nextIdleDelayMs(): number;
  /** Reset back to the active base interval after work is observed. */
  reset(): void;
  /** Return the current backoff delay (ms) without advancing state. */
  currentDelayMs(): number;
}

/**
 * Exponential idle backoff for host-driven sandbox poll loops. Starts at
 * `baseIntervalMs` immediately after activity and doubles on consecutive empty
 * polls up to `maxIntervalMs`, cutting idle sandbox exec volume by an order of
 * magnitude while snapping back to `baseIntervalMs` as soon as traffic arrives.
 */
export function createAdaptivePollBackoff(options: {
  baseIntervalMs: number;
  maxIntervalMs: number;
}): AdaptivePollBackoff {
  const baseIntervalMs = normalizePositiveInt(options.baseIntervalMs, 100);
  const maxIntervalMs = Math.max(baseIntervalMs, normalizePositiveInt(options.maxIntervalMs, baseIntervalMs));
  let idlePolls = 0;

  const computeDelay = (streak: number): number => {
    if (streak <= 1) return baseIntervalMs;
    const exponent = Math.min(streak - 1, 30);
    return Math.min(maxIntervalMs, baseIntervalMs * 2 ** exponent);
  };

  return {
    nextIdleDelayMs() {
      idlePolls += 1;
      return computeDelay(idlePolls);
    },
    reset() {
      idlePolls = 0;
    },
    currentDelayMs() {
      return computeDelay(idlePolls);
    },
  };
}

/**
 * Resolve the idle backoff ceiling for the bridge worker while clamping it
 * safely below `watchdogTimeoutMs / 4` so callers with short watchdog budgets
 * never experience false-positive watchdog trips while idle.
 */
export function resolveWatchdogSafeMaxIdlePollIntervalMs(options: {
  pollIntervalMs: number;
  watchdogTimeoutMs: number;
  requestedMaxIdlePollIntervalMs?: number | null;
  defaultMaxIdlePollIntervalMs?: number;
}): number {
  const pollIntervalMs = normalizePositiveInt(options.pollIntervalMs, 100);
  const defaultMax = normalizePositiveInt(
    options.defaultMaxIdlePollIntervalMs,
    DEFAULT_BRIDGE_MAX_IDLE_POLL_INTERVAL_MS,
  );
  const requestedMax = normalizePositiveInt(options.requestedMaxIdlePollIntervalMs, defaultMax);
  const watchdogSafeCap = Math.max(pollIntervalMs, Math.floor(options.watchdogTimeoutMs / 4));
  return Math.max(pollIntervalMs, Math.min(requestedMax, watchdogSafeCap));
}

export interface CancelableSleep {
  sleep(ms: number): Promise<void>;
  wake(): void;
}

/**
 * Single-slot sleep timer that `stop()` can wake immediately so longer idle or
 * failure-retry backoffs never delay worker shutdown.
 */
export function createCancelableSleep(): CancelableSleep {
  let activeWake: (() => void) | null = null;

  return {
    sleep(ms: number) {
      activeWake?.();
      return new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          activeWake = null;
          resolve();
        }, Math.max(0, ms));
        activeWake = () => {
          clearTimeout(timer);
          activeWake = null;
          resolve();
        };
      });
    },
    wake() {
      activeWake?.();
    },
  };
}

function matchesFatalTransportCode(code: unknown): boolean {
  if (typeof code !== "string" || code.length === 0) return false;
  return FATAL_TRANSPORT_CODE_PATTERNS.some((pattern) => pattern.test(code));
}

function matchesFatalTransportMessage(message: unknown): boolean {
  if (typeof message !== "string" || message.length === 0) return false;
  return FATAL_TRANSPORT_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * True when `error` (or a wrapped `.cause` / `AggregateError.errors` entry)
 * indicates a broken HTTP/2 session, closed IPC/plugin channel, broken pipe, or
 * refused transport rather than a brief per-call hiccup.
 */
export function isFatalBridgeTransportError(error: unknown): boolean {
  const queue: Array<{ value: unknown; depth: number }> = [{ value: error, depth: 0 }];
  const visited = new Set<unknown>();

  while (queue.length > 0) {
    const next = queue.shift()!;
    const { value, depth } = next;
    if (value == null || depth > 5) continue;
    if (typeof value === "string") {
      if (matchesFatalTransportMessage(value)) return true;
      continue;
    }
    if (typeof value !== "object") continue;
    if (visited.has(value)) continue;
    visited.add(value);

    const record = value as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
    if (matchesFatalTransportCode(record.code) || matchesFatalTransportMessage(record.message)) {
      return true;
    }
    if (record.cause !== undefined) {
      queue.push({ value: record.cause, depth: depth + 1 });
    }
    if (Array.isArray(record.errors)) {
      for (const nested of record.errors) {
        queue.push({ value: nested, depth: depth + 1 });
      }
    }
  }

  return false;
}

export type BridgePollCircuitTripReason = "transport_error" | "poll_failure_limit";

export interface BridgePollFailureOutcome {
  tripped: boolean;
  reason: BridgePollCircuitTripReason | null;
  isTransportError: boolean;
  consecutiveFailures: number;
  consecutiveTransportErrors: number;
}

export interface BridgePollCircuitBreaker {
  /** Record a failed poll (`listJsonFiles`) iteration. */
  recordPollFailure(error: unknown): BridgePollFailureOutcome;
  /** Record a transport-layer error during request handling; ignores non-transport faults. */
  recordRequestTransportFailure(error: unknown): BridgePollFailureOutcome;
  /** Record a successful poll listing. Resets transport streak when idle. */
  recordPollSuccess(options?: { idle?: boolean }): void;
  /** Record a successful request relay, resetting all failure streaks. */
  recordRequestSuccess(): void;
  /** True once the circuit breaker has tripped open. */
  isOpen(): boolean;
  /** Concise diagnostic suffix for run-trace and warning messages. */
  formatTripReason(outcome: BridgePollFailureOutcome): string;
}

/**
 * Bounded circuit breaker for the `queue_v1` poll loop. Allows short transient
 * blips (1–4 errors, e.g. while a provider recycles a poisoned HTTP/2 session)
 * to recover automatically, but trips fast after `maxConsecutiveTransportErrors`
 * fatal transport failures (default 5) or `maxConsecutivePollFailures`
 * unrecognized poll failures (default 20) instead of hammering a broken session
 * for hundreds of retries.
 */
export function createBridgePollCircuitBreaker(options?: {
  maxConsecutiveTransportErrors?: number | null;
  maxConsecutivePollFailures?: number | null;
}): BridgePollCircuitBreaker {
  const maxConsecutiveTransportErrors = normalizePositiveInt(
    options?.maxConsecutiveTransportErrors,
    DEFAULT_BRIDGE_MAX_CONSECUTIVE_TRANSPORT_ERRORS,
  );
  const maxConsecutivePollFailures = normalizePositiveInt(
    options?.maxConsecutivePollFailures,
    DEFAULT_BRIDGE_MAX_CONSECUTIVE_POLL_FAILURES,
  );

  let consecutiveFailures = 0;
  let consecutiveTransportErrors = 0;
  let open = false;

  const evaluateTrip = (isTransportError: boolean): BridgePollFailureOutcome => {
    if (consecutiveTransportErrors >= maxConsecutiveTransportErrors) {
      open = true;
      return {
        tripped: true,
        reason: "transport_error",
        isTransportError,
        consecutiveFailures,
        consecutiveTransportErrors,
      };
    }
    if (consecutiveFailures >= maxConsecutivePollFailures) {
      open = true;
      return {
        tripped: true,
        reason: "poll_failure_limit",
        isTransportError,
        consecutiveFailures,
        consecutiveTransportErrors,
      };
    }
    return {
      tripped: false,
      reason: null,
      isTransportError,
      consecutiveFailures,
      consecutiveTransportErrors,
    };
  };

  return {
    recordPollFailure(error: unknown) {
      consecutiveFailures += 1;
      const isTransportError = isFatalBridgeTransportError(error);
      if (isTransportError) {
        consecutiveTransportErrors += 1;
      }
      return evaluateTrip(isTransportError);
    },
    recordRequestTransportFailure(error: unknown) {
      const isTransportError = isFatalBridgeTransportError(error);
      if (!isTransportError) {
        return {
          tripped: false,
          reason: null,
          isTransportError: false,
          consecutiveFailures,
          consecutiveTransportErrors,
        };
      }
      consecutiveTransportErrors += 1;
      return evaluateTrip(true);
    },
    recordPollSuccess(opts) {
      consecutiveFailures = 0;
      if (opts?.idle) {
        consecutiveTransportErrors = 0;
      }
    },
    recordRequestSuccess() {
      consecutiveFailures = 0;
      consecutiveTransportErrors = 0;
    },
    isOpen() {
      return open;
    },
    formatTripReason(outcome: BridgePollFailureOutcome) {
      if (outcome.reason === "transport_error") {
        return `circuit breaker open after ${outcome.consecutiveTransportErrors} consecutive transport errors; bridge worker stopped`;
      }
      return `circuit breaker open after ${outcome.consecutiveFailures} consecutive poll failures; bridge worker stopped`;
    },
  };
}
