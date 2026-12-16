import { afterEach, expect, it, vi } from "vitest";
import { registerSubscriptionReader } from "./runner-subscription-reads.js";
import { startActiveSubscriptionUsage } from "./active-subscription-usage.js";

const companyId = "aaaa0000-0000-4000-8000-000000000001";
const connectionId = "bbbb0000-0000-4000-8000-000000000002";
const grantId = "cccc0000-0000-4000-8000-000000000003";
const binding = { companyId, provider: "openai" as const, accountIdentity: grantId + ":owner:secret:1" };
const setting = ["openai", companyId, connectionId, grantId].join(":");
const minute = 60_000;
const client = { readSubscriptionQuota: async () => null };
afterEach(() => vi.useRealTimers());

it("never schedules discovery scans, wildcard scopes or unapproved clients", async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => null);
  const release = registerSubscriptionReader(binding, client);
  try {
    for (const input of [undefined, "*", "true", setting + ",*", setting.replace("openai", "google"), setting.replace(grantId, companyId)]) {
      const worker = startActiveSubscriptionUsage(input, read);
      await vi.advanceTimersByTimeAsync(60 * minute);
      expect(read).not.toHaveBeenCalled();
      expect(worker.nextWakeAt()).toBeNull();
      await worker.stop();
    }
  } finally { release(); }
});

it("coalesces live readers, remembers deadlines through churn and sleeps on final release", async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => ({ status: "ok" as const, checkedAt: new Date().toISOString() }));
  const first = registerSubscriptionReader(binding, client);
  const worker = startActiveSubscriptionUsage(setting, read);
  const second = registerSubscriptionReader({ ...binding }, client);
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(1);
    first(); second();
    expect(worker.nextWakeAt()).toBeNull();
    const third = registerSubscriptionReader(binding, client);
    try {
      await vi.advanceTimersByTimeAsync(14 * minute);
      expect(read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2 * minute);
      expect(read).toHaveBeenCalledTimes(2);
    } finally { third(); }
    expect(worker.nextWakeAt()).toBeNull();
  } finally { first(); second(); await worker.stop(); }
});

it("honors backoff and stops on denied access even when a new session arrives", async () => {
  vi.useFakeTimers();
  const read = vi.fn()
    .mockResolvedValueOnce({ status: "unavailable", retryAt: new Date(Date.now() + 47 * minute).toISOString(), errorCode: "rate_limited" })
    .mockResolvedValue({ status: "unavailable", errorCode: "authentication_required" });
  const worker = startActiveSubscriptionUsage(setting, read);
  const release = registerSubscriptionReader(binding, client);
  try {
    await vi.advanceTimersByTimeAsync(46 * minute);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(minute);
    expect(read).toHaveBeenCalledTimes(2);
    release();
    const again = registerSubscriptionReader(binding, client);
    await vi.advanceTimersByTimeAsync(60 * minute);
    expect(read).toHaveBeenCalledTimes(2);
    again();
    const refreshed = registerSubscriptionReader({ ...binding, accountIdentity: grantId + ":owner:new:2" }, client);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(3);
    refreshed();
  } finally { release(); await worker.stop(); }
});

it("invalidates an in-flight check on final release, including a re-open of the same session", async () => {
  vi.useFakeTimers();
  const checks: Array<() => boolean> = [];
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => { finish = resolve; });
  const worker = startActiveSubscriptionUsage(setting, async (target) => {
    checks.push(target.active);
    await blocked;
    return { status: "ok", checkedAt: new Date().toISOString() };
  });
  const release = registerSubscriptionReader(binding, client);
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(checks[0]!()).toBe(true);
    release();
    const again = registerSubscriptionReader(binding, client);
    try {
      expect(checks[0]!()).toBe(false);
      finish();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(checks[1]!()).toBe(true);
    } finally { again(); }
    expect(worker.nextWakeAt()).toBeNull();
  } finally { release(); finish(); await worker.stop(); }
});
