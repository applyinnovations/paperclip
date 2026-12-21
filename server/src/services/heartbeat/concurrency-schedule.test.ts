import { describe, expect, it } from "vitest";
import type { agents } from "@paperclipai/db";
import { effectiveMaxConcurrentRuns, nextCapIncreaseAt } from "./concurrency-schedule.js";
import { heartbeatTimerPolicyIsWellFormed, nextConcurrencyCapIncreaseAt, parseHeartbeatPolicy } from "./timer-policy.js";

const clamp = (value: unknown) => {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : 5;
  return Math.max(1, Math.min(50, n));
};
const evening = (timezone = "Australia/Sydney", extra: Record<string, unknown>[] = []) => ({
  maxConcurrentRuns: 4,
  concurrencySchedule: { timezone, windows: [{ start: "18:00", end: "08:00", maxConcurrentRuns: 2 }, ...extra] },
});
const agent = (heartbeat: unknown, adapterType = "claude_local") => ({
  id: "agent-1", companyId: "company-1", adapterType, adapterConfig: {}, runtimeConfig: { heartbeat },
}) as unknown as typeof agents.$inferSelect;

describe("effectiveMaxConcurrentRuns", () => {
  // Australia/Brisbane is UTC+10 all year.
  const brisbane = evening("Australia/Brisbane");
  it.each([
    ["2026-06-01T07:59:59.999Z", 4, "17:59 local is outside the window"],
    ["2026-06-01T08:00:00.000Z", 2, "18:00 local starts the window (inclusive)"],
    ["2026-06-01T13:30:00.000Z", 2, "23:30 local is inside the wrapping window"],
    ["2026-06-01T14:30:00.000Z", 2, "00:30 local, after midnight, is still inside"],
    ["2026-06-01T21:59:59.999Z", 2, "07:59 local is the last minute inside"],
    ["2026-06-01T22:00:00.000Z", 4, "08:00 local ends the window (exclusive)"],
    ["2026-06-02T02:00:00.000Z", 4, "12:00 local is daytime"],
  ])("at %s the cap is %i (%s)", (at, cap) => {
    expect(effectiveMaxConcurrentRuns(brisbane, new Date(at), clamp)).toBe(cap);
  });

  it("follows local wall-clock time across a DST change", () => {
    // Europe/Berlin: UTC+1 in winter, UTC+2 in summer.
    const berlin = evening("Europe/Berlin");
    expect(effectiveMaxConcurrentRuns(berlin, new Date("2026-01-15T16:59:00Z"), clamp)).toBe(4);
    expect(effectiveMaxConcurrentRuns(berlin, new Date("2026-01-15T17:00:00Z"), clamp)).toBe(2);
    expect(effectiveMaxConcurrentRuns(berlin, new Date("2026-07-15T15:59:00Z"), clamp)).toBe(4);
    expect(effectiveMaxConcurrentRuns(berlin, new Date("2026-07-15T16:00:00Z"), clamp)).toBe(2);
    expect(effectiveMaxConcurrentRuns(berlin, new Date("2026-07-16T05:59:00Z"), clamp)).toBe(2);
    expect(effectiveMaxConcurrentRuns(berlin, new Date("2026-07-16T06:00:00Z"), clamp)).toBe(4);
  });

  it("takes the lowest cap of overlapping windows", () => {
    const heartbeat = evening("UTC", [{ start: "22:00", end: "02:00", maxConcurrentRuns: 1 }]);
    expect(effectiveMaxConcurrentRuns(heartbeat, new Date("2026-06-01T21:00:00Z"), clamp)).toBe(2);
    expect(effectiveMaxConcurrentRuns(heartbeat, new Date("2026-06-01T23:00:00Z"), clamp)).toBe(1);
    expect(effectiveMaxConcurrentRuns(heartbeat, new Date("2026-06-02T01:59:00Z"), clamp)).toBe(1);
    expect(effectiveMaxConcurrentRuns(heartbeat, new Date("2026-06-02T02:00:00Z"), clamp)).toBe(2);
  });

  it("clamps window caps like the default cap", () => {
    const heartbeat = { maxConcurrentRuns: 4, concurrencySchedule: { timezone: "UTC",
      windows: [{ start: "00:00", end: "12:00", maxConcurrentRuns: 500 }] } };
    expect(effectiveMaxConcurrentRuns(heartbeat, new Date("2026-06-01T06:00:00Z"), clamp)).toBe(50);
  });

  it("without a schedule keeps today's cap", () => {
    for (const heartbeat of [{ maxConcurrentRuns: 4 }, { maxConcurrentRuns: 4, concurrencySchedule: null }, {}, undefined]) {
      expect(effectiveMaxConcurrentRuns(heartbeat, new Date("2026-06-01T13:00:00Z"), clamp))
        .toBe(clamp((heartbeat as { maxConcurrentRuns?: number } | undefined)?.maxConcurrentRuns));
    }
  });

  it("ignores a malformed schedule rather than applying part of it", () => {
    const heartbeat = { maxConcurrentRuns: 4, concurrencySchedule: { timezone: "Mars/Olympus",
      windows: [{ start: "00:00", end: "23:59", maxConcurrentRuns: 1 }] } };
    expect(effectiveMaxConcurrentRuns(heartbeat, new Date("2026-06-01T12:00:00Z"), clamp)).toBe(4);
  });
});

