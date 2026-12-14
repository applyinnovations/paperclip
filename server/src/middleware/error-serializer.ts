import { redactSensitive } from "./redact-sensitive.js";
import { redactSensitiveText } from "../redaction.js";

const MAX_ERROR_DEPTH = 8;
const REDACTED = "[REDACTED]";
const PG_SQLSTATE_RE = /^[0-9A-Z]{5}$/;
const DRIZZLE_MESSAGE_PARAMS_RE = /\r?\nparams:[\s\S]*$/i;
const DRIZZLE_STACK_PARAMS_WITH_FRAMES_RE = /^([\s\S]*?)\r?\nparams:[\s\S]*?(\r?\n[ \t]+at\b)/i;

const PG_SAFE_IDENTIFIER_FIELDS = [
  "code",
  "severity",
  "severity_local",
  "schema_name",
  "table_name",
  "column_name",
  "constraint_name",
  "routine",
  "file",
  "line",
  "position",
  "internal_position",
] as const;

const PG_PROSE_FIELDS = ["hint", "where"] as const;

const PG_MARKER_FIELDS = new Set<string>([
  ...PG_SAFE_IDENTIFIER_FIELDS,
  ...PG_PROSE_FIELDS,
  "detail",
  "data type_name",
  "data_type_name",
]);

const SKIPPED_EXTRA_KEYS = new Set<string>([
  "type",
  "name",
  "message",
  "stack",
  "cause",
  "errors",
  "aggregateErrors",
  "params",
  "parameters",
  "internal_query",
  "raw",
  "query",
  ...PG_MARKER_FIELDS,
]);

function isErrorLike(value: unknown): value is Error & Record<string, unknown> {
  return (
    value instanceof Error ||
    (typeof value === "object" &&
      value !== null &&
      typeof (value as { message?: unknown }).message === "string" &&
      typeof (value as { stack?: unknown }).stack === "string")
  );
}

function isDrizzleQueryError(err: Record<string, unknown>, type: string): boolean {
  return (
    type === "DrizzleQueryError" ||
    err.name === "DrizzleQueryError" ||
    (typeof err.query === "string" && Array.isArray(err.params))
  );
}

function isPostgresErrorObject(value: Record<string, unknown>, type?: string): boolean {
  if (type === "PostgresError" || value.name === "PostgresError") return true;
  const hasSqlState = typeof value.code === "string" && PG_SQLSTATE_RE.test(value.code);
  if (!hasSqlState) return false;
  for (const field of PG_MARKER_FIELDS) {
    if (field !== "code" && value[field] !== undefined) return true;
  }
  return false;
}

/**
 * Redacts raw row/key values from PostgreSQL `detail` strings while keeping
 * column names and failure structure intact (e.g.
 * `Key (email)=(alice@example.com) already exists.` ->
 * `Key (email)=([REDACTED]) already exists.`).
 */
export function sanitizePostgresDetail(detail: string): string {
  let out = "";
  let index = 0;

  while (index < detail.length) {
    const keyEqIndex = detail.indexOf("=(", index);
    const failingRowIndex = detail.indexOf("Failing row contains (", index);

    let nextKind: "key" | "row" | null = null;
    let nextIndex = -1;
    if (keyEqIndex >= 0 && (failingRowIndex < 0 || keyEqIndex < failingRowIndex)) {
      nextKind = "key";
      nextIndex = keyEqIndex;
    } else if (failingRowIndex >= 0) {
      nextKind = "row";
      nextIndex = failingRowIndex;
    }

    if (nextKind === null) {
      out += detail.slice(index);
      break;
    }

    if (nextKind === "row") {
      const prefix = "Failing row contains (";
      out += detail.slice(index, nextIndex) + prefix + REDACTED + ")";
      const closingParen = detail.lastIndexOf(")");
      if (closingParen > nextIndex + prefix.length - 1) {
        index = closingParen + 1;
      } else {
        index = detail.length;
      }
      continue;
    }

    // `Key (...)=` value tuple. Match balanced parentheses so nested parens
    // inside values do not leave trailing value fragments unredacted.
    out += detail.slice(index, nextIndex) + "=(" + REDACTED + ")";
    let cursor = nextIndex + 2;
    let depth = 1;
    while (cursor < detail.length && depth > 0) {
      const ch = detail[cursor];
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      cursor += 1;
    }
    index = cursor;
  }

  return redactSensitiveText(out);
}

