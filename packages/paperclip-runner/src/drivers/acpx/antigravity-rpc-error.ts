import { providerFailureMessage } from "../provider-failure.js";

type RpcRecord = Record<string, unknown>;

const AUTH_FAILURE = [
  /\b(?:authentication_error|authentication_failed|oauth_org_not_allowed|unauthenticated|invalid_grant|invalid_credentials)\b/i,
  /\b(?:(?:http|status(?:[_ ]?code)?)[\s:=]+401|401\s+unauthorized)\b/i,
  /\b(?:authentication required|not (?:authenticated|signed in|logged in)|(?:sign[- ]in|login) required|re-?authenticate)\b/i,
  /\b(?:token expired|expired token|invalid (?:oauth |access |refresh )?token|credentials (?:expired|invalid|missing|revoked|rejected))\b/i,
  /\boauth2?\b[^.\n]{0,80}\b(?:revoked|expired|invalid|rejected)\b/i,
];

function authText(value: unknown): boolean {
  return typeof value === "string" && AUTH_FAILURE.some(pattern => pattern.test(value));
}

// agy also uses ACP's authentication-required code for ordinary startup failures.
// Inspect only error fields, never arbitrary request content echoed by the provider.
function authData(value: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (Array.isArray(value)) return value.some(item => authData(item, depth + 1));
  if (!value || typeof value !== "object") return authText(value);
  const data = value as RpcRecord;
  return data.authRequired === true || (Array.isArray(data.authMethods) && data.authMethods.length > 0)
    || [data.status, data.statusCode, data.httpStatus, depth > 0 ? data.code : undefined].some(v => v === 401 || v === "401")
    || [data.message, data.reason, data.status, data.errorKind, data.errorType, data.type, data.code].some(authText)
    || authData(data.error, depth + 1) || authData(data.details, depth + 1);
}

export function isAntigravityAuthRpcError(error: RpcRecord): boolean {
  return authText(error.message) || authData(error.data);
}

export function antigravityRpcText(text: string, environment: NodeJS.ProcessEnv): string {
  const redacted = text
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+\/=-]+/gi, "$1 [REDACTED]")
    .replace(/(?:ya29\.|1\/\/)[A-Za-z0-9._~+\/-]+|AIza[0-9A-Za-z_-]{16,}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/(["']?\b(?:(?:access|refresh|id)[_-]?token|client[_-]?secret|api[_-]?key|authorization|token|secret|password)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}&]+)/gi, "$1[REDACTED]");
  return providerFailureMessage(redacted, environment);
}

// Summarize known fields only. Provider data can also contain prompts, headers
// and credentials. Redact each string before bounding or JSON escaping it.
const DETAIL_FIELDS = ["status", "statusCode", "httpStatus", "code", "reason", "errorKind", "errorType",
  "type", "message", "authRequired", "error", "details"];

function summarize(value: unknown, environment: NodeJS.ProcessEnv, depth = 0): unknown {
  if (depth > 4) return "...";
  if (typeof value === "string") return antigravityRpcText(value, environment).slice(0, 500);
  if (Array.isArray(value)) return value.slice(0, 4).map(item => summarize(item, environment, depth + 1));
  if (!value || typeof value !== "object") return value;
  const data = value as RpcRecord;
  const summary: RpcRecord = {};
  if (Array.isArray(data.authMethods)) summary.authMethods = data.authMethods.length;
  for (const field of DETAIL_FIELDS) {
    if (field in data) summary[field] = summarize(data[field], environment, depth + 1);
  }
  return summary;
}

export function antigravityRpcDiagnostic(method: string, error: RpcRecord, environment: NodeJS.ProcessEnv): string {
  const code = typeof error.code === "number" ? error.code : "unknown";
  const message = typeof error.message === "string" ? antigravityRpcText(error.message, environment) : "provider error";
  const data = error.data === undefined ? "" : " data=" + JSON.stringify(summarize(error.data, environment)).slice(0, 1000);
  return `${antigravityRpcText(method, environment).slice(0, 100)} failed (RPC ${code}): ${message.slice(0, 1000)}${data}`;
}
