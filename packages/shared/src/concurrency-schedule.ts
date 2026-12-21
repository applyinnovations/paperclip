/**
 * Per-agent time-of-day cap on concurrent runs:
 * `runtimeConfig.heartbeat.concurrencySchedule`.
 *
 * ```json
 * { "timezone": "Europe/Berlin",
 *   "windows": [{ "start": "18:00", "end": "08:00", "maxConcurrentRuns": 2 }] }
 * ```
 *
 * A window covers local wall-clock times from `start` (inclusive) to `end`
 * (exclusive); `end` earlier than `start` wraps past midnight. The server
 * evaluates the schedule; this module only parses and validates it.
 */

export interface ConcurrencyScheduleWindow {
  /** Minutes after local midnight, inclusive. */
  startMinute: number;
  /** Minutes after local midnight, exclusive. Less than `startMinute` wraps midnight. */
  endMinute: number;
  maxConcurrentRuns: number;
}

export interface ConcurrencySchedule {
  timezone: string;
  windows: ConcurrencyScheduleWindow[];
}

export interface ConcurrencyScheduleIssue {
  path: (string | number)[];
  message: string;
}

export type ConcurrencyScheduleParseResult =
  | { ok: true; schedule: ConcurrencySchedule | null }
  | { ok: false; issues: ConcurrencyScheduleIssue[] };

const CLOCK_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const SCHEDULE_KEYS = new Set(["timezone", "windows"]);
const WINDOW_KEYS = new Set(["start", "end", "maxConcurrentRuns"]);
const MAX_WINDOWS = 48;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isValidIanaTimeZone(value: string): boolean {
  if (value.trim() === "" || value !== value.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function parseClockTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = CLOCK_TIME.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/**
 * Parses `heartbeat.concurrencySchedule`. `undefined` and `null` mean no
 * schedule. Anything else must be well formed; issue paths are relative to the
 * schedule object.
 */
export function parseConcurrencySchedule(value: unknown): ConcurrencyScheduleParseResult {
  if (value === undefined || value === null) return { ok: true, schedule: null };
  if (!isRecord(value)) {
    return { ok: false, issues: [{ path: [], message: "concurrencySchedule must be an object with timezone and windows" }] };
  }
  const issues: ConcurrencyScheduleIssue[] = [];
  for (const key of Object.keys(value)) {
    if (!SCHEDULE_KEYS.has(key)) issues.push({ path: [key], message: `Unknown concurrencySchedule key "${key}"` });
  }
  const timezone = value.timezone;
  if (typeof timezone !== "string" || !isValidIanaTimeZone(timezone)) {
    issues.push({ path: ["timezone"], message: "concurrencySchedule.timezone must be an IANA time zone such as \"Europe/Berlin\"" });
  }
  const windows: ConcurrencyScheduleWindow[] = [];
  if (!Array.isArray(value.windows)) {
    issues.push({ path: ["windows"], message: "concurrencySchedule.windows must be an array" });
  } else if (value.windows.length > MAX_WINDOWS) {
    issues.push({ path: ["windows"], message: `concurrencySchedule.windows may hold at most ${MAX_WINDOWS} windows` });
  } else {
    value.windows.forEach((window, index) => {
      const at = (key?: string) => (key === undefined ? ["windows", index] : ["windows", index, key]);
      if (!isRecord(window)) {
        issues.push({ path: at(), message: "Each concurrencySchedule window must be an object with start, end and maxConcurrentRuns" });
        return;
      }
      for (const key of Object.keys(window)) {
        if (!WINDOW_KEYS.has(key)) issues.push({ path: at(key), message: `Unknown concurrencySchedule window key "${key}"` });
      }
      const startMinute = parseClockTime(window.start);
      const endMinute = parseClockTime(window.end);
      if (startMinute === null) issues.push({ path: at("start"), message: "Window start must be a local time \"HH:MM\" (00:00-23:59)" });
      if (endMinute === null) issues.push({ path: at("end"), message: "Window end must be a local time \"HH:MM\" (00:00-23:59)" });
      if (startMinute !== null && startMinute === endMinute) {
        issues.push({ path: at("end"), message: "Window start and end must differ" });
      }
      const cap = window.maxConcurrentRuns;
      if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 1) {
        issues.push({ path: at("maxConcurrentRuns"), message: "Window maxConcurrentRuns must be a whole number of at least 1" });
      }
      if (startMinute !== null && endMinute !== null && startMinute !== endMinute && typeof cap === "number") {
        windows.push({ startMinute, endMinute, maxConcurrentRuns: cap });
      }
    });
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, schedule: { timezone: timezone as string, windows } };
}

/** True when `minuteOfDay` (0-1439) falls inside the window. */
export function concurrencyWindowContains(window: ConcurrencyScheduleWindow, minuteOfDay: number): boolean {
  return window.startMinute < window.endMinute
    ? minuteOfDay >= window.startMinute && minuteOfDay < window.endMinute
    : minuteOfDay >= window.startMinute || minuteOfDay < window.endMinute;
}
