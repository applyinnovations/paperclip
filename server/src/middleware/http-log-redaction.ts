import { isCredentialNamedKey } from "../credential-names.js";

export const HTTP_LOG_REDACT_PATHS = [
  "req.headers.authorization",
  'req.headers["x-paperclip-source-run-token"]',
  "res.headers.location",
  'req.headers["proxy-authorization"]',
  "req.headers.cookie",
  // "set-cookie" is normally a response header; keep the request-side
  // path as defensive coverage in case a proxy forwards it inbound.
  'req.headers["set-cookie"]',
  'res.headers["set-cookie"]',
  // Credential- and session-paired headers with no debugging value.
  'req.headers["x-csrf-token"]',
  'req.headers["x-xsrf-token"]',
  'req.headers["x-api-key"]',
  // The local board page's operator token grants board access.
  'req.headers["x-paperclip-local-operator"]',
  // Cloud proxy credentials and signed assertions authorize tenant access.
  'req.headers["x-paperclip-cloud-tenant-token"]',
  'req.headers["x-paperclip-cloud-tenant-stack-token"]',
  'req.headers["x-paperclip-cloud-session-id"]',
  'req.headers["x-paperclip-cloud-runtime-identity"]',
  'req.headers["x-paperclip-cloud-control"]',
  'req.headers["x-paperclip-cloud-inspection"]',
  // Runtime GitHub capabilities authorize credential acquisition for a live run.
  'req.headers["x-paperclip-github-capability"]',
  'req.headers["x-paperclip-runner-scope-token"]',
  'req.headers["x-paperclip-tool-gateway-token"]',
  'req.headers["x-paperclip-claim-token"]',
  // Telegram's optional webhook verification header is a reusable bearer
  // secret sent on every provider callback.
  'req.headers["x-telegram-bot-api-secret-token"]',
  // The structured failure logger adds a sanitized request-body copy under
  // `reqBody`. Keep the standard connector credential envelope covered again
  // at the final serialization boundary in case a future custom serializer
  // bypasses the recursive redactor.
  "reqBody.credentials",
  // The app-connect/reconnect body groups every provider credential under
  // `credentialValues`: a map of provider config paths
  // (`credentials.authorization`, `headers.X-Api-Key`) to the secret string for
  // each. The key names are chosen by the caller, so no fixed list of leaf
  // names can cover them. Redact the whole envelope instead.
  "reqBody.credentialValues",
  "reqBody.browserCode",
  "reqBody.redirectUrl",
  "errorContext.details.credentials",
] as const;

export const REDACTED_HEADER_VALUE = "[Redacted]";

export function isCredentialHeaderName(name: string): boolean {
  return isCredentialNamedKey(name);
}

export function redactCredentialHeaders(
  headers: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      value !== undefined && isCredentialHeaderName(name) ? REDACTED_HEADER_VALUE : value,
    ]),
  );
}

export const RUN_ID_HEADER = "x-paperclip-run-id";

// Canonical 8-4-4-4-12 hex: the form heartbeat_runs.id (a Postgres uuid) accepts.
const RUN_ID_HEADER_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isCanonicalRunIdHeader(value: string): boolean {
  return RUN_ID_HEADER_PATTERN.test(value);
}

/**
 * The HTTP logger runs before auth rejects a malformed run id, so the raw
 * header would otherwise reach the request log. A canonical run id is kept
 * for correlation; anything else (free text, paths, repeats) is replaced.
 * Returns the input untouched when there is nothing to change, and never
 * mutates the live request headers.
 */
export function sanitizeRunIdHeaderForLog<T>(headers: T): T {
  if (!headers || typeof headers !== "object") return headers;
  const value = (headers as Record<string, unknown>)[RUN_ID_HEADER];
  if (value === undefined) return headers;
  const trimmed = typeof value === "string" ? value.trim() : null;
  if (trimmed === "" || (trimmed !== null && isCanonicalRunIdHeader(trimmed))) return headers;
  return { ...headers, [RUN_ID_HEADER]: "[INVALID]" };
}
