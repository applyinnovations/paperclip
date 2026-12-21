import { describe, expect, it } from "vitest";
import type { AiConnectionUsage, ProviderRateLimitSnapshot } from "@paperclipai/shared";
import { PROVIDER_RATE_LIMITS_SCHEMA } from "@paperclipai/shared";
import { createProcessMetricsRegistry } from "../process-metrics.js";
import { createAiUsageStore } from "./ai-usage-store.js";
import { AI_USAGE_METRIC_NAMES } from "./ai-usage-metrics.js";

const HOUR = 3_600_000;

function runSnapshot(
  provider: "anthropic" | "openai",
  observedAt: string,
  windows: Array<{ id: string; label: string; usedPercent: number | null; resetsAt: string | null }>,
): ProviderRateLimitSnapshot {
  return {
    schema: PROVIDER_RATE_LIMITS_SCHEMA,
    provider,
    observedAt,
    credits: null,
    limitReached: null,
    windows: windows.map((w) => ({
      id: w.id,
      label: w.label,
      shortLabel: w.id,
      windowMinutes: 300,
      usedPercent: w.usedPercent,
      resetsAt: w.resetsAt,
      status: "allowed",
    })),
  };
}

function checkResult(input: Partial<AiConnectionUsage> & { status: AiConnectionUsage["status"]; checkedAt: string }): AiConnectionUsage {
  return {
    connectionId: "conn-1",
    grantId: "grant-1",
    provider: "google",
    method: "subscription",
    source: "google_cloudcode_antigravity",
    planType: null,
    limits: [],
    overage: null,
    ...input,
  };
}

