import { describe, expect, it } from "vitest";
import type { AiConnectionUsage, ProviderRateLimitSnapshot } from "@paperclipai/shared";
import { PROVIDER_RATE_LIMITS_SCHEMA } from "@paperclipai/shared";
import { subscriptionUsageFromSnapshot } from "./ai-connection-usage.js";
import {
  createAiUsageStore,
  normalizeCompanySlug,
  sanitizeOpaqueAccountId,
  unifiedAccountToLastGood,
  unifiedAccountToPassiveUsage,
} from "./ai-usage-store.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function runSnapshot(input: {
  provider: "anthropic" | "openai" | "google";
  observedAt: string;
  windows: Array<{ id: string; label: string; usedPercent: number | null; resetsAt?: string | null }>;
}): ProviderRateLimitSnapshot {
  return {
    schema: PROVIDER_RATE_LIMITS_SCHEMA,
    provider: input.provider,
    observedAt: input.observedAt,
    credits: null,
    limitReached: null,
    windows: input.windows.map((w) => ({
      id: w.id,
      label: w.label,
      shortLabel: w.id,
      windowMinutes: w.id === "five_hour" ? 300 : 10080,
      usedPercent: w.usedPercent,
      resetsAt: w.resetsAt ?? null,
      status: "allowed",
    })),
  };
}

function checkUsage(input: Partial<AiConnectionUsage> & { status: AiConnectionUsage["status"]; checkedAt: string }): AiConnectionUsage {
  return {
    connectionId: "conn-1",
    grantId: "grant-1",
    provider: "anthropic",
    method: "subscription",
    source: "anthropic_oauth",
    planType: null,
    limits: [],
    overage: null,
    ...input,
  };
}