function sanitizeDrizzleMessage(message: string): string {
  return redactSensitiveText(message.replace(DRIZZLE_MESSAGE_PARAMS_RE, ""));
}

function sanitizeDrizzleStack(stack: string): string {
  const withoutParams = DRIZZLE_STACK_PARAMS_WITH_FRAMES_RE.test(stack)
    ? stack.replace(DRIZZLE_STACK_PARAMS_WITH_FRAMES_RE, "$1$2")
    : stack.replace(DRIZZLE_MESSAGE_PARAMS_RE, "");
  return redactSensitiveText(withoutParams);
}

/**
 * Scrubs Drizzle's `Failed query: ...\nparams: ...` bound-parameter dump and
 * credential tokens from log error prose (e.g. pino-http's `msg` and
 * `errorContext.message`/`stack`).
 */
export function sanitizeLogErrorText(text: string): string {
  const withoutDrizzleParams = text.includes("Failed query:")
    ? sanitizeDrizzleStack(text)
    : text;
  return redactSensitiveText(withoutDrizzleParams);
}

export function sanitizeLogErrorContext(value: unknown): unknown {
  const redacted = redactSensitive(value);
  if (!redacted || typeof redacted !== "object" || Array.isArray(redacted)) {
    return typeof redacted === "string" ? sanitizeLogErrorText(redacted) : redacted;
  }
  const out = { ...(redacted as Record<string, unknown>) };
  if (typeof out.message === "string") {
    out.message = sanitizeLogErrorText(out.message);
  }
  if (typeof out.stack === "string") {
    out.stack = sanitizeLogErrorText(out.stack);
  }
  return out;
}

function copyPostgresFields(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
): void {
  for (const field of PG_SAFE_IDENTIFIER_FIELDS) {
    const value = source[field];
    if (typeof value === "string" && value.length > 0) {
      target[field] = value;
    }
  }
  const dataTypeName = source.data_type_name ?? source["data type_name"];
  if (typeof dataTypeName === "string" && dataTypeName.length > 0) {
    target.data_type_name = dataTypeName;
  }
  for (const field of PG_PROSE_FIELDS) {
    const value = source[field];
    if (typeof value === "string" && value.length > 0) {
      target[field] = redactSensitiveText(value);
    }
  }
  if (typeof source.detail === "string" && source.detail.length > 0) {
    target.detail = sanitizePostgresDetail(source.detail);
  }
}

function sanitizeExtraProperty(
  key: string,
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    return undefined;
  }
  if (isErrorLike(value)) {
    return serializeErrorNode(value, depth + 1, seen);
  }
  const redactedWrapper = redactSensitive({ [key]: value }) as Record<string, unknown> | undefined;
  if (!redactedWrapper || !(key in redactedWrapper)) return undefined;
  const redactedValue = redactedWrapper[key];
  if (typeof redactedValue === "string") {
    return redactSensitiveText(redactedValue);
  }
  return redactedValue;
}

function serializeCauseValue(
  cause: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (cause === undefined || cause === null) return undefined;
  if (depth > MAX_ERROR_DEPTH) return undefined;
  if (isErrorLike(cause)) {
    return serializeErrorNode(cause, depth, seen);
  }
  if (typeof cause === "object") {
    if (seen.has(cause)) return undefined;
    const record = cause as Record<string, unknown>;
    if (isPostgresErrorObject(record)) {
      seen.add(cause);
      const out: Record<string, unknown> = {};
      if (typeof record.name === "string" && record.name.length > 0) out.name = record.name;
      if (typeof record.message === "string") out.message = redactSensitiveText(record.message);
      copyPostgresFields(record, out);
      if (record.cause !== undefined) {
        const nested = serializeCauseValue(record.cause, depth + 1, seen);
        if (nested !== undefined) out.cause = nested;
      }
      return out;
    }
    return redactSensitive(record);
  }
  if (typeof cause === "string") return redactSensitiveText(cause);
  if (typeof cause === "number" || typeof cause === "boolean") return cause;
  return undefined;
}