describe("AI usage Prometheus metrics on /metrics", () => {
  it("only labels fresh, allowlisted Codex plans and removes superseded series", async () => {
    let now = Date.parse("2026-12-13T00:00:00Z");
    const store = createAiUsageStore({ now: () => now });
    const registry = createProcessMetricsRegistry({ aiUsageStore: store });
    const name = "paperclip_ai_usage_plan_info";
    const record = (provider: "openai" | "anthropic", planType: string) =>
      store.recordRunObservation({ provider, accountId: "conn", companySlug: "one",
        snapshot: { ...runSnapshot(provider, new Date(now).toISOString(), []), planType } });
    record("anthropic", "pro");
    record("openai", "customer_1234");
    expect(await registry.metrics()).not.toContain(name + "{");
    expect(JSON.stringify(store.checkpoint())).not.toContain("customer_1234");
    record("openai", "plus");
    expect(await registry.metrics()).toContain(name + '{provider="openai",account_id="conn",company_slug="one",plan_type="plus"} 1');
    now += 60_000;
    record("openai", "pro");
    const text = await registry.metrics();
    expect(text).toContain('plan_type="pro"');
    expect(text).not.toContain('plan_type="plus"');
    expect(text).not.toContain("paperclip_ai_usage_used_percent{");
    now += 60_000;
    store.recordCheckObservation({ provider: "openai", accountId: "conn", companySlug: "one",
      usage: { status: "ok", checkedAt: new Date(now).toISOString(), planType: "promax", limits: [] } });
    const upgraded = await registry.metrics();
    expect(upgraded).toContain('plan_type="promax"');
    expect(upgraded).not.toContain('plan_type="pro"');
    now += HOUR;
    expect(await registry.metrics()).not.toContain(name + "{");
  });

  it("exports owner activity independently of quota and clears missing, expired or removed observations", async () => {
    let now = Date.parse("2026-12-13T00:00:00Z");
    const store = createAiUsageStore({ now: () => now });
    const account = { companySlug: "app", provider: "google" as const, accountId: "owner@example.com" };
    const registry = createProcessMetricsRegistry({ aiUsageStore: store });
    const name = "paperclip_ai_usage_last_activity_timestamp_seconds";
    const lastActivitySeconds = now / 1000 - 60;
    store.syncConnections([{ ...account, lastActivitySeconds }]);
    const text = await registry.metrics();
    const [{ accountId, lastObservedAt }] = store.listAccounts();
    expect(text).toContain(name + '{provider="google",account_id="' + accountId + '",company_slug="app"} ' + lastActivitySeconds);
    expect(text).not.toContain("owner@example.com");
    expect(lastObservedAt).toBeNull();
    expect(store.checkpoint()).toEqual([]);
    store.syncConnections([{ ...account, lastActivitySeconds }, { ...account, lastActivitySeconds }]);
    expect(await registry.metrics()).not.toContain(name + "{");
    store.syncConnections([{ ...account, lastActivitySeconds }]);
    store.syncConnections([account]);
    expect(await registry.metrics()).not.toContain(name + "{");
    store.syncConnections([{ ...account, lastActivitySeconds }]);
    now += 24 * HOUR;
    expect(await registry.metrics()).not.toContain(name + "{");
    store.syncConnections([{ ...account, lastActivitySeconds: now / 1000 }]);
    store.syncConnections([]);
    expect(await registry.metrics()).not.toContain(name + "{");
  });

  it("exports only explicit counts and disabled states, without synthetic percentages", async () => {
    const now = Date.parse("2026-12-13T00:00:00Z");
    const store = createAiUsageStore({ now: () => now });
    const snapshot = runSnapshot("openai", new Date(now).toISOString(), [
      { id: "count", label: "Count", usedPercent: null, resetsAt: null },
      { id: "disabled", label: "Disabled", usedPercent: 73, resetsAt: null },
    ]);
    snapshot.provider = "google";
    snapshot.windows[0]!.remainingAmount = 0;
    snapshot.windows[1]!.disabled = true;
    store.recordRunObservation({ provider: "google", companySlug: "app", accountId: "conn-1", snapshot });
    const text = await createProcessMetricsRegistry({ aiUsageStore: store }).metrics();
    expect(text).toMatch(/paperclip_ai_usage_remaining_amount\{[^}]*window_id="count"[^}]*\} 0/);
    expect(text).toMatch(/paperclip_ai_usage_window_disabled\{[^}]*window_id="disabled"[^}]*\} 1/);
    expect(text).not.toContain("paperclip_ai_usage_used_percent{");
  });

  it("exports the declared metric names and labels, omits unavailable used_percent, and never leaks emails", async () => {
    const t0 = Date.parse("2026-12-13T00:00:00Z");
    const resetAt = new Date(t0 + 4 * HOUR).toISOString();
    let clock = t0;
    const store = createAiUsageStore({ now: () => clock });

    // 1. Healthy account with burn rate (25%/hr): 20% at t0 -> 45% at t0+1h, resets at t0+4h (3h left).
    // Projected at reset = 45 + 25*3 = 120%. Projected runout = t0 + 1h + (55/25)h = t0 + 3.2h.
    // Deliberately pass an email as accountId to verify PII sanitization!
    const rawEmail = "secret-user@example.com";
    store.recordRunObservation({
      provider: "openai",
      accountId: rawEmail,
      companySlug: "APP",
      snapshot: runSnapshot("openai", new Date(t0).toISOString(), [
        { id: "codex.primary_window", label: "Codex Primary", usedPercent: 20, resetsAt: resetAt },
      ]),
    });
    clock = t0 + HOUR;
    store.recordRunObservation({
      provider: "openai",
      accountId: rawEmail,
      companySlug: "APP",
      snapshot: runSnapshot("openai", new Date(t0 + HOUR).toISOString(), [
        { id: "codex.primary_window", label: "Codex Primary", usedPercent: 45, resetsAt: resetAt },
      ]),
    });

    // 2. Healthy slow-burn account not projected to run out before reset -> projected_runout_timestamp_seconds = 0.
    store.recordRunObservation({
      provider: "anthropic",
      accountId: "conn-claude-1",
      companySlug: "app",
      snapshot: runSnapshot("anthropic", new Date(t0 + HOUR).toISOString(), [
        { id: "five_hour", label: "5 hour limit", usedPercent: 15, resetsAt: resetAt },
      ]),
    });

    // 3. Unavailable Google account (empty buckets / invalid_response) -> must NEVER emit used_percent = 0!
    store.recordCheckObservation({
      provider: "google",
      accountId: "conn-google-broken",
      companySlug: "app",
      usage: checkResult({
        provider: "google",
        status: "error",
        errorCode: "invalid_response",
        checkedAt: new Date(t0 + HOUR).toISOString(),
      }),
    });

    const registry = createProcessMetricsRegistry({ aiUsageStore: store });
    const text = await registry.metrics();

    // Never leak email anywhere in Prometheus output.
    expect(text).not.toContain("secret-user");
    expect(text).not.toContain("@example.com");

    // All exact metric names must be declared.
    for (const metricName of AI_USAGE_METRIC_NAMES) {
      expect(text).toContain(`# HELP ${metricName} `);
      expect(text).toContain(`# TYPE ${metricName} `);
    }

    // Verify exact labels and values for the hashed OpenAI account.
    const openaiAccount = store.listAccounts({ provider: "openai" })[0]!;
    expect(openaiAccount.accountId).toMatch(/^acct_[0-9a-f]{16}$/);
    const openaiWinLabels = `provider="openai",account_id="${openaiAccount.accountId}",company_slug="app",window_id="codex.primary"`;
    const openaiAcctLabels = `provider="openai",account_id="${openaiAccount.accountId}",company_slug="app"`;

    expect(text).toContain(`paperclip_ai_usage_used_percent{${openaiWinLabels}} 45`);
    expect(text).toContain(`paperclip_ai_usage_reset_timestamp_seconds{${openaiWinLabels}} ${(t0 + 4 * HOUR) / 1000}`);
    expect(text).toContain(`paperclip_ai_usage_last_observed_timestamp_seconds{${openaiAcctLabels}} ${(t0 + HOUR) / 1000}`);
    expect(text).toContain(`paperclip_ai_usage_check_failures_total{${openaiAcctLabels}} 0`);
    expect(text).toContain(`paperclip_ai_usage_check_failing{${openaiAcctLabels}} 0`);
    expect(text).toContain(`paperclip_ai_usage_projected_used_percent_at_reset{${openaiWinLabels}} 120`);
    expect(text).toContain(`paperclip_ai_usage_projected_runout_timestamp_seconds{${openaiWinLabels}} ${(t0 + 3.2 * HOUR) / 1000}`);

    // Slow-burn Anthropic account: projected runout is 0 (not projected to run out).
    const claudeWinLabels = `provider="anthropic",account_id="conn-claude-1",company_slug="app",window_id="five_hour"`;
    expect(text).toContain(`paperclip_ai_usage_used_percent{${claudeWinLabels}} 15`);
    expect(text).toContain(`paperclip_ai_usage_projected_runout_timestamp_seconds{${claudeWinLabels}} 0`);

    // Unavailable Google account: failing=1, failures=1, last_observed=0, and NO used_percent series!
    const googleAcctLabels = `provider="google",account_id="conn-google-broken",company_slug="app"`;
    expect(text).toContain(`paperclip_ai_usage_check_failing{${googleAcctLabels}} 1`);
    expect(text).toContain(`paperclip_ai_usage_check_failures_total{${googleAcctLabels}} 1`);
    expect(text).toContain(`paperclip_ai_usage_last_observed_timestamp_seconds{${googleAcctLabels}} 0`);
    expect(text).not.toMatch(/paperclip_ai_usage_used_percent\{[^}]*account_id="conn-google-broken"/);
  });

  it("distinguishes absent, partial, stale and rejected reports without fabricating a percentage", async () => {
    const now = Date.parse("2026-12-14T01:00:00Z");
    const store = createAiUsageStore({ now: () => now });
    const google = { provider: "google" as const, companySlug: "one", accountId: "waiting" };
    store.syncConnections([google]);
    store.recordRunObservation({ provider: "anthropic", companySlug: "one", accountId: "partial",
      snapshot: runSnapshot("anthropic", new Date(now).toISOString(),
        [{ id: "claude.seven_day", label: "7d", usedPercent: null, resetsAt: new Date(now + HOUR).toISOString() }]),
    });
    store.recordCheckObservation({ provider: "openai", companySlug: "one", accountId: "reconnect",
      usage: checkResult({ status: "unavailable", errorCode: "authentication_required", checkedAt: new Date(now).toISOString() }),
    });
    for (const age of [2 * HOUR, HOUR]) {
      store.recordRunObservation({ provider: "openai", companySlug: "one", accountId: "old",
        snapshot: runSnapshot("openai", new Date(now - age).toISOString(),
          [{ id: "codex.primary", label: "7d", usedPercent: age === HOUR ? 89 : 60, resetsAt: new Date(now + HOUR).toISOString() }]),
      });
    }
    const text = await createProcessMetricsRegistry({ aiUsageStore: store }).metrics();
    for (const [provider, id, status, failed] of [
      ["anthropic", "partial", 2, 0], ["google", "waiting", 3, 0],
      ["openai", "reconnect", 5, 1], ["openai", "old", 4, 0],
    ]) {
      const labels = `provider="${provider}",account_id="${id}",company_slug="one"`;
      expect(text).toContain(`paperclip_ai_usage_report_status{${labels}} ${status}`);
      expect(text).toContain(`paperclip_ai_usage_check_failing{${labels}} ${failed}`);
    }
    expect(text).not.toMatch(/paperclip_ai_usage_used_percent\{[^}]*account_id="(partial|waiting|reconnect)"/);
    expect(text).not.toMatch(/paperclip_ai_usage_projected_used_percent_at_reset\{[^}]*account_id="old"/);
    expect(text).toContain(`paperclip_ai_usage_window_observed_timestamp_seconds{provider="openai",account_id="old",company_slug="one",window_id="codex.primary"} ${(now-HOUR)/1000}`);
  });
});
