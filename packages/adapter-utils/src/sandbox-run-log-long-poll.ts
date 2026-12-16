// Fork seam (APP-4889): in-sandbox long-poll wait and tick rate-limiting for
// `sandbox-run-log-stream.ts`. Keeps the upstream tail module's markers,
// byte-offset `tail -c +N` reads, UTF-8 decoding, suffix dedupe, and
// degradation behavior unchanged.

import { formatPosixSleepSeconds } from "./sandbox-callback-bridge-long-poll.js";
import { shellQuote } from "./ssh.js";

/** Default tick timeout wide enough to hold a 30 s idle long-poll with 5 s headroom. */
export const DEFAULT_TAIL_LONG_POLL_TICK_TIMEOUT_MS = 35_000;
/** Default in-sandbox idle wait per run-log tail tick (2 execs/min when idle). */
export const DEFAULT_TAIL_LONG_POLL_WAIT_MS = 30_000;
/** Default minimum gap between tail ticks while output is flowing (<= 1 tick/s). */
export const DEFAULT_TAIL_MIN_TICK_GAP_MS = 1_000;
/** Bound how long finish() waits for an in-flight long-poll tick when stopping. */
export const DEFAULT_TAIL_STOP_DRAIN_TIMEOUT_MS = 2_000;
/** Preserve the original 15 s timeout cap for process-control signal/count execs. */
export const DEFAULT_TAIL_PROCESS_CONTROL_TIMEOUT_MS = 15_000;

export interface ResolvedTailLongPollConfig {
  pollIntervalMs: number;
  tickTimeoutMs: number;
  minTickGapMs: number;
  longPollWaitMs: number;
  processControlTimeoutMs: number;
}

function normalizePositiveInt(value: number | null | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : fallback;
}

function computeTailWaitCapMs(tickTimeoutMs: number): number {
  if (tickTimeoutMs > 5_000) return tickTimeoutMs - 5_000;
  if (tickTimeoutMs > 1_000) return tickTimeoutMs - 500;
  if (tickTimeoutMs >= 200) return Math.floor(tickTimeoutMs * 0.5);
  return 0;
}

export function resolveTailLongPollConfig(input: {
  pollIntervalMs?: number | null;
  tickTimeoutMs?: number | null;
  minTickGapMs?: number | null;
  longPollWaitMs?: number | null;
  defaultPollIntervalMs: number;
}): ResolvedTailLongPollConfig {
  const pollIntervalMs = normalizePositiveInt(input.pollIntervalMs, input.defaultPollIntervalMs);
  const tickTimeoutMs = normalizePositiveInt(input.tickTimeoutMs, DEFAULT_TAIL_LONG_POLL_TICK_TIMEOUT_MS);

  const minTickGapMs =
    typeof input.minTickGapMs === "number" && Number.isFinite(input.minTickGapMs) && input.minTickGapMs >= 0
      ? Math.trunc(input.minTickGapMs)
      : input.pollIntervalMs != null
        // Preserve explicit small pollIntervalMs overrides in tests (e.g. 1 ms or 25 ms).
        ? pollIntervalMs
        : DEFAULT_TAIL_MIN_TICK_GAP_MS;

  const waitCap = computeTailWaitCapMs(tickTimeoutMs);
  let longPollWaitMs: number;
  if (typeof input.longPollWaitMs === "number" && Number.isFinite(input.longPollWaitMs) && input.longPollWaitMs >= 0) {
    longPollWaitMs = Math.min(Math.trunc(input.longPollWaitMs), waitCap);
  } else {
    const target = Math.min(DEFAULT_TAIL_LONG_POLL_WAIT_MS, waitCap);
    longPollWaitMs = target >= Math.max(10, pollIntervalMs) ? target : 0;
  }

  return {
    pollIntervalMs,
    tickTimeoutMs,
    minTickGapMs,
    longPollWaitMs,
    processControlTimeoutMs: Math.min(tickTimeoutMs, DEFAULT_TAIL_PROCESS_CONTROL_TIMEOUT_MS),
  };
}

/**
 * Delay before the next tail tick. Enforces at least `minTickGapMs` between
 * consecutive tick starts while output is flowing, and `pollIntervalMs` after
 * an idle long-poll returns.
 */
export function computeNextTailSleepMs(input: {
  elapsedMs: number;
  pollIntervalMs: number;
  minTickGapMs: number;
}): number {
  const elapsed = Math.max(0, input.elapsedMs);
  return Math.max(input.pollIntervalMs, input.minTickGapMs - elapsed);
}

/**
 * Pure POSIX `sh` wait prefix placed ahead of the existing `tail -c +N` read
 * commands. Waits inside the sandbox until stdout or stderr grows past its
 * current offset, the wrapped command's status file appears, or `waitMs`
 * elapses. Returns `[]` when `waitMs <= 0`.
 */
export function buildRunLogTailWaitPrefix(input: {
  logsDir: string;
  stdoutLog: string;
  stderrLog: string;
  statusFile: string;
  stdoutOffset: number;
  stderrOffset: number;
  waitMs: number;
  pollIntervalMs: number;
}): string[] {
  const waitMs = Math.max(0, Math.trunc(input.waitMs));
  if (waitMs <= 0) return [];
  const stepMs = Math.max(25, Math.min(Math.trunc(input.pollIntervalMs) || 250, 500));
  const maxChecks = Math.max(1, Math.floor(waitMs / stepMs));
  const sleepArg = formatPosixSleepSeconds(stepMs);

  return [
    `logs_dir=${shellQuote(input.logsDir)}`,
    `out_log=${shellQuote(input.stdoutLog)}`,
    `err_log=${shellQuote(input.stderrLog)}`,
    `status_file=${shellQuote(input.statusFile)}`,
    "file_size() {",
    '  stat -c %s "$1" 2>/dev/null || stat -f %z "$1" 2>/dev/null || wc -c < "$1" 2>/dev/null | tr -d "[:space:]"',
    "}",
    "had_dir=0",
    'if [ -d "$logs_dir" ]; then had_dir=1; fi',
    "i=0",
    `while [ "$i" -lt ${maxChecks} ]; do`,
    '  if [ -f "$status_file" ]; then break; fi',
    '  if [ "$had_dir" -eq 1 ] && [ ! -d "$logs_dir" ]; then break; fi',
    '  if [ -f "$out_log" ]; then',
    '    sz=$(file_size "$out_log")',
    `    case "$sz" in ''|*[!0-9]*) ;; *) if [ "$sz" -gt ${input.stdoutOffset} ]; then break; fi ;; esac`,
    "  fi",
    '  if [ -f "$err_log" ]; then',
    '    sz=$(file_size "$err_log")',
    `    case "$sz" in ''|*[!0-9]*) ;; *) if [ "$sz" -gt ${input.stderrOffset} ]; then break; fi ;; esac`,
    "  fi",
    `  sleep ${sleepArg}`,
    "  i=$((i + 1))",
    "done",
  ];
}
