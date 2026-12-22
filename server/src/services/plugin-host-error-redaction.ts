/**
 * Redaction and cause-chain formatting for plugin host handler errors
 * (APP-335, APP-4687).
 *
 * `dispatchWorkerRequest` logs a failed worker-to-host call and returns the
 * error to the worker. Handlers and the libraries they wrap can put their
 * arguments into that text: a credentialed URL from `http.fetch`, a header from
 * `new Headers()`, or bound values from drizzle's `Failed query: ... params:`.
 * Pino redaction only covers field paths, so the text is scrubbed here before it
 * reaches the logger, the JSON-RPC error, or anything that alerts on either.
 *
 * Database drivers wrapped by drizzle (`DrizzleQueryError`) carry the actual
 * failure (SQLSTATE, timeout, connection reset, pool exhaustion) on `err.cause`.
 * `formatPluginHostError` extracts a bounded, redacted `cause` chain so both the
 * host log line and the JSON-RPC error preserve the underlying driver failure
 * without leaking secrets or unbounded bound-parameter payloads.
 */

import { stripSecretBearingUrlParts } from "../middleware/redact-sensitive.js";
import { redactSensitiveText } from "../redaction.js";

const REDACTED = "[REDACTED]";
const MAX_CAUSE_DEPTH = 5;
const MAX_CAUSE_NAME_CHARS = 128;
const MAX_CAUSE_CODE_CHARS = 64;
const MAX_CAUSE_MESSAGE_CHARS = 512;
const MAX_CAUSE_SUMMARY_CHARS = 1024;

// An absolute URL inside prose: scheme, `://`, then everything up to
// whitespace or a quoting character.
const URL_IN_TEXT_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;

// drizzle-orm `DrizzleQueryError`: "Failed query: <sql>\nparams: <values>".
// The SQL is the plugin's own statement; the params are the values it bound.
// A bound text value can itself contain newlines, so everything from the
// `params:` line to the end of the message is redacted, not just that line.
const DRIZZLE_PARAMS_RE = /^(params:)[\s\S]*/m;

export interface PluginHostErrorCause {
  name?: string;
  code?: string;
  message?: string;
  cause?: PluginHostErrorCause;
}

export interface FormattedPluginHostError {
  message: string;
  cause?: PluginHostErrorCause;
}

export function redactPluginHostErrorMessage(message: string): string {
  const withoutUrlSecrets = message.replace(URL_IN_TEXT_RE, (url) => stripSecretBearingUrlParts(url));
  const withoutParams = withoutUrlSecrets.replace(DRIZZLE_PARAMS_RE, `$1 ${REDACTED}`);
  return redactSensitiveText(withoutParams);
}

function safeRead(obj: object, key: string): unknown {
  try {
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}…`;
}

function sanitizeCauseText(raw: string, maxChars: number): string | undefined {
  // Redact before truncating so secrets or drizzle `params:` past the cutoff
  // are still scrubbed rather than sliced mid-token.
  const redacted = redactPluginHostErrorMessage(raw).trim();
  if (!redacted) return undefined;
  return truncateText(redacted, maxChars);
}

function readCauseName(value: object): string | undefined {
  const rawName = safeRead(value, "name");
  let chosen = typeof rawName === "string" && rawName.trim() ? rawName.trim() : undefined;
  if (chosen === "Error") {
    const ctor = safeRead(value, "constructor");
    const ctorName = typeof ctor === "function" ? safeRead(ctor, "name") : undefined;
    if (typeof ctorName === "string" && ctorName.trim() && ctorName !== "Error" && ctorName !== "Object") {
      chosen = ctorName.trim();
    }
  }
  return chosen ? sanitizeCauseText(chosen, MAX_CAUSE_NAME_CHARS) : undefined;
}

function readCauseCode(value: object): string | undefined {
  const rawCode = safeRead(value, "code");
  const candidate = rawCode !== undefined && rawCode !== null && rawCode !== "" ? rawCode : safeRead(value, "errno");
  if (typeof candidate === "string" && candidate.trim()) {
    return sanitizeCauseText(candidate, MAX_CAUSE_CODE_CHARS);
  }
  if (typeof candidate === "number" && Number.isFinite(candidate)) {
    return sanitizeCauseText(String(candidate), MAX_CAUSE_CODE_CHARS);
  }
  return undefined;
}

function readCauseMessage(value: object): string | undefined {
  const rawMessage = safeRead(value, "message");
  if (typeof rawMessage !== "string") return undefined;
  return sanitizeCauseText(rawMessage, MAX_CAUSE_MESSAGE_CHARS);
}

export function extractPluginHostErrorCause(err: unknown): PluginHostErrorCause | undefined {
  if (typeof err !== "object" || err === null) return undefined;

  const seen = new Set<unknown>([err]);
  let current: unknown = safeRead(err, "cause");
  let root: PluginHostErrorCause | undefined;
  let tail: PluginHostErrorCause | undefined;

  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== undefined && current !== null; depth += 1) {
    if (typeof current === "object") {
      if (seen.has(current)) break;
      seen.add(current);

      const name = readCauseName(current);
      const code = readCauseCode(current);
      const message = readCauseMessage(current);
      if (name || code || message) {
        const node: PluginHostErrorCause = {
          ...(name ? { name } : {}),
          ...(code ? { code } : {}),
          ...(message ? { message } : {}),
        };
        if (!root) {
          root = node;
          tail = node;
        } else if (tail) {
          tail.cause = node;
          tail = node;
        }
      }
      current = safeRead(current, "cause");
      continue;
    }

    if (typeof current === "string" || typeof current === "number" || typeof current === "boolean") {
      const message = sanitizeCauseText(String(current), MAX_CAUSE_MESSAGE_CHARS);
      if (message) {
        const node: PluginHostErrorCause = { message };
        if (!root) {
          root = node;
        } else if (tail) {
          tail.cause = node;
        }
      }
    }
    break;
  }

  return root;
}

function formatCauseNode(node: PluginHostErrorCause): string {
  const header = node.name && node.code
    ? `${node.name} [${node.code}]`
    : node.name
      ? node.name
      : node.code
        ? `[${node.code}]`
        : "";
  const singleLineMessage = node.message ? node.message.replace(/\s*\r?\n\s*/g, " ") : undefined;
  if (header && singleLineMessage) return `${header}: ${singleLineMessage}`;
  return header || singleLineMessage || "";
}

function formatPluginHostErrorCauseSummary(cause: PluginHostErrorCause): string {
  const parts: string[] = [];
  let current: PluginHostErrorCause | undefined = cause;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current; depth += 1) {
    const formatted = formatCauseNode(current);
    if (formatted) parts.push(formatted);
    current = current.cause;
  }
  return truncateText(parts.join(" -> "), MAX_CAUSE_SUMMARY_CHARS);
}

export function formatPluginHostError(err: unknown): FormattedPluginHostError {
  const baseMessage = redactPluginHostErrorMessage(err instanceof Error ? err.message : String(err));
  const cause = extractPluginHostErrorCause(err);
  if (!cause) {
    return { message: baseMessage };
  }
  const summary = formatPluginHostErrorCauseSummary(cause);
  const message = summary
    ? baseMessage
      ? `${baseMessage} (cause: ${summary})`
      : `cause: ${summary}`
    : baseMessage;
  return { message, cause };
}
