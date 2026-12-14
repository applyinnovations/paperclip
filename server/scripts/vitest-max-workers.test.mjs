import { describe, expect, it } from "vitest";

import { availableCpus, serverVitestMaxWorkers } from "./vitest-max-workers.mjs";

describe("serverVitestMaxWorkers", () => {
  it("stays serial when the env var is unset or empty", () => {
    expect(serverVitestMaxWorkers({}, 4)).toBe(1);
    expect(serverVitestMaxWorkers({ PAPERCLIP_VITEST_MAX_WORKERS: " " }, 4)).toBe(1);
  });

  it("uses an explicit positive integer", () => {
    expect(serverVitestMaxWorkers({ PAPERCLIP_VITEST_MAX_WORKERS: "3" }, 2)).toBe(3);
  });

  it("leaves one CPU free with auto, never below 1", () => {
    expect(serverVitestMaxWorkers({ PAPERCLIP_VITEST_MAX_WORKERS: "auto" }, 4)).toBe(3);
    expect(serverVitestMaxWorkers({ PAPERCLIP_VITEST_MAX_WORKERS: "auto" }, 1)).toBe(1);
    expect(serverVitestMaxWorkers({ PAPERCLIP_VITEST_MAX_WORKERS: "auto" }, () => 2)).toBe(1);
  });

  it("rejects anything else", () => {
    for (const value of ["0", "-1", "1.5", "two", "50%"]) {
      expect(() => serverVitestMaxWorkers({ PAPERCLIP_VITEST_MAX_WORKERS: value }, 4)).toThrow(
        /PAPERCLIP_VITEST_MAX_WORKERS/,
      );
    }
  });
});

describe("availableCpus", () => {
  it("caps the scheduler's CPUs at the cgroup quota, rounding up", () => {
    expect(availableCpus({ readCpuMax: () => "400000 100000\n", parallelism: 16 })).toBe(4);
    expect(availableCpus({ readCpuMax: () => "150000 100000", parallelism: 16 })).toBe(2);
    expect(availableCpus({ readCpuMax: () => "800000 100000", parallelism: 2 })).toBe(2);
  });

  it("uses the scheduler's CPUs without a quota", () => {
    expect(availableCpus({ readCpuMax: () => "max 100000", parallelism: 8 })).toBe(8);
    expect(
      availableCpus({
        readCpuMax: () => {
          throw new Error("ENOENT");
        },
        parallelism: 6,
      }),
    ).toBe(6);
  });
});
