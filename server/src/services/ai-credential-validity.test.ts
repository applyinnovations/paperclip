import { describe, expect, it, vi } from "vitest";
import type { AiConnectionMetadata } from "@paperclipai/shared";
import { GOOGLE_OAUTH_TOKEN_URL, verifyAiCredentialValidity } from "./ai-credential-validity.js";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const meta = (provider: AiConnectionMetadata["provider"], method: AiConnectionMetadata["method"], routing?: AiConnectionMetadata["routing"]) =>
  ({ provider, method, ...(routing ? { routing } : {}) }) as AiConnectionMetadata;
const googleCredential = (extra: Record<string, unknown> = {}) => JSON.stringify({
  client_id: "client.apps.googleusercontent.com", client_secret: "fixture-client-secret", refresh_token: "fixture-refresh",
  token_uri: GOOGLE_OAUTH_TOKEN_URL, scopes: [], ...extra,
});

function requestReturning(response: Response | Error) {
  return vi.fn<typeof fetch>(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
}

describe("verifyAiCredentialValidity", () => {
  const apiKeyCases = [
    { provider: "anthropic", url: "https://api.anthropic.com/v1/models?limit=1", header: ["x-api-key", "sk-fixture"] },
    { provider: "openai", url: "https://api.openai.com/v1/models", header: ["Authorization", "Bearer sk-fixture"] },
    { provider: "google", url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", header: ["x-goog-api-key", "sk-fixture"] },
    { provider: "github", url: "https://api.github.com/user", header: ["Authorization", "Bearer sk-fixture"] },
    { provider: "xai", url: "https://api.x.ai/v1/models", header: ["Authorization", "Bearer sk-fixture"] },
  ] as const;

  it.each(apiKeyCases)("checks $provider API keys at a fixed origin without following redirects", async ({ provider, url, header }) => {
    const request = requestReturning(json(200, { data: [] }));
    expect(await verifyAiCredentialValidity(meta(provider, "api_key"), async () => "sk-fixture", { request }))
      .toEqual({ status: "valid", verificationMode: "api_key_probe", reason: "provider_ok" });
    const [calledUrl, init] = request.mock.calls[0]!;
    expect(calledUrl).toBe(url);
    expect(init?.redirect).toBe("error");
    expect((init?.headers as Record<string, string>)[header[0]]).toBe(header[1]);
    expect(String(calledUrl)).not.toContain("sk-fixture");
  });

  it.each(apiKeyCases)("revokes $provider API keys only on 401", async ({ provider }) => {
    const check = (response: Response | Error) => verifyAiCredentialValidity(meta(provider, "api_key"), async () => "sk-fixture", { request: requestReturning(response) });
    expect(await check(json(401, { error: "secret provider detail sk-fixture" }))).toEqual({ status: "rejected", verificationMode: "api_key_probe", reason: "http_401" });
    expect(await check(json(403, {}))).toMatchObject({ status: "transient_error", reason: "http_403_non_revoking" });
    expect(await check(json(429, {}))).toMatchObject({ status: "transient_error", reason: "rate_limited" });
    expect(await check(json(503, {}))).toMatchObject({ status: "transient_error", reason: "provider_unavailable" });
    expect(await check(new TypeError("fetch failed"))).toMatchObject({ status: "transient_error", reason: "network_error" });
    expect(await check(Object.assign(new Error("timed out"), { name: "TimeoutError" }))).toMatchObject({ status: "transient_error", reason: "timeout" });
  });

  it("treats a Google API_KEY_INVALID 400 as a rejection and any other 400 as transient", async () => {
    const check = (body: unknown) => verifyAiCredentialValidity(meta("google", "api_key"), async () => "sk-fixture", { request: requestReturning(json(400, body)) });
    expect(await check({ error: { details: [{ reason: "API_KEY_INVALID" }] } })).toEqual({ status: "rejected", verificationMode: "api_key_probe", reason: "api_key_invalid" });
    expect(await check({ error: { details: [{ reason: "BAD_REQUEST" }] } })).toMatchObject({ status: "transient_error", reason: "unexpected_response" });
  });

  it("never calls routed, gateway or unknown endpoints and never reads their credential", async () => {
    const request = requestReturning(json(200, {}));
    const readCredential = vi.fn(async () => "sk-fixture");
    const gateway = { kind: "gateway", protocol: "responses", auth: "bearer", baseUrl: "https://gateway.example.test/v1", models: [{ id: "m" }] } as never;
    for (const metadata of [meta("openai", "api_key", gateway), meta("anthropic", "api_key", { kind: "bedrock" } as never), meta("github", "subscription"),
      meta("openai", "subscription"), meta("anthropic", "subscription"), meta("future" as never, "api_key")]) {
      expect(await verifyAiCredentialValidity(metadata, readCredential, { request }))
        .toEqual({ status: "unsupported", verificationMode: "corroboration", reason: "unsupported" });
    }
    expect(request).not.toHaveBeenCalled();
    expect(readCredential).not.toHaveBeenCalled();
  });

  it("refreshes a Google sign-in with a client secret and reports a rotated refresh token", async () => {
    const request = requestReturning(json(200, { access_token: "fixture-access", refresh_token: "fixture-refresh-2" }));
    const result = await verifyAiCredentialValidity(meta("google", "subscription"), async () => googleCredential(), { request });
    expect(result).toMatchObject({ status: "valid", verificationMode: "oauth_probe", reason: "provider_ok" });
    expect(JSON.parse(result.rotatedCredential!)).toMatchObject({ refresh_token: "fixture-refresh-2", client_secret: "fixture-client-secret" });
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe(GOOGLE_OAUTH_TOKEN_URL);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(new URLSearchParams(String(init?.body)).get("grant_type")).toBe("refresh_token");

    const unchanged = await verifyAiCredentialValidity(meta("google", "subscription"), async () => googleCredential(),
      { request: requestReturning(json(200, { access_token: "fixture-access", refresh_token: "fixture-refresh" })) });
    expect(unchanged.rotatedCredential).toBeUndefined();
  });

  it("revokes a Google sign-in only on an explicit OAuth rejection", async () => {
    const check = (response: Response | Error) => verifyAiCredentialValidity(meta("google", "subscription"), async () => googleCredential(), { request: requestReturning(response) });
    expect(await check(json(400, { error: "invalid_grant" }))).toEqual({ status: "rejected", verificationMode: "oauth_probe", reason: "oauth_invalid_grant" });
    expect(await check(json(401, { error: "invalid_client" }))).toEqual({ status: "rejected", verificationMode: "oauth_probe", reason: "oauth_invalid_client" });
    expect(await check(json(400, { error: "invalid_request" }))).toMatchObject({ status: "transient_error", reason: "unexpected_response" });
    expect(await check(json(200, { token_type: "Bearer" }))).toMatchObject({ status: "transient_error", reason: "unexpected_response" });
    expect(await check(new Response("not json", { status: 200 }))).toMatchObject({ status: "transient_error", reason: "unexpected_response" });
    expect(await check(json(429, {}))).toMatchObject({ status: "transient_error", reason: "rate_limited" });
    expect(await check(json(500, {}))).toMatchObject({ status: "transient_error", reason: "provider_unavailable" });
    expect(await check(new TypeError("fetch failed"))).toMatchObject({ status: "transient_error", reason: "network_error" });
  });

  it("leaves consumer Google sign-ins without a client secret to corroboration", async () => {
    const request = requestReturning(json(400, { error: "invalid_grant" }));
    const credential = googleCredential({ client_secret: undefined, auth_method: "consumer" });
    expect(await verifyAiCredentialValidity(meta("google", "subscription"), async () => credential, { request }))
      .toEqual({ status: "unsupported", verificationMode: "corroboration", reason: "missing_client_secret" });
    expect(request).not.toHaveBeenCalled();
  });

  it("maps usage probe results for usage-probed methods", async () => {
    const check = (response: Response) => verifyAiCredentialValidity(meta("openrouter", "api_key"), async () => "sk-fixture", { request: requestReturning(response) });
    expect(await check(json(200, { data: { limit: 10, limit_remaining: 5 } }))).toEqual({ status: "valid", verificationMode: "usage_probe", reason: "provider_ok" });
    expect(await check(json(401, {}))).toEqual({ status: "rejected", verificationMode: "usage_probe", reason: "http_401" });
    expect(await check(json(403, {}))).toMatchObject({ status: "transient_error", reason: "http_403_non_revoking" });
    expect(await check(json(502, {}))).toMatchObject({ status: "transient_error", reason: "provider_unavailable" });
  });

  it("does not treat an unreadable saved credential as a provider rejection", async () => {
    const request = requestReturning(json(401, {}));
    expect(await verifyAiCredentialValidity(meta("github", "api_key"), async () => { throw new Error("vault offline"); }, { request }))
      .toMatchObject({ status: "transient_error", reason: "credential_unavailable" });
    expect(request).not.toHaveBeenCalled();
  });
});
