import { describe, expect, it } from "vitest";
import { parseConcurrencySchedule } from "./concurrency-schedule.js";
import { createAgentSchema, updateAgentSchema } from "./validators/agent.js";

const valid = { timezone: "Australia/Brisbane", windows: [{ start: "18:00", end: "08:00", maxConcurrentRuns: 2 }] };

describe("parseConcurrencySchedule", () => {
  it("parses windows into local minutes", () => {
    expect(parseConcurrencySchedule(valid)).toEqual({ ok: true, schedule: {
      timezone: "Australia/Brisbane", windows: [{ startMinute: 18 * 60, endMinute: 8 * 60, maxConcurrentRuns: 2 }] } });
    expect(parseConcurrencySchedule(undefined)).toEqual({ ok: true, schedule: null });
    expect(parseConcurrencySchedule(null)).toEqual({ ok: true, schedule: null });
  });

  it.each([
    ["a bad timezone", { ...valid, timezone: "Mars/Olympus" }, ["timezone"]],
    ["a missing timezone", { windows: valid.windows }, ["timezone"]],
    ["a bad start", { ...valid, windows: [{ ...valid.windows[0], start: "6pm" }] }, ["windows", 0, "start"]],
    ["an out-of-range end", { ...valid, windows: [{ ...valid.windows[0], end: "24:00" }] }, ["windows", 0, "end"]],
    ["start == end", { ...valid, windows: [{ ...valid.windows[0], end: "18:00" }] }, ["windows", 0, "end"]],
    ["a negative cap", { ...valid, windows: [{ ...valid.windows[0], maxConcurrentRuns: -1 }] }, ["windows", 0, "maxConcurrentRuns"]],
    ["a zero cap", { ...valid, windows: [{ ...valid.windows[0], maxConcurrentRuns: 0 }] }, ["windows", 0, "maxConcurrentRuns"]],
    ["a non-integer cap", { ...valid, windows: [{ ...valid.windows[0], maxConcurrentRuns: 2.5 }] }, ["windows", 0, "maxConcurrentRuns"]],
    ["a string cap", { ...valid, windows: [{ ...valid.windows[0], maxConcurrentRuns: "2" }] }, ["windows", 0, "maxConcurrentRuns"]],
    ["a misspelt key", { ...valid, windows: [{ ...valid.windows[0], maxConcurrentRun: 2 }] }, ["windows", 0, "maxConcurrentRun"]],
    ["windows that are not an array", { ...valid, windows: {} }, ["windows"]],
    ["a non-object schedule", "18:00-08:00", []],
  ])("rejects %s", (_label, schedule, path) => {
    const parsed = parseConcurrencySchedule(schedule);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.map(issue => issue.path)).toContainEqual(path);
  });
});

describe("agent runtimeConfig validation", () => {
  const base = { name: "Scheduled", adapterType: "process" };
  it("accepts a well-formed schedule on create and update", () => {
    const runtimeConfig = { heartbeat: { maxConcurrentRuns: 4, concurrencySchedule: valid } };
    expect(createAgentSchema.safeParse({ ...base, runtimeConfig }).success).toBe(true);
    expect(updateAgentSchema.safeParse({ runtimeConfig }).success).toBe(true);
  });

  it("reports a malformed schedule at its path", () => {
    const runtimeConfig = { heartbeat: { concurrencySchedule: { ...valid, timezone: "Nowhere/Land" } } };
    for (const result of [createAgentSchema.safeParse({ ...base, runtimeConfig }), updateAgentSchema.safeParse({ runtimeConfig })]) {
      expect(result.success).toBe(false);
      expect(result.error?.issues).toContainEqual(expect.objectContaining({
        path: ["runtimeConfig", "heartbeat", "concurrencySchedule", "timezone"],
        message: expect.stringContaining("IANA time zone"),
      }));
    }
  });
});