function serializeErrorNode(
  err: Error & Record<string, unknown>,
  depth: number,
  seen: WeakSet<object>,
): Record<string, unknown> | undefined {
  if (depth > MAX_ERROR_DEPTH || seen.has(err)) return undefined;
  seen.add(err);

  const ctorName =
    typeof err.constructor === "function" && err.constructor.name && err.constructor.name !== "Object"
      ? err.constructor.name
      : undefined;
  const type = ctorName ?? (typeof err.name === "string" && err.name.length > 0 ? err.name : "Error");
  const drizzleError = isDrizzleQueryError(err, type);
  const postgresError = isPostgresErrorObject(err, type);

  const out: Record<string, unknown> = {
    type,
    message:
      typeof err.message === "string"
        ? drizzleError
          ? sanitizeDrizzleMessage(err.message)
          : redactSensitiveText(err.message)
        : "",
  };

  if (typeof err.name === "string" && err.name.length > 0 && err.name !== type) {
    out.name = err.name;
  }

  if (typeof err.stack === "string") {
    out.stack = drizzleError ? sanitizeDrizzleStack(err.stack) : redactSensitiveText(err.stack);
  }

  if (drizzleError) {
    if (typeof err.query === "string") {
      out.query = redactSensitiveText(err.query);
    }
    if (Array.isArray(err.params)) {
      out.paramCount = err.params.length;
    }
  } else if (postgresError) {
    copyPostgresFields(err, out);
  }

  if (Array.isArray(err.errors)) {
    out.aggregateErrors = err.errors
      .map((child) => serializeCauseValue(child, depth + 1, seen))
      .filter((entry) => entry !== undefined);
  }

  if (err.cause !== undefined) {
    const serializedCause = serializeCauseValue(err.cause, depth + 1, seen);
    if (serializedCause !== undefined) {
      out.cause = serializedCause;
    }
  }

  for (const key of Object.keys(err)) {
    if (SKIPPED_EXTRA_KEYS.has(key) || out[key] !== undefined) continue;
    const serialized = sanitizeExtraProperty(key, err[key], depth, seen);
    if (serialized !== undefined) {
      out[key] = serialized;
    }
  }

  // Preserve non-PG error `code` (e.g. Node `ERR_SQLITE_ERROR`, `ENOENT`) when
  // it was skipped by PG_MARKER_FIELDS on a non-PostgresError.
  if (
    !postgresError &&
    out.code === undefined &&
    ((typeof err.code === "string" && err.code.length > 0) || typeof err.code === "number")
  ) {
    out.code = err.code;
  }

  return out;
}

/**
 * Pino error serializer that preserves structured `cause` chains (including
 * `DrizzleQueryError.cause` PostgreSQL SQLSTATE/constraint metadata and errors
 * nested inside `AggregateError.aggregateErrors`) while stripping bound SQL
 * parameters and redacting credentials or raw PII from `detail`/prose fields.
 *
 * Also unwraps `pino-http`'s `wrapErrorSerializer` envelope (`{ raw }`) so
 * HTTP error logs retain the same structured cause metadata.
 */
export function serializeLogError(value: unknown): unknown {
  const unwrapped =
    value &&
    typeof value === "object" &&
    "raw" in value &&
    isErrorLike((value as { raw?: unknown }).raw)
      ? (value as { raw: Error & Record<string, unknown> }).raw
      : value;
  if (!isErrorLike(unwrapped)) return value;
  return serializeErrorNode(unwrapped, 0, new WeakSet()) ?? value;
}