describe("nextCapIncreaseAt", () => {
  it("is the next window end in a fixed-offset zone", () => {
    const heartbeat = evening("Australia/Brisbane");
    expect(nextCapIncreaseAt(heartbeat, new Date("2026-06-01T12:00:00Z"), clamp)?.toISOString())
      .toBe("2026-06-01T22:00:00.000Z");
    // During the day the next rise is tomorrow morning, past the 18:00 drop.
    expect(nextCapIncreaseAt(heartbeat, new Date("2026-06-01T23:00:00Z"), clamp)?.toISOString())
      .toBe("2026-06-02T22:00:00.000Z");
    // Exactly at the rise, the next one is a day later.
    expect(nextCapIncreaseAt(heartbeat, new Date("2026-06-01T22:00:00Z"), clamp)?.toISOString())
      .toBe("2026-06-02T22:00:00.000Z");
  });

  it("lands on local 08:00 across a DST change", () => {
    // Europe/Berlin springs forward 2026-03-29 02:00 -> 03:00 (UTC+1 -> UTC+2).
    const heartbeat = evening("Europe/Berlin");
    expect(nextCapIncreaseAt(heartbeat, new Date("2026-03-28T20:00:00Z"), clamp)?.toISOString())
      .toBe("2026-03-29T06:00:00.000Z");
    // And falls back 2026-10-25 03:00 -> 02:00 (UTC+2 -> UTC+1).
    expect(nextCapIncreaseAt(heartbeat, new Date("2026-10-24T20:00:00Z"), clamp)?.toISOString())
      .toBe("2026-10-25T07:00:00.000Z");
  });

  it("finds a rise at a window end inside a DST gap", () => {
    // 02:30 does not exist on 2026-03-29 in Berlin; the window ends at 03:00 local (01:00Z).
    const heartbeat = { maxConcurrentRuns: 4, concurrencySchedule: { timezone: "Europe/Berlin",
      windows: [{ start: "01:00", end: "02:30", maxConcurrentRuns: 1 }] } };
    expect(nextCapIncreaseAt(heartbeat, new Date("2026-03-29T00:10:00Z"), clamp)?.toISOString())
      .toBe("2026-03-29T01:00:00.000Z");
  });

  it("counts a rise between two overlapping windows", () => {
    const heartbeat = evening("UTC", [{ start: "22:00", end: "02:00", maxConcurrentRuns: 1 }]);
    expect(nextCapIncreaseAt(heartbeat, new Date("2026-06-01T23:00:00Z"), clamp)?.toISOString())
      .toBe("2026-06-02T02:00:00.000Z");
  });

  it("is null without a schedule or when no window raises the cap", () => {
    expect(nextCapIncreaseAt({ maxConcurrentRuns: 4 }, new Date(), clamp)).toBeNull();
    const flat = { maxConcurrentRuns: 2, concurrencySchedule: { timezone: "UTC",
      windows: [{ start: "18:00", end: "08:00", maxConcurrentRuns: 2 }] } };
    expect(nextCapIncreaseAt(flat, new Date(), clamp)).toBeNull();
  });
});

describe("timer policy", () => {
  it("applies the schedule in parseHeartbeatPolicy at the given instant", () => {
    const scheduled = agent(evening("Australia/Brisbane"));
    expect(parseHeartbeatPolicy(scheduled, new Date("2026-06-01T12:00:00Z")).maxConcurrentRuns).toBe(2);
    expect(parseHeartbeatPolicy(scheduled, new Date("2026-06-02T02:00:00Z")).maxConcurrentRuns).toBe(4);
    expect(nextConcurrencyCapIncreaseAt(scheduled, new Date("2026-06-01T12:00:00Z"))?.toISOString())
      .toBe("2026-06-01T22:00:00.000Z");
  });

  it("treats a malformed schedule as a malformed timer policy", () => {
    expect(heartbeatTimerPolicyIsWellFormed(agent(evening()))).toBe(true);
    expect(heartbeatTimerPolicyIsWellFormed(agent({ maxConcurrentRuns: 4 }))).toBe(true);
    for (const concurrencySchedule of [
      { timezone: "Not/AZone", windows: [] },
      { timezone: "UTC", windows: [{ start: "8:00", end: "18:00", maxConcurrentRuns: 2 }] },
      { timezone: "UTC", windows: [{ start: "18:00", end: "24:00", maxConcurrentRuns: 2 }] },
      { timezone: "UTC", windows: [{ start: "18:00", end: "18:00", maxConcurrentRuns: 2 }] },
      { timezone: "UTC", windows: [{ start: "18:00", end: "08:00", maxConcurrentRuns: -1 }] },
      { timezone: "UTC", windows: [{ start: "18:00", end: "08:00", maxConcurrentRuns: 1.5 }] },
      "18:00-08:00",
    ]) {
      expect(heartbeatTimerPolicyIsWellFormed(agent({ maxConcurrentRuns: 4, concurrencySchedule }))).toBe(false);
    }
  });
});
