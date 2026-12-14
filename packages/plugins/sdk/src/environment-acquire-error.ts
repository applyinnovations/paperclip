import {
  ENVIRONMENT_ACQUIRE_ERROR_SCHEMA,
  ENVIRONMENT_CREATION_CLEANUP_SCHEMA,
  PluginEnvironmentAcquisitionError,
  PluginEnvironmentCreationCleanupError,
  environmentCreationCleanupErrorData,
  readEnvironmentAcquisitionDiagnostic,
} from "./environment-creation-cleanup.js";
import {
  providerErrorDiagnostic,
  sanitizeProviderErrorDiagnostic,
  type PluginEnvironmentResumeErrorDiagnostic,
} from "./environment-resume-error.js";

/** Closed reason enum for a sandbox that did not reach Ready before its acquire deadline. */
export const SANDBOX_NOT_READY_REASONS = [
  "admission_denied",
  "crash_loop",
  "image_pull",
  "unschedulable",
  "not_ready",
] as const;

export type SandboxNotReadyReason = (typeof SANDBOX_NOT_READY_REASONS)[number];

export interface PluginEnvironmentSandboxNotReadyDiagnostic {
  reason: SandboxNotReadyReason;
  detail?: string;
}

const SANDBOX_NOT_READY_REASON_SET: ReadonlySet<string> = new Set(SANDBOX_NOT_READY_REASONS);
const MAX_NOT_READY_DETAIL_CHARS = 240;

/**
 * Diagnostic evidence for a refused `environmentAcquireLease`: the provider's
 * HTTP status, a closed errno code, or a closed sandbox-not-ready reason with
 * a short bounded detail. It crosses the worker RPC boundary as structured
 * error data because a JSON-RPC error carries only a message and a numeric RPC
 * code. Arbitrary provider text and identifiers never cross. The host uses it
 * only to decide whether a bounded retry is worthwhile; ownership of any
 * provisional allocation stays with the creation-cleanup envelope.
 */
export interface PluginEnvironmentAcquireErrorDiagnostic extends PluginEnvironmentResumeErrorDiagnostic {
  reason?: SandboxNotReadyReason;
  detail?: string;
}

const SCHEMA = ENVIRONMENT_ACQUIRE_ERROR_SCHEMA;
const CLEANUP_SCHEMA = ENVIRONMENT_CREATION_CLEANUP_SCHEMA;

function field(value: unknown, key: string): unknown {
  try { return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined; }
  catch { return undefined; }
}

function sanitizeNotReadyDetail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_NOT_READY_DETAIL_CHARS
    ? `${cleaned.slice(0, MAX_NOT_READY_DETAIL_CHARS - 1).trimEnd()}…`
    : cleaned;
}

function sanitizeSandboxNotReadyDiagnostic(input: {
  reason?: unknown;
  detail?: unknown;
}): PluginEnvironmentSandboxNotReadyDiagnostic | null {
  if (typeof input.reason !== "string" || !SANDBOX_NOT_READY_REASON_SET.has(input.reason)) return null;
  const detail = sanitizeNotReadyDetail(input.detail);
  return {
    reason: input.reason as SandboxNotReadyReason,
    ...(detail !== undefined ? { detail } : {}),
  };
}

function sandboxNotReadyErrorDiagnostic(error: unknown): PluginEnvironmentSandboxNotReadyDiagnostic | null {
  for (let cause = error, depth = 0; cause && depth < 4; cause = field(cause, "cause"), depth++) {
    const raw = field(cause, "sandboxNotReady");
    const diagnostic = sanitizeSandboxNotReadyDiagnostic({
      reason: field(raw, "reason"),
      detail: field(raw, "detail"),
    });
    if (diagnostic) return diagnostic;
  }
  return null;
}

/**
 * Worker side: the RPC error data for a failed acquisition. A creation whose
 * cleanup could not be confirmed keeps its ownership envelope and adds the
 * status of the create call only, never of the compensating lookup or delete.
 */
export function environmentAcquireErrorData(error: unknown): unknown {
  const createError = error instanceof PluginEnvironmentCreationCleanupError ? error.errors[0] : error;
  const providerStatus = providerErrorDiagnostic(createError);
  const notReady = sandboxNotReadyErrorDiagnostic(createError);
  const providerDiagnostic: PluginEnvironmentAcquireErrorDiagnostic | null =
    providerStatus || notReady ? { ...(providerStatus ?? {}), ...(notReady ?? {}) } : null;
  const cleanup = environmentCreationCleanupErrorData(error, true);
  if (cleanup && typeof cleanup === "object") {
    return providerDiagnostic ? { ...cleanup, providerDiagnostic } : cleanup;
  }
  const acquisitionDiagnostic = error instanceof PluginEnvironmentAcquisitionError
    ? readEnvironmentAcquisitionDiagnostic(error) : null;
  if (!providerDiagnostic && !acquisitionDiagnostic) return undefined;
  return {
    schema: SCHEMA,
    ...(providerDiagnostic ? { providerDiagnostic } : {}),
    ...(acquisitionDiagnostic ? { acquisitionDiagnostic } : {}),
  };
}

/** Host side: read and re-validate the provider diagnostic from an RPC error. */
export function readEnvironmentAcquireErrorDiagnostic(error: unknown): PluginEnvironmentAcquireErrorDiagnostic | null {
  const data = field(error, "data");
  const schema = field(data, "schema");
  if (schema !== SCHEMA && schema !== CLEANUP_SCHEMA) return null;
  const diagnostic = field(data, "providerDiagnostic");
  const base = sanitizeProviderErrorDiagnostic({
    httpStatus: field(diagnostic, "httpStatus"),
    errorCode: field(diagnostic, "errorCode"),
  });
  const notReady = sanitizeSandboxNotReadyDiagnostic({
    reason: field(diagnostic, "reason"),
    detail: field(diagnostic, "detail"),
  });
  if (!base && !notReady) return null;
  return { ...(base ?? {}), ...(notReady ?? {}) };
}
