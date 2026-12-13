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
  it("exports all 7 exact metric names and labels, omits unavailable used_percent, and never leaks emails", async () => {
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

    // All 7 exact metric names must be declared.
    for (const metricName of AI_USAGE_METRIC_NAMES) {
      expect(text).toContain(`# HELP ${metricName} `);
      expect(text).toContain(`# TYPE ${metricName} `);
    }

    // Verify exact labels and values for the hashed OpenAI account.
    const openaiAccount = store.listAccounts({ provider: "openai" })[0]!;
    expect(openaiAccount.accountId).toMatch(/^acct_[0-9a-f]{16}$/);
    const openaiWinLabels = `provider="openai",account_id="${openaiAccount.accountId}",company_slug="app",window_id="codex.primary_window"`;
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
});
