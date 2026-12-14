import { afterEach, describe, expect, it, vi } from "vitest";
import { probeAiAccountIdentity } from "./ai-account-identity.js";

const codex = { provider: "openai", method: "subscription" } as const;
afterEach(() => { vi.useRealTimers(); });

describe("authorized client identity", () => {
  it("shows only the client email, with no assumptions about workspace membership", async () => {
    const read = vi.fn().mockResolvedValue({ email: "user@example.test", id: "private", workspace: "other" });
    const result = await probeAiAccountIdentity(codex, { readSubscriptionIdentity: read });
    expect(result).toMatchObject({ status: "available", accountLabel: "user@example.test", organizationLabel: null });
    expect(JSON.stringify(result)).not.toMatch(/private|other/);
    expect(read).toHaveBeenCalledOnce();
  });

  it.each([null, {}, { email: "not an email" }, { email: "a@example.test\nsecret" }])("keeps invalid or missing account details unavailable", async data => {
    const result = await probeAiAccountIdentity(codex, { readSubscriptionIdentity: vi.fn().mockResolvedValue(data) });
    expect(result).toMatchObject({ status: "unavailable", accountLabel: null, organizationLabel: null });
  });

  it("never asks a provider for API keys, Claude, Google or unsupported sign-ins", async () => {
    const read = vi.fn();
    for (const metadata of [{ provider: "anthropic", method: "subscription" }, { provider: "google", method: "subscription" },
      { provider: "openai", method: "api_key" }] as const) {
      expect(await probeAiAccountIdentity(metadata, { readSubscriptionIdentity: read })).toMatchObject({ errorCode: "unsupported" });
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("does not expose a client failure or fall back to the server login", async () => {
    const result = await probeAiAccountIdentity(codex, { readSubscriptionIdentity: vi.fn().mockRejectedValue(new Error("private data")) });
    expect(result).toMatchObject({ status: "unavailable", accountLabel: null });
    expect(JSON.stringify(result)).not.toContain("private data");
    expect(await probeAiAccountIdentity(codex, null)).toMatchObject({ status: "unavailable" });
  });
});
