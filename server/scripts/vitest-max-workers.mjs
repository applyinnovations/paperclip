import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";

/**
 * CPUs this process may use: the cgroup v2 CPU quota (`cpu.max`) when one is
 * set, else the CPUs the scheduler gives it. A container sees every host CPU
 * in `availableParallelism()` but is throttled to its quota.
 */
export function availableCpus({
  readCpuMax = () => readFileSync("/sys/fs/cgroup/cpu.max", "utf8"),
  parallelism = availableParallelism(),
} = {}) {
  let quotaCpus = Infinity;
  try {
    const [quota, period] = readCpuMax().trim().split(/\s+/);
    const q = Number(quota);
    const p = Number(period);
    if (quota !== "max" && q > 0 && p > 0) quotaCpus = Math.ceil(q / p);
  } catch {
    // No cgroup v2 CPU controller: fall back to the scheduler's count.
  }
  return Math.max(1, Math.min(parallelism, quotaCpus));
}

/**
 * Server vitest `maxWorkers` from `PAPERCLIP_VITEST_MAX_WORKERS`:
 * unset or empty is 1 (the serial default CI relies on), a positive integer is
 * used as is, and `auto` is the available CPUs minus one (at least 1), leaving
 * a CPU for the agent and the embedded Postgres instances. Anything else
 * throws, so a typo does not silently run serially.
 */
export function serverVitestMaxWorkers(env = process.env, cpus = availableCpus) {
  const raw = env.PAPERCLIP_VITEST_MAX_WORKERS?.trim();
  if (!raw) return 1;
  if (raw === "auto") return Math.max(1, (typeof cpus === "function" ? cpus() : cpus) - 1);
  if (/^[1-9][0-9]*$/.test(raw)) return Number(raw);
  throw new Error(`PAPERCLIP_VITEST_MAX_WORKERS must be a positive integer or "auto" (got "${raw}").`);
}
