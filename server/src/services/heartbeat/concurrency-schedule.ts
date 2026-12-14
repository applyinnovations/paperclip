import {
  concurrencyWindowContains,
  parseConcurrencySchedule,
  type ConcurrencySchedule,
} from "@paperclipai/shared";

// Per-agent time-of-day concurrency cap (`heartbeat.concurrencySchedule`).
// Pure functions of the heartbeat config and an instant. The cap only limits
// new claims of queued runs; running runs are never stopped when it drops.

type Normalize = (value: unknown) => number;
type LocalTime = { minuteOfDay: number; offsetMinutes: number };

const MINUTE_MS = 60_000;
const DAY_MINUTES = 24 * 60;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timezone: string) {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, hourCycle: "h23",
      year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
    });
    formatters.set(timezone, formatter);
  }
  return formatter;
}

function localTime(timezone: string, at: number): LocalTime {
  const parts: Record<string, number> = {};
  for (const part of formatterFor(timezone).formatToParts(new Date(at))) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  const minuteStart = Math.floor(at / MINUTE_MS) * MINUTE_MS;
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  return { minuteOfDay: parts.hour * 60 + parts.minute, offsetMinutes: Math.round((wall - minuteStart) / MINUTE_MS) };
}

function heartbeatRecord(heartbeat: unknown): Record<string, unknown> {
  return heartbeat !== null && typeof heartbeat === "object" && !Array.isArray(heartbeat)
    ? heartbeat as Record<string, unknown> : {};
}

/** The schedule in `heartbeat`, or null when there is none or it is malformed. */
export function readConcurrencySchedule(heartbeat: unknown): ConcurrencySchedule | null {
  const parsed = parseConcurrencySchedule(heartbeatRecord(heartbeat).concurrencySchedule);
  return parsed.ok ? parsed.schedule : null;
}

function capAt(schedule: ConcurrencySchedule | null, defaultCap: number, at: number, normalize: Normalize) {
  if (!schedule || schedule.windows.length === 0) return defaultCap;
  const { minuteOfDay } = localTime(schedule.timezone, at);
  let lowest: number | null = null;
  for (const window of schedule.windows) {
    if (concurrencyWindowContains(window, minuteOfDay) && (lowest === null || window.maxConcurrentRuns < lowest)) {
      lowest = window.maxConcurrentRuns;
    }
  }
  return lowest === null ? defaultCap : normalize(lowest);
}

/**
 * The cap on concurrent runs at `now`: the lowest `maxConcurrentRuns` of the
 * windows containing `now`, otherwise `heartbeat.maxConcurrentRuns`, both
 * clamped by `normalize`. A missing or malformed schedule is ignored.
 */
export function effectiveMaxConcurrentRuns(heartbeat: unknown, now: Date, normalize: Normalize): number {
  const record = heartbeatRecord(heartbeat);
  return capAt(readConcurrencySchedule(record), normalize(record.maxConcurrentRuns), now.getTime(), normalize);
}

/**
 * The next instant after `now` at which the effective cap rises, or null when
 * the schedule never raises it. Steps from one window boundary to the next in
 * local time; where the zone's UTC offset changes inside a step (DST), it
 * scans that step minute by minute so the boundary lands on the real instant.
 */
export function nextCapIncreaseAt(heartbeat: unknown, now: Date, normalize: Normalize): Date | null {
  const record = heartbeatRecord(heartbeat);
  const schedule = readConcurrencySchedule(record);
  if (!schedule || schedule.windows.length === 0) return null;
  const defaultCap = normalize(record.maxConcurrentRuns);
  const boundaries = [...new Set(schedule.windows.flatMap(w => [w.startMinute, w.endMinute]))];
  // Two days plus a DST day covers every daily boundary at least twice.
  const horizon = now.getTime() + 3 * DAY_MINUTES * MINUTE_MS;
  let at = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS;
  let cap = capAt(schedule, defaultCap, now.getTime(), normalize);
  while (at < horizon) {
    const local = localTime(schedule.timezone, at);
    const step = Math.min(...boundaries.map(b => ((b - local.minuteOfDay + DAY_MINUTES) % DAY_MINUTES) || DAY_MINUTES));
    let next = at + step * MINUTE_MS;
    if (localTime(schedule.timezone, next).offsetMinutes !== local.offsetMinutes) {
      for (let probe = at + MINUTE_MS; probe <= next; probe += MINUTE_MS) {
        if (capAt(schedule, defaultCap, probe, normalize) !== cap) { next = probe; break; }
      }
    }
    const nextCap = capAt(schedule, defaultCap, next, normalize);
    if (nextCap > cap) return new Date(next);
    cap = nextCap;
    at = next;
  }
  return null;
}
