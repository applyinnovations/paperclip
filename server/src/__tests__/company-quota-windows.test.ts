import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { aiUsageStore } from "../services/ai-usage-store.js";
import { fetchCompanyQuotaWindows } from "../services/quota-windows.js";

const mocks = vi.hoisted(() => ({ accounts: vi.fn(), credential: vi.fn(), adapters: vi.fn() }));
vi.mock("../services/ai-connections.js", () => ({
  aiConnectionService: () => ({ quotaAccounts: mocks.accounts, credential: mocks.credential }),
}));
vi.mock("../adapters/registry.js", () => ({ listServerAdapters: mocks.adapters }));

const account = (provider: string, status = "connected") => ({
  connection: { id: "client", updatedAt: new Date(0) },
  grant: { id: "grant", updatedAt: new Date(0), credentialSecretRefs: [{ secretId: "secret" }] },
  summary: { provider, name: "client", status },
});
const db = (versionStatus = "current") => ({
  select: () => ({
    from: () => ({
      where: async () => [{ issuePrefix: "TEST" }],
      leftJoin: () => ({ leftJoin: () => ({
        where: async () => [{ id: "secret", versionStatus, latestVersion: 1, status: "active" }],
      }) }),
    }),
  }),
}) as unknown as Db;

describe("connected account quotas", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    aiUsageStore.clear();
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    aiUsageStore.clear();
    expect(mocks.credential).not.toHaveBeenCalled();
    expect(mocks.adapters).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
  it.each(["openai", "anthropic", "google"] as const)("shows only current observed %s windows, without a provider call", async provider => {
    const row = account(provider);
    mocks.accounts.mockResolvedValue([row]);
    const read = async () => (await fetchCompanyQuotaWindows(db(), "company", "user"))[0];
    expect(await read()).toMatchObject({ ok: false, errorFamily: "passive_telemetry_only", windows: [] });
    expect(mocks.accounts).toHaveBeenCalledWith("company", "user");
    const observedAt = new Date().toISOString();
    aiUsageStore.recordRunObservation({ provider, accountId: row.connection.id, companySlug: "test",
      snapshot: { schema: "paperclip.provider.rate_limits.v1", provider, observedAt, credits: null, limitReached: null,
        windows: [
          { id: "weekly", label: "Weekly", shortLabel: "7d", windowMinutes: 10080, usedPercent: 12, resetsAt: null, status: "allowed" },
          { id: "unknown", label: "Other", shortLabel: "Other", windowMinutes: null, usedPercent: null, resetsAt: null, status: "rejected" },
        ] } });
    expect(await read()).toMatchObject({ ok: true, provider, source: "runner_rate_limits", capturedAt: observedAt,
      windows: [{ label: "Weekly", usedPercent: 12, resetsAt: null, valueLabel: null, detail: null }] });
    row.grant.updatedAt = new Date(Date.now() + 1000);
    expect(await read()).toMatchObject({ ok: false, windows: [] });
  });

  it("keeps revoked and unconnected subscriptions unavailable", async () => {
    mocks.accounts.mockResolvedValue([account("openai", "revoked")]);
    expect(await fetchCompanyQuotaWindows(db(), "company", "user")).toMatchObject([{ errorFamily: "credentials_unavailable" }]);
    mocks.accounts.mockResolvedValue([account("openai")]);
    expect(await fetchCompanyQuotaWindows(db("disabled"), "company", "user")).toMatchObject([{ errorFamily: "credentials_unavailable" }]);
    mocks.accounts.mockResolvedValue([]);
    const empty = await fetchCompanyQuotaWindows(db(), "company", "user");
    expect(empty.map(row => row.provider)).toEqual(["anthropic", "openai", "google"]);
    expect(empty.every(row => row.errorFamily === "credentials_unavailable")).toBe(true);
  });
});