describe("ai-usage-store", () => {
  it("keeps the Codex plan on sparse runs without refreshing its age or rolling back an upgrade", () => {
    const start = Date.parse("2026-12-13T10:00:00Z");
    let now = start;
    const store = createAiUsageStore({ now: () => now });
    const key = { provider: "openai" as const, accountId: "conn", companySlug: "app" };
    const identity = { provider: key.provider, connectionId: key.accountId, grantId: "grant", method: "subscription" as const };
    const snapshot = (at: number, percent: number) => runSnapshot({
      provider: key.provider, observedAt: new Date(at).toISOString(),
      windows: [{ id: "codex.primary", label: "Primary", usedPercent: percent, resetsAt: new Date(start + HOUR).toISOString() }],
    });
    store.recordRunObservation({ ...key, snapshot: { ...snapshot(now, 12), planType: "plus" } });
    now += MINUTE;
    const upgraded = new Date(now).toISOString();
    store.recordCheckObservation({ ...key, usage: subscriptionUsageFromSnapshot(identity, {
      ...snapshot(now, 13), planType: "promax",
    }) });
    const upgradedState = store.getAccount("openai", "conn", "app")!;
    expect(upgradedState.windows[0]?.forecast.burnRatePercentPerHour1h).toBeNull();
    store.recordRunObservation({ ...key, snapshot: { ...snapshot(start, 12), planType: "plus" } });
    now += MINUTE;
    const current = store.recordRunObservation({ ...key, snapshot: snapshot(now, 14) });
    expect(current).toMatchObject({ planType: "promax", planObservedAt: upgraded });
    expect(current.windows[0]?.forecast.burnRatePercentPerHour1h).toBe(60);
    expect(unifiedAccountToPassiveUsage(identity, current)?.planType).toBe("promax");
    expect(unifiedAccountToLastGood(current)?.planType).toBe("promax");
    now = start + 31 * MINUTE + 1;
    const sparse = store.recordRunObservation({ ...key, snapshot: snapshot(now, 16) });
    expect(unifiedAccountToPassiveUsage(identity, sparse)).toMatchObject({ planType: null, limits: [{ usedPercent: 16 }] });
  });

  it("does not revive an unknown tier on replay or take plan metadata from failed checks", () => {
    const now = Date.parse("2026-12-13T10:00:00Z");
    const store = createAiUsageStore({ now: () => now });
    const key = { provider: "openai" as const, accountId: "conn", companySlug: "app" };
    const record = (offset: number, planType: string) => store.recordRunObservation({ ...key, snapshot: {
      ...runSnapshot({ provider: key.provider, observedAt: new Date(now + offset).toISOString(), windows: [] }),
      planType,
    } });
    record(-2 * MINUTE, "plus");
    expect(store.recordCheckObservation({ ...key, usage: checkUsage({
      status: "error", checkedAt: new Date(now - MINUTE).toISOString(), planType: "pro",
    }) })?.planType).toBe("plus");
    expect(record(MINUTE, "pro").planType).toBe("plus");
    expect(record(0, "tenant_identifier").planType).toBeNull();
    expect(record(-MINUTE, "plus").planType).toBeNull();
    expect(JSON.stringify(store.checkpoint())).not.toContain("tenant_identifier");
  });

  it("does not refresh retained values or forecast a stale or unbounded window", () => {
    const now = Date.parse("2026-12-13T10:00:00Z");
    const store = createAiUsageStore({ now: () => now });
    const snapshot = runSnapshot({
      provider: "anthropic", observedAt: new Date(now).toISOString(),
      windows: [{ id: "weekly", label: "Weekly", usedPercent: 100 }, { id: "daily", label: "Daily", usedPercent: 4 }],
    });
    const old = new Date(now - HOUR).toISOString();
    snapshot.windows[0]!.observedAt = old;
    const input = { provider: "anthropic" as const, accountId: "conn", companySlug: "app", snapshot };
    store.recordRunObservation(input);
    const { windows } = store.recordRunObservation(input);
    expect(windows[0]).toMatchObject({ status: "stale", observedAt: old, forecast: { projectedRunoutAt: null } });
    expect(windows[1]).toMatchObject({ status: "ok", forecast: { projectedUsedPercentAtReset: null, headroomPercent: null } });
  });

  it("never leaks email addresses in opaque accountId", () => {
    const email = "alice.engineer@example.com";
    const sanitized = sanitizeOpaqueAccountId(email);
    expect(sanitized).toMatch(/^acct_[0-9a-f]{16}$/);
    expect(sanitized).not.toContain("@");
    expect(sanitized).not.toContain("alice");
    expect(sanitized).toBe(sanitizeOpaqueAccountId("ALICE.ENGINEER@example.com"));
    expect(sanitizeOpaqueAccountId("conn-uuid-1234")).toBe("conn-uuid-1234");
    expect(normalizeCompanySlug({ issuePrefix: "APP", name: "Acme Corp" })).toBe("app");
  });

  it("merges check and run feeds with newest-observation-wins semantics", () => {
    const t0 = Date.parse("2026-12-13T00:00:00Z");
    let clock = t0 + 10 * MINUTE;
    const store = createAiUsageStore({ now: () => clock });

    // Run report at t0 + 5m: five_hour = 40%
    store.recordRunObservation({
      provider: "anthropic",
      accountId: "conn-anth-1",
      companySlug: "app",
      snapshot: runSnapshot({
        provider: "anthropic",
        observedAt: new Date(t0 + 5 * MINUTE).toISOString(),
        windows: [{ id: "five_hour", label: "5 hour limit", usedPercent: 40, resetsAt: new Date(t0 + 4 * HOUR).toISOString() }],
      }),
    });

    // Older check at t0 + 2m: five_hour = 30% -> must NOT overwrite newer run report!
    store.recordCheckObservation({
      provider: "anthropic",
      accountId: "conn-anth-1",
      companySlug: "app",
      usage: checkUsage({
        status: "ok",
        checkedAt: new Date(t0 + 2 * MINUTE).toISOString(),
        limits: [{
          id: "five_hour", label: "5 hour limit", scope: null, windowDurationSeconds: 18000,
          resetsAt: new Date(t0 + 4 * HOUR).toISOString(), usedPercent: 30, remainingPercent: 70,
          used: null, limit: null, remaining: null, unit: "percent", limitReached: false, allowed: null,
        }],
      }),
    });

    let summary = store.getAccount("anthropic", "conn-anth-1", "app")!;
    expect(summary.windows[0]).toMatchObject({ windowId: "five_hour", usedPercent: 40, source: "run", status: "ok" });

    // Newer check at t0 + 8m: five_hour = 52% -> wins!
    store.recordCheckObservation({
      provider: "anthropic",
      accountId: "conn-anth-1",
      companySlug: "app",
      usage: checkUsage({
        status: "ok",
        checkedAt: new Date(t0 + 8 * MINUTE).toISOString(),
        limits: [{
          id: "five_hour", label: "5 hour limit", scope: null, windowDurationSeconds: 18000,
          resetsAt: new Date(t0 + 4 * HOUR).toISOString(), usedPercent: 52, remainingPercent: 48,
          used: null, limit: null, remaining: null, unit: "percent", limitReached: false, allowed: null,
        }],
      }),
    });

    summary = store.getAccount("anthropic", "conn-anth-1", "app")!;
    expect(summary.windows[0]).toMatchObject({ windowId: "five_hour", usedPercent: 52, source: "check", status: "ok" });
  });

  it("preserves fresh Anthropic run-observed windows when on-demand check returns 403 permission_denied", () => {
    const t0 = Date.parse("2026-12-13T00:00:00Z");
    const store = createAiUsageStore({ now: () => t0 + 5 * MINUTE });

    store.recordRunObservation({
      provider: "anthropic",
      accountId: "conn-claude",
      companySlug: "app",
      snapshot: runSnapshot({
        provider: "anthropic",
        observedAt: new Date(t0 + 2 * MINUTE).toISOString(),
        windows: [
          { id: "five_hour", label: "5 hour limit", usedPercent: 61, resetsAt: new Date(t0 + 3 * HOUR).toISOString() },
          { id: "seven_day", label: "Weekly limit", usedPercent: 28, resetsAt: new Date(t0 + 48 * HOUR).toISOString() },
        ],
      }),
    });

    const summary = store.recordCheckObservation({
      provider: "anthropic",
      accountId: "conn-claude",
      companySlug: "app",
      usage: checkUsage({
        status: "unavailable",
        errorCode: "permission_denied",
        checkedAt: new Date(t0 + 4 * MINUTE).toISOString(),
      }),
    })!;

    expect(summary.status).toBe("ok");
    expect(summary.lastCheckFailed).toBe(true);
    expect(summary.checkFailureCount).toBe(1);
    expect(summary.windows).toHaveLength(2);
    expect(summary.windows.find((w) => w.windowId === "five_hour")).toMatchObject({ usedPercent: 61, source: "run", status: "ok" });
    expect(summary.windows.find((w) => w.windowId === "seven_day")).toMatchObject({ usedPercent: 28, source: "run", status: "ok" });

    const lastGood = unifiedAccountToLastGood(summary);
    expect(lastGood).toBeDefined();
    expect(lastGood?.source).toBe("runner_rate_limits");
    expect(lastGood?.limits).toHaveLength(2);
  });

  it("reports unavailable (never 0%) when a provider check fails with no prior observations", () => {
    const t0 = Date.parse("2026-12-13T00:00:00Z");
    const store = createAiUsageStore({ now: () => t0 });

    const summary = store.recordCheckObservation({
      provider: "google",
      accountId: "conn-google",
      companySlug: "app",
      usage: checkUsage({
        provider: "google",
        status: "error",
        errorCode: "invalid_response",
        checkedAt: new Date(t0).toISOString(),
      }),
    })!;

    expect(summary.status).toBe("unavailable");
    expect(summary.unavailableReason).toBe("invalid_response");
    expect(summary.lastCheckFailed).toBe(true);
    expect(summary.checkFailureCount).toBe(1);
    expect(summary.windows).toEqual([]);
  });

  it("computes 1h/6h burn rates, projected usage at reset, runout time, headroom, and resets history across window reset", () => {
    const t0 = Date.parse("2026-12-13T00:00:00Z");
    const resetAt = new Date(t0 + 5 * HOUR).toISOString();
    let clock = t0;
    const store = createAiUsageStore({ now: () => clock });

    const record = (offsetMs: number, usedPercent: number, nextResetAt = resetAt) => {
      clock = t0 + offsetMs;
      store.recordRunObservation({
        provider: "openai",
        accountId: "conn-codex",
        companySlug: "app",
        snapshot: runSnapshot({
          provider: "openai",
          observedAt: new Date(clock).toISOString(),
          windows: [{ id: "codex.primary_window", label: "Codex Primary", usedPercent, resetsAt: nextResetAt }],
        }),
      });
    };

    // 20%/hr steady burn: t=0h -> 10%, t=1h -> 30%, t=2h -> 50%
    // At t=2h (3h left until reset at t=5h):
    // - 1h burn rate = 20%/hr, 6h burn rate = 20%/hr
    // - projectedUsedPercentAtReset = 50 + 20 * 3 = 110%
    // - projectedRunoutAt = t0 + 2h + (50 / 20)h = t0 + 4.5h (before reset at t0 + 5h)
    // - headroomPercent = 0
    record(0, 10);
    record(1 * HOUR, 30);
    record(2 * HOUR, 50);

    let win = store.getAccount("openai", "conn-codex", "app")!.windows[0]!;
    expect(win.forecast.burnRatePercentPerHour1h).toBe(20);
    expect(win.forecast.burnRatePercentPerHour6h).toBe(20);
    expect(win.forecast.projectedUsedPercentAtReset).toBe(110);
    expect(win.forecast.projectedRunoutAt).toBe(new Date(t0 + 4.5 * HOUR).toISOString());
    expect(win.forecast.headroomPercent).toBe(0);

    // Window resets at t=5h with new resetAt at t=10h and usedPercent = 5%:
    // History must clear so burn rate is null (not negative or polluted by old window).
    const nextResetAt = new Date(t0 + 10 * HOUR).toISOString();
    record(5 * HOUR + 5 * MINUTE, 5, nextResetAt);
    win = store.getAccount("openai", "conn-codex", "app")!.windows[0]!;
    expect(win.forecast.burnRatePercentPerHour1h).toBeNull();
    expect(win.forecast.burnRatePercentPerHour6h).toBeNull();
    expect(win.forecast.projectedUsedPercentAtReset).toBeNull();
    expect(win.forecast.projectedRunoutAt).toBeNull();
    expect(win.forecast.headroomPercent).toBeNull(); // One sample cannot establish headroom at reset.

    // Slow burn in new window: +5% over 1h -> 5%/hr, 4h remaining -> projected 30% at reset, no runout before reset.
    record(6 * HOUR + 5 * MINUTE, 10, nextResetAt);
    win = store.getAccount("openai", "conn-codex", "app")!.windows[0]!;
    expect(win.forecast.burnRatePercentPerHour1h).toBe(5);
    expect(win.forecast.projectedUsedPercentAtReset).toBeCloseTo(29.6, 1);
    expect(win.forecast.projectedRunoutAt).toBeNull();
    expect(win.forecast.headroomPercent).toBeGreaterThan(69);
  });

  it("adapts passive Google and Anthropic run-reported windows for GET .../usage without active probing", () => {
    const t0 = Date.parse("2026-12-13T00:00:00Z");
    const store = createAiUsageStore({ now: () => t0 + 2 * MINUTE });
    const identity = { connectionId: "conn-google", grantId: "grant-g", provider: "google" as const, method: "subscription" as const };

    // Before any run telemetry arrives, adapter returns null (never 0%).
    expect(unifiedAccountToPassiveUsage(identity, store.getAccount("google", "conn-google", "app"))).toBeNull();

    // Passive runner telemetry populates Google windows.
    store.recordRunObservation({
      provider: "google",
      accountId: "conn-google",
      companySlug: "app",
      snapshot: runSnapshot({
        provider: "google",
        observedAt: new Date(t0 + MINUTE).toISOString(),
        windows: [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", usedPercent: 35, resetsAt: new Date(t0 + 4 * HOUR).toISOString() }],
      }),
    });

    const adapted = unifiedAccountToPassiveUsage(identity, store.getAccount("google", "conn-google", "app"));
    expect(adapted).toMatchObject({
      status: "ok",
      source: "runner_rate_limits",
      limits: [{ id: "gemini-2.5-pro", usedPercent: 35, remainingPercent: 65 }],
    });
  });

  it("merges the manual and runner names of each Codex window and leaves review quotas separate", () => {
    const t = Date.parse("2026-12-14T00:00:00Z");
    const store = createAiUsageStore({ now: () => t + 10 * MINUTE });
    const account = { companySlug: "one", provider: "openai" as const, accountId: "codex" };
    const resetsAt = new Date(t + 7 * 24 * HOUR).toISOString();
    const manual = (id: string) => ({ id, label: id, usedPercent: 2, resetsAt, scope: null, windowDurationSeconds: 604800,
      remainingPercent: 98, used: null, limit: null, remaining: null, unit: "percent", limitReached: false, allowed: true });
    store.recordCheckObservation({ ...account, usage: checkUsage({ status: "ok", checkedAt: new Date(t).toISOString(),
      limits: ["codex.primary_window", "codex.secondary_window", "code_review.primary_window"].map(manual) }) });
    const updated = store.recordRunObservation({ ...account, snapshot: runSnapshot({
      provider: "openai", observedAt: new Date(t + 10 * MINUTE).toISOString(),
      windows: ["codex.primary", "codex.secondary"].map(id => ({ id, label: id, usedPercent: 3, resetsAt })),
    }) });
    expect(updated.windows.map(w => [w.windowId, w.usedPercent, w.forecast.burnRatePercentPerHour1h])).toEqual([
      ["codex.primary", 3, 6], ["codex.secondary", 3, 6], ["code_review.primary_window", 2, null],
    ]);
  });
});
