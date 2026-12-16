import { supportsAiConnectionUsage, type AiConnectionMetadata } from "@paperclipai/shared";
import { probeAiConnectionUsage } from "./ai-connection-usage.js";

/**
 * Host-side credential validity checks used before a shared AI grant is
 * revoked (APP-5366). Separate from usage probing: a provider without a usage
 * endpoint can still be checked here, and a provider that cannot be checked
 * returns `unsupported` so the caller falls back to multi-run corroboration.
 *
 * Every request goes to a fixed HTTPS origin, refuses redirects, has a 15s
 * deadline and spends no model tokens. Results carry closed, non-secret codes
 * only: never a provider response body, header or credential.
 */
export type AiCredentialValidityStatus = "valid" | "rejected" | "transient_error" | "unsupported";
export type AiCredentialVerificationMode = "usage_probe" | "oauth_probe" | "api_key_probe" | "corroboration";
export type AiCredentialValidityReason =
  | "provider_ok"
  | "http_401"
  | "oauth_invalid_grant"
  | "oauth_invalid_client"
  | "api_key_invalid"
  | "http_403_non_revoking"
  | "rate_limited"
  | "provider_unavailable"
  | "unexpected_response"
  | "network_error"
  | "timeout"
  | "credential_unavailable"
  | "unsupported"
  | "missing_client_secret";

export interface AiCredentialValidityResult {
  status: AiCredentialValidityStatus;
  verificationMode: AiCredentialVerificationMode;
  reason: AiCredentialValidityReason;
  /**
   * Google may return a replacement refresh token. The caller must persist it
   * under the credential mutation lock; it is never logged.
   */
  rotatedCredential?: string;
}

export const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 64 * 1024;

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : {};
const text = (value: unknown): string | null => typeof value === "string" && value.trim().length > 0 ? value : null;

function result(status: AiCredentialValidityStatus, verificationMode: AiCredentialVerificationMode, reason: AiCredentialValidityReason): AiCredentialValidityResult {
  return { status, verificationMode, reason };
}

function failureReason(error: unknown): AiCredentialValidityReason {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error";
}

