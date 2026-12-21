import { describe, expect, it, vi } from "vitest";
import { probeAiConnectionUsage, probeAiConnectionUsageDetailed } from "./ai-connection-usage.js";

function fixture(body: unknown, status = 200) {
  return vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body), { status }));
}

describe("connection usage probes", () => {
  it.each(["google", "anthropic", "openai"] as const)(
    "disables active HTTP probing for %s subscriptions (passive telemetry only, never 0%%)",
    async (provider) => {
      const request = fixture({});
      const result = await probeAiConnectionUsage({ provider, method: "subscription" }, "token", { request });
      expect(result).toMatchObject({
        status: "unavailable",
        errorCode: "passive_telemetry_only",
        limits: [],
        overage: null,
      });
      expect(request).not.toHaveBeenCalled();
    },
  );

  const grokAuth = JSON.stringify({ "https://auth.x.ai::00000000-0000-4000-8000-000000000001": { key: "grok-selected-secret", refresh_token: "never-exchange" } });
  it("uses Grok subscription billing and keeps plan credits separate from on-demand credits", async () => {
    const request = fixture({ onDemandEnabled: true, config: {
      creditUsagePercent: 35.5, currentPeriod: { start: "2026-10-01T00:00:00Z", end: "2026-10-08T00:00:00Z" },
      onDemandCap: { val: 200 }, onDemandUsed: { val: 150 }, prepaidBalance: { val: 100 },
    } });
    const result = await probeAiConnectionUsage({ provider: "xai", method: "subscription" }, grokAuth, { request });
    expect(result.status).toBe("ok");
    expect(result.limits[0]).toMatchObject({ usedPercent: 35.5, limit: null, windowDurationSeconds: 604800, unit: "cents" });
    expect(result.limits[1]).toMatchObject({ scope: "overage", usedPercent: 75 });
    expect(result.overage).toMatchObject({ enabled: true, available: null, remaining: 50, balance: 100 });
    expect(request).toHaveBeenCalledWith("https://cli-chat-proxy.grok.com/v1/billing?format=credits", expect.objectContaining({
      headers: expect.objectContaining({ Authorization: "Bearer grok-selected-secret", "x-xai-token-auth": "xai-grok-cli" }),
    }));
  });
  it("preserves the live Grok shape's omitted included usage instead of assuming zero", async () => {
    const result = await probeAiConnectionUsage({ provider: "xai", method: "subscription" }, grokAuth, {
      request: fixture({ config: {
        currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-10-01T00:00:00Z", end: "2026-10-08T00:00:00Z" },
        isUnifiedBillingUser: true, onDemandCap: { val: 0 }, onDemandUsed: { val: 0 }, prepaidBalance: { val: 0 },
      } }),
    });
    expect(result.status).toBe("ok");
    expect(result.limits[0]).toMatchObject({ usedPercent: null, used: null, limit: null, limitReached: null, allowed: null, windowDurationSeconds: 604800 });
    expect(result.overage).toMatchObject({ enabled: null, available: false, balance: 0, unit: "cents" });
  });

  it("uses Grok's legacy used field, proto3 zero messages, and remote settings without conflating prepaid balance", async () => {
    const result = await probeAiConnectionUsage({ provider: "xai", method: "subscription" }, grokAuth, {
      request: fixture({ on_demand_enabled: true, subscription_tier: "SuperGrok", config: {
        monthlyLimit: { val: 2000 }, used: { val: 500 }, onDemandCap: {}, onDemandUsed: {}, prepaidBalance: { val: 100 },
        billingPeriodStart: "2026-10-01T00:00:00Z", billingPeriodEnd: "2026-11-01T00:00:00Z",
      } }),
    });
    expect(result.planType).toBe("SuperGrok");
    expect(result.limits[0]).toMatchObject({ used: 500, limit: 2000, usedPercent: 25, remaining: 1500, unit: "cents" });
    expect(result.overage).toMatchObject({ enabled: true, used: 0, limit: 0, remaining: 0, balance: 100, available: null });
  });
  it("does not infer Grok cadence or zero usage from just a reset timestamp", async () => {
    const result = await probeAiConnectionUsage({ provider: "xai", method: "subscription" }, grokAuth, {
      request: fixture({ config: { currentPeriod: { end: "2026-10-08T00:00:00Z" } } }),
    });
    expect(result).toMatchObject({ status: "error", errorCode: "invalid_response", limits: [] });
  });

  it("reads OpenRouter's key cap without dividing all-time usage by a resettable cap", async () => {
    const result = await probeAiConnectionUsage({ provider: "openrouter", method: "api_key" }, "key", {
      request: fixture({ data: { limit: 10, limit_remaining: 2, usage: 500, limit_reset: "weekly",
        free_model_daily_requests: { used: 50, limit: 50, remaining: 0 },
      } }),
    });
    expect(result.limits[0]).toMatchObject({ used: 8, usedPercent: 80, limitReached: false, resetInterval: "weekly", windowDurationSeconds: 604800 });
    expect(result.limits[1]).toMatchObject({ scope: "free_models", limitReached: true });
    expect(result.overage).toBe(null);
    const unknown = await probeAiConnectionUsage({ provider: "openrouter", method: "api_key" }, "key", {
      request: fixture({ data: { limit: 10, usage: 500, limit_reset: "weekly" } }),
    });
    expect(unknown.limits[0]).toMatchObject({ used: null, usedPercent: null, remaining: null, limitReached: null });
  });

  it("preserves an overdrawn OpenRouter key cap and does not turn an uncapped key into available credits", async () => {
    const overdrawn = await probeAiConnectionUsage({ provider: "openrouter", method: "api_key" }, "key", {
      request: fixture({ data: { limit: 10, limit_remaining: -2, usage: 200 } }),
    });
    expect(overdrawn.limits[0]).toMatchObject({ used: 12, usedPercent: 120, remaining: -2, limitReached: true });
    const unlimited = await probeAiConnectionUsage({ provider: "openrouter", method: "api_key" }, "key", {
      request: fixture({ data: { limit: null, limit_remaining: null, usage: 20 } }),
    });
    expect(unlimited).toMatchObject({ status: "ok", overage: null, limits: [{ used: 20, limit: null, usedPercent: null, limitReached: null }] });
  });

  it("reads Boundless team credits and per-key budget on US and EU origins without inventing limits", async () => {
    const usRequest = fixture({
      object: "credits",
      currency: "usd",
      balance: 18.5,
      total_credits: 100,
      total_spent: 81.5,
      key: { spent: 12.25, limit: 25 },
      plan: { name: "Builder" },
    });
    const us = await probeAiConnectionUsage(
      { provider: "openai", method: "api_key", routing: { kind: "boundless", protocol: "chat", auth: "bearer", region: "us", models: [] } },
      "boundless-secret-key",
      { request: usRequest },
    );
    expect(us.status).toBe("ok");
    expect(us.source).toBe("boundless_credits");
    expect(us.planType).toBe("Builder");
    expect(us.limits).toHaveLength(2);
    expect(us.limits[0]).toMatchObject({ id: "key_credits", scope: "api_key", used: 12.25, limit: 25, remaining: 12.75, usedPercent: 49, limitReached: false, unit: "USD" });
    expect(us.limits[1]).toMatchObject({ id: "team_credits", scope: null, used: 81.5, limit: 100, remaining: 18.5, usedPercent: 81.5, limitReached: false, unit: "USD" });
    expect(us.overage).toMatchObject({ available: true, balance: 18.5, unit: "USD" });
    expect(usRequest).toHaveBeenCalledWith("https://api.inference.boundless.network/v1/credits", expect.objectContaining({
      headers: { Authorization: "Bearer boundless-secret-key" },
      redirect: "error",
    }));

    const euRequest = fixture({
      object: "credits",
      currency: "usd",
      balance: null,
      total_credits: null,
      total_spent: 42,
      key: { spent: 5, limit: null },
    });
    const eu = await probeAiConnectionUsage(
      { provider: "openai", method: "api_key", routing: { kind: "boundless", protocol: "chat", auth: "bearer", region: "eu", models: [] } },
      "boundless-eu-key",
      { request: euRequest },
    );
    expect(eu.status).toBe("ok");
    expect(eu.overage).toBe(null);
    expect(eu.limits[0]).toMatchObject({ id: "key_credits", used: 5, limit: null, limitReached: null });
    expect(eu.limits[1]).toMatchObject({ id: "team_credits", used: 42, limit: null, remaining: null, limitReached: null });
    expect(euRequest).toHaveBeenCalledWith("https://api.eu.inference.boundless.network/v1/credits", expect.objectContaining({
      headers: { Authorization: "Bearer boundless-eu-key" },
      redirect: "error",
    }));

    // Fixed seat plan + Team credits: balance combines plan.left + team credits, while team_credits reports total_credits - total_spent.
    const seatRequest = fixture({
      object: "credits",
      currency: "usd",
      balance: 80,
      total_credits: 100,
      total_spent: 80,
      key: { spent: 10, limit: null },
      plan: {
        name: "Pro",
        tier: 49,
        allowance: 100,
        used: 40,
        left: 60,
        percent: 40,
        overage: true,
        period_end: "2027-01-01T00:00:00.000Z",
        team_credits: 20,
      },
    });
    const seat = await probeAiConnectionUsage(
      { provider: "openai", method: "api_key", routing: { kind: "boundless", protocol: "chat", auth: "bearer", region: "us", models: [] } },
      "boundless-seat-key",
      { request: seatRequest },
    );
    expect(seat.status).toBe("ok");
    expect(seat.planType).toBe("Pro");
    expect(seat.limits.find((entry) => entry.id === "seat_plan")).toMatchObject({
      label: "Pro plan",
      used: 40,
      limit: 100,
      remaining: 60,
      usedPercent: 40,
      resetsAt: "2027-01-01T00:00:00.000Z",
      limitReached: false,
      unit: "USD",
    });
    expect(seat.limits.find((entry) => entry.id === "team_credits")).toMatchObject({
      used: 80,
      limit: 100,
      remaining: 20,
      limitReached: false,
      unit: "USD",
    });
    expect(seat.overage).toMatchObject({ enabled: true, available: true, balance: 80, unit: "USD" });
  });

  it.each(["openai", "anthropic", "xai", "google"] as const)("makes unsupported %s API probes explicit without a request", async provider => {
    const request = fixture({});
    expect(await probeAiConnectionUsage({ provider, method: "api_key" }, "key", { request })).toMatchObject({ status: "unsupported", limits: [], overage: null });
    expect(request).not.toHaveBeenCalled();
  });
  it.each([
    [401, "unavailable", "authentication_required"], [403, "unavailable", "permission_denied"],
    [429, "error", "rate_limited"], [503, "error", "provider_unavailable"],
  ])("does not misreport HTTP %s as exhausted subscription capacity", async (status, expected, code) => {
    const result = await probeAiConnectionUsageDetailed({ provider: "xai", method: "subscription" }, grokAuth, {
      request: fixture({ error: "echoed-credential-secret" }, status as number),
    });
    expect(result.httpStatus).toBe(status);
    expect(result.usage).not.toHaveProperty("httpStatus");
    expect(result.usage).toMatchObject({ status: expected, errorCode: code, limits: [], overage: null });
    expect(JSON.stringify(result)).not.toMatch(/echoed-credential-secret|grok-selected-secret|Authorization/);
  });
  it.each([
    { name: "TimeoutError", code: "ETIMEDOUT" },
    { name: "AbortError", code: "ABORT_ERR" },
    { name: "TypeError", code: "ECONNREFUSED" },
  ])("retains only safe network diagnostics for $name", async ({ name, code }) => {
    const error = Object.assign(new Error("Authorization: secret"), { name,
      ...(name === "TypeError" ? { cause: { code } } : { code }) });
    const request = vi.fn<typeof fetch>().mockRejectedValue(error);
    const result = await probeAiConnectionUsageDetailed({ provider: "openrouter", method: "api_key" }, "token", { request });
    expect(result).toMatchObject({ causeName: name, causeCode: code, usage: { errorCode: "provider_unavailable" } });
    expect(JSON.stringify(result)).not.toContain("Authorization: secret");
    expect(result.usage).not.toHaveProperty("causeCode");
  });
  it("discards arbitrary exception fields and malformed response text", async () => {
    const request = vi.fn<typeof fetch>()
      .mockRejectedValueOnce({ name: "owner@example.test", code: "SECRET", message: "Authorization: secret" })
      .mockResolvedValueOnce(new Response("echoed-credential-secret"));
    for (const errorCode of ["provider_unavailable", "invalid_response"]) {
      const result = await probeAiConnectionUsageDetailed({ provider: "openrouter", method: "api_key" }, "token", { request });
      expect(result.usage.errorCode).toBe(errorCode);
      expect(result.causeCode ?? null).toBeNull();
      expect(result.causeName ?? null).toBeNull();
      expect(JSON.stringify(result)).not.toMatch(/@|secret|Authorization/i);
    }
  });
  it.each([{}, [], { config: { creditUsagePercent: -1 } }, { config: { creditUsagePercent: "100" } }])("fails closed on missing or malformed limits: %j", async body => {
    expect(await probeAiConnectionUsage({ provider: "xai", method: "subscription" }, grokAuth, { request: fixture(body) })).toMatchObject({ status: "error", errorCode: "invalid_response" });
  });
  it("sanitizes network exceptions and refuses malformed credentials without a request", async () => {
    const request = vi.fn<typeof fetch>().mockRejectedValue(new Error("Authorization: secret"));
    expect(await probeAiConnectionUsage({ provider: "xai", method: "subscription" }, "not-json", { request })).toMatchObject({ status: "unavailable" });
    expect(request).not.toHaveBeenCalled();
    const result = await probeAiConnectionUsage({ provider: "xai", method: "subscription" }, grokAuth, { request });
    expect(result.status).toBe("error");
    expect(JSON.stringify(result)).not.toContain("Authorization: secret");
  });
  it("bounds provider response bytes", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(" ".repeat(256 * 1024 + 1)));
    expect(await probeAiConnectionUsage({ provider: "xai", method: "subscription" }, grokAuth, { request })).toMatchObject({ status: "error", errorCode: "invalid_response" });
  });
});
