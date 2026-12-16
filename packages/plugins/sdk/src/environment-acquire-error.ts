import {
  ENVIRONMENT_ACQUIRE_ERROR_SCHEMA,
  ENVIRONMENT_CREATION_CLEANUP_SCHEMA,
  PluginEnvironmentAcquisitionError,
  PluginEnvironmentCreationCleanupError,
  environmentCreationCleanupErrorData,
  isEnvironmentCapacityWaitReason,
  readEnvironmentAcquisitionDiagnostic,
} from "./environment-creation-cleanup.js";
import {
  providerErrorDiagnostic,
  sanitizeProviderErrorDiagnostic,
  type PluginEnvironmentResumeErrorDiagnostic,
} from "./environment-resume-error.js";

/** Structured capacity-wait evidence for an acquisition still queued for provider capacity. */
export interface PluginEnvironmentCapacityWaitDiagnostic {
  providerState: "queued";
  waitReason?: string;
}

/**
 * Diagnostic evidence for a refused `environmentAcquireLease`: the provider's
 * HTTP status, a closed errno code, or structured capacity-wait state (`queued`
 * plus a closed `^[a-z_]{1,40}$` `waitReason`). It crosses the worker RPC
 * boundary as structured error data because a JSON-RPC error carries only a
 * message and a numeric RPC code. Provider text and identifiers never cross.
 * The host uses it only to decide whether a bounded retry or capacity wait is
 * worthwhile; ownership of any provisional allocation stays with the
 * creation-cleanup envelope.
 */
export interface PluginEnvironmentAcquireErrorDiagnostic extends PluginEnvironmentResumeErrorDiagnostic {
  providerState?: "queued";
  waitReason?: string;
}

const SCHEMA = ENVIRONMENT_ACQUIRE_ERROR_SCHEMA;
const CLEANUP_SCHEMA = ENVIRONMENT_CREATION_CLEANUP_SCHEMA;

function field(value: unknown, key: string): unknown {
  try { return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined; }
  catch { return undefined; }
}

function ownValue(value: unknown, key: string): unknown {
  try {
    return value && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
  } catch { return undefined; }
}

function sanitizeCapacityWaitDiagnostic(input: {
  providerState?: unknown;
  waitReason?: unknown;
}): PluginEnvironmentCapacityWaitDiagnostic | null {
  if (input.providerState !== "queued") return null;
  const waitReason = isEnvironmentCapacityWaitReason(input.waitReason) ? input.waitReason : undefined;
  return {
    providerState: "queued",
    ...(waitReason !== undefined ? { waitReason } : {}),
  };
}

function capacityWaitErrorDiagnostic(error: unknown): PluginEnvironmentCapacityWaitDiagnostic | null {
  for (let cause = error, depth = 0; cause && depth < 4; cause = field(cause, "cause"), depth++) {
    const raw = ownValue(cause, "capacityWait");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rawReason = ownValue(raw, "waitReason") ?? ownValue(raw, "reason");
    if (isEnvironmentCapacityWaitReason(rawReason)) {
      return { providerState: "queued", waitReason: rawReason };
    }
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
  const capacityWait = capacityWaitErrorDiagnostic(createError);
  const providerDiagnostic: PluginEnvironmentAcquireErrorDiagnostic | null =
    providerStatus || capacityWait ? { ...(providerStatus ?? {}), ...(capacityWait ?? {}) } : null;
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
  const capacityWait = sanitizeCapacityWaitDiagnostic({
    providerState: ownValue(diagnostic, "providerState"),
    waitReason: ownValue(diagnostic, "waitReason"),
  });
  if (!base && !capacityWait) return null;
  return { ...(base ?? {}), ...(capacityWait ?? {}) };
}