/** Bounded JSON read. Returns {} for unparseable or oversized bodies. */
async function readJson(response: Response): Promise<ObjectValue> {
  const reader = response.body?.getReader();
  if (!reader) return {};
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) { await reader.cancel().catch(() => undefined); return {}; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return object(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
  catch { return {}; }
}

async function discard(response: Response) {
  await response.body?.cancel().catch(() => undefined);
}

function nonRevokingStatus(status: number): AiCredentialValidityReason {
  return status === 403 ? "http_403_non_revoking"
    : status === 429 ? "rate_limited"
      : status >= 500 ? "provider_unavailable" : "unexpected_response";
}

type ApiKeyProbe = {
  url: string;
  headers: (key: string) => Record<string, string>;
  /** Extra rejection rule for providers that report invalid keys as 400. */
  rejects400?: (body: ObjectValue) => boolean;
};

const API_KEY_PROBES: Partial<Record<AiConnectionMetadata["provider"], ApiKeyProbe>> = {
  anthropic: {
    url: "https://api.anthropic.com/v1/models?limit=1",
    headers: key => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
  },
  openai: {
    url: "https://api.openai.com/v1/models",
    headers: key => ({ Authorization: `Bearer ${key}` }),
  },
  // Header, never a query parameter, so the key cannot reach access logs.
  google: {
    url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1",
    headers: key => ({ "x-goog-api-key": key }),
    rejects400: body => {
      const error = object(body.error);
      const details = Array.isArray(error.details) ? error.details : [];
      return details.some(detail => object(detail).reason === "API_KEY_INVALID");
    },
  },
  // Copilot and fine-grained tokens may legitimately get 403 here: only 401 revokes.
  github: {
    url: "https://api.github.com/user",
    headers: key => ({ Authorization: `Bearer ${key}`, Accept: "application/vnd.github+json", "User-Agent": "paperclip" }),
  },
  xai: {
    url: "https://api.x.ai/v1/models",
    headers: key => ({ Authorization: `Bearer ${key}` }),
  },
};

async function probeApiKey(probe: ApiKeyProbe, key: string, request: typeof fetch): Promise<AiCredentialValidityResult> {
  let response: Response;
  try {
    response = await request(probe.url, {
      method: "GET", headers: { Accept: "application/json", ...probe.headers(key) },
      redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return result("transient_error", "api_key_probe", failureReason(error));
  }
  if (response.ok) { await discard(response); return result("valid", "api_key_probe", "provider_ok"); }
  if (response.status === 401) { await discard(response); return result("rejected", "api_key_probe", "http_401"); }
  if (response.status === 400 && probe.rejects400) {
    const body = await readJson(response).catch(() => ({}));
    return probe.rejects400(body)
      ? result("rejected", "api_key_probe", "api_key_invalid")
      : result("transient_error", "api_key_probe", "unexpected_response");
  }
  await discard(response);
  return result("transient_error", "api_key_probe", nonRevokingStatus(response.status));
}

/**
 * Exchange the saved Google refresh token at Google's fixed token endpoint.
 * Only an explicit OAuth rejection counts as revoked. Consumer `agy` sign-ins
 * have no client secret and cannot be checked here; they use corroboration.
 */
async function probeGoogleOAuth(credential: string, request: typeof fetch): Promise<AiCredentialValidityResult> {
  let parsed: ObjectValue;
  try { parsed = object(JSON.parse(credential)); }
  catch { return result("unsupported", "corroboration", "unsupported"); }
  const clientId = text(parsed.client_id);
  const refreshToken = text(parsed.refresh_token);
  const clientSecret = text(parsed.client_secret);
  if (!clientId || !refreshToken || parsed.token_uri !== GOOGLE_OAUTH_TOKEN_URL) {
    return result("unsupported", "corroboration", "unsupported");
  }
  if (!clientSecret) return result("unsupported", "corroboration", "missing_client_secret");
  let response: Response;
  try {
    response = await request(GOOGLE_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret }).toString(),
      redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return result("transient_error", "oauth_probe", failureReason(error));
  }
  if (response.status === 200) {
    let body: ObjectValue;
    try { body = await readJson(response); }
    catch (error) { return result("transient_error", "oauth_probe", failureReason(error)); }
    if (!text(body.access_token)) return result("transient_error", "oauth_probe", "unexpected_response");
    const rotated = text(body.refresh_token);
    return rotated && rotated !== refreshToken
      ? { ...result("valid", "oauth_probe", "provider_ok"), rotatedCredential: JSON.stringify({ ...parsed, refresh_token: rotated }) }
      : result("valid", "oauth_probe", "provider_ok");
  }
  if (response.status === 400 || response.status === 401) {
    const body = await readJson(response).catch(() => ({}) as ObjectValue);
    if (body.error === "invalid_grant") return result("rejected", "oauth_probe", "oauth_invalid_grant");
    if (body.error === "invalid_client") return result("rejected", "oauth_probe", "oauth_invalid_client");
    return response.status === 401
      ? result("rejected", "oauth_probe", "http_401")
      : result("transient_error", "oauth_probe", "unexpected_response");
  }
  await discard(response);
  return result("transient_error", "oauth_probe", nonRevokingStatus(response.status));
}

/**
 * Check whether the provider still accepts a saved AI credential.
 * `readCredential` is called only for methods that need the secret.
 */
export async function verifyAiCredentialValidity(
  metadata: AiConnectionMetadata,
  readCredential: () => Promise<string>,
  options: { request?: typeof fetch } = {},
): Promise<AiCredentialValidityResult> {
  const request = options.request ?? fetch;
  const { provider, method, routing } = metadata;
  // A routed or gateway connection may point anywhere. Never call its URL.
  // Routed OpenRouter keys only ever reach OpenRouter's fixed origin.
  if (routing && !(provider === "openrouter" && routing.kind === "openrouter")) {
    return result("unsupported", "corroboration", "unsupported");
  }
  const google = provider === "google" && method === "subscription";
  const apiKeyProbe = method === "api_key" && !routing ? API_KEY_PROBES[provider] : undefined;
  // OpenAI and Anthropic subscriptions are passive-only: Paperclip never
  // replays their bearer or consumes their refresh token to check them.
  const usageProbe = !google && !apiKeyProbe && supportsAiConnectionUsage(provider, method)
    && !(method === "subscription" && (provider === "openai" || provider === "anthropic"));
  if (!google && !apiKeyProbe && !usageProbe) return result("unsupported", "corroboration", "unsupported");
  let credential: string;
  try { credential = await readCredential(); }
  catch { return result("transient_error", google ? "oauth_probe" : apiKeyProbe ? "api_key_probe" : "usage_probe", "credential_unavailable"); }
  if (google) return probeGoogleOAuth(credential, request);
  if (apiKeyProbe) {
    // An empty or structured (for example service-account JSON) value is not
    // a bare API key this endpoint can check.
    if (!credential.trim() || credential.trim().startsWith("{")) return result("unsupported", "corroboration", "unsupported");
    return probeApiKey(apiKeyProbe, credential.trim(), request);
  }
  const usage = await probeAiConnectionUsage(metadata, credential, { request });
  if (usage.status === "ok") return result("valid", "usage_probe", "provider_ok");
  switch (usage.errorCode) {
    case "authentication_required": return result("rejected", "usage_probe", "http_401");
    case "permission_denied": return result("transient_error", "usage_probe", "http_403_non_revoking");
    case "rate_limited": return result("transient_error", "usage_probe", "rate_limited");
    case "invalid_response": return result("transient_error", "usage_probe", "unexpected_response");
    case "unsupported": case "passive_telemetry_only": return result("unsupported", "corroboration", "unsupported");
    default: return result("transient_error", "usage_probe", "provider_unavailable");
  }
}
