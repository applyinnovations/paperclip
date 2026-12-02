import { setImmediate } from "node:timers/promises";
import * as timers from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { WorkspaceLockLeaseLost, withBoundedLockLease, withWorkspaceLockKeepalive } from "./native-workspace-lock-keepalive.js";

vi.mock("node:timers/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return { ...actual, setTimeout: vi.fn(actual.setTimeout) };
});

it.each([0, -1, NaN, Infinity])("does not probe when the idle timeout is %s", async timeout => {
  const execute = vi.fn();
  const value = {};
  let finish!: (value: object) => void;
  const pending = new Promise<object>(resolve => { finish = resolve; });
  vi.useFakeTimers();
  const sleep = vi.mocked(timers.setTimeout);
  const originalSleep = sleep.getMockImplementation()!;
  sleep.mockClear().mockImplementation((_delay, result, options) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(result), 30_000);
    options?.signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    }, { once: true });
  }));
  const result = withWorkspaceLockKeepalive({ execute } as unknown as Db, timeout, () => pending);
  try {
    await vi.advanceTimersByTimeAsync(60_001);
    expect(execute).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  } finally {
    finish(value);
    await expect(result).resolves.toBe(value);
    sleep.mockImplementation(originalSleep);
    vi.useRealTimers();
  }
});

it("joins an in-flight probe before releasing the lock scope", async () => {
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const execute = vi.fn(async () => { entered(); await pending; });
  let settled = false;
  const result = withWorkspaceLockKeepalive({ execute } as unknown as Db, 3, async () => {
    await started;
    return 42;
  }).then(value => { settled = true; return value; });
  try {
    await started;
    await setImmediate();
    expect(settled).toBe(false);
    expect(execute).toHaveBeenCalledOnce();
  } finally { finish(); }
  await expect(result).resolves.toBe(42);
  await setImmediate();
  expect(execute).toHaveBeenCalledOnce();
});

it("preserves the work error when its keepalive query fails", async () => {
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const execute = vi.fn(async () => { entered(); throw new Error("connection lost"); });
  const original = new Error("copyback failed");
  const work = vi.fn(async () => { await started; throw original; });
  await expect(withWorkspaceLockKeepalive({ execute } as unknown as Db, 3, work)).rejects.toBe(original);
  expect(work).toHaveBeenCalledOnce();
  await setImmediate();
  expect(execute).toHaveBeenCalledOnce();
});

// APP-1500: a hung holder must eventually stop looking busy so that
// `idle_in_transaction_session_timeout` can reclaim its connection.
it("stops probing once the keepalive cap is reached", async () => {
  const execute = vi.fn(async () => undefined);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const result = withWorkspaceLockKeepalive({ execute } as unknown as Db, 30, () => pending, { maxKeepaliveMs: 100 });
  await new Promise(resolve => globalThis.setTimeout(resolve, 300));
  const probes = execute.mock.calls.length;
  expect(probes).toBeGreaterThan(0);
  await new Promise(resolve => globalThis.setTimeout(resolve, 200));
  expect(execute.mock.calls.length).toBe(probes);
  finish();
  await expect(result).resolves.toBeUndefined();
});

// APP-1500: the holder itself is bounded, not just its probes.
it.each([0, 30])("fails a never-settling holder at its hold deadline (idle timeout %s)", async timeout => {
  const execute = vi.fn(async () => undefined);
  const onLost = vi.fn();
  let signal: AbortSignal | undefined;
  const result = withBoundedLockLease({ execute } as unknown as Db, timeout, async lease => {
    signal = lease;
    return new Promise<never>(() => undefined);
  }, { maxHoldMs: 150, onLost });
  await expect(result).rejects.toMatchObject({ reason: "hold_deadline" });
  await expect(result).rejects.toBeInstanceOf(WorkspaceLockLeaseLost);
  expect(onLost).toHaveBeenCalledOnce();
  expect(signal?.aborted).toBe(true);
});

it("fails the holder when a probe finds the connection gone", async () => {
  const execute = vi.fn(async () => { throw new Error("terminating connection due to idle-in-transaction timeout"); });
  const onLost = vi.fn();
  const result = withBoundedLockLease({ execute } as unknown as Db, 3, () => new Promise<never>(() => undefined),
    { maxHoldMs: 60_000, onLost });
  await expect(result).rejects.toMatchObject({ reason: "connection_lost" });
  expect(onLost).toHaveBeenCalledOnce();
});

it("returns the work result and joins the probe when the work finishes in time", async () => {
  const execute = vi.fn(async () => undefined);
  const onLost = vi.fn();
  await expect(withBoundedLockLease({ execute } as unknown as Db, 3, async () => {
    await new Promise(resolve => globalThis.setTimeout(resolve, 20));
    return 7;
  }, { maxHoldMs: 60_000, onLost })).resolves.toBe(7);
  expect(onLost).not.toHaveBeenCalled();
});
