/**
 * A run whose sandbox was lost: the pod it ran in was deleted, evicted,
 * preempted or replaced while the run used it. The sandbox provider reports it
 * with `SANDBOX_LOST_MARKER` in the failing command's stderr (or the thrown
 * error) and `metadata.sandboxLost` on the command result.
 *
 * This is not a failing command. A replacement pod that is still Pending is
 * waiting for capacity, so the run gets its own retry lane with many attempts
 * and long delays (modelled on `RUNNER_REVISION_MISMATCH_RETRY`) instead of
 * the two short transient retries.
 */

export const SANDBOX_LOST_CODE = "sandbox_lost";

/** Stable token the sandbox provider writes when the sandbox is gone. */
export const SANDBOX_LOST_MARKER = "[paperclip:sandbox_lost]";

export const SANDBOX_LOST_WAIT_RETRY_REASON = "sandbox_lost_wait";

export const SANDBOX_LOST_RETRY = {
  retryReason: SANDBOX_LOST_WAIT_RETRY_REASON, wakeReason: "sandbox_lost_retry", maxAttempts: 10, delayMs: 120_000,
} as const;

/**
 * Generic or downstream transport-loss adapter codes that a lost sandbox pod
 * can produce as a symptom. Any other non-empty code (typed retry holds such
 * as `sandbox_disk_full`, `native_run_payload_too_large`,
 * `provider_tool_definition_invalid`, auth/quota/config refusals, and
 * dedicated infrastructure owners such as `storage_unavailable` or
 * `kubernetes_api_unavailable`) is authoritative and must not be replaced by
 * `sandbox_lost`.
 */
const REPLACEABLE_ADAPTER_ERROR_CODES: ReadonlySet<string> = new Set([
  SANDBOX_LOST_CODE,
  "adapter_failed",
  "duplex_channel_lost",
  "acpx_handshake_transport_lost",
  "acpx_runtime_error",
  "acpx_turn_failed",
  "codex_harness_crash",
]);

function readSandboxLostMetadata(value: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 4 || value == null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const sandboxLost = record.sandboxLost;
  if (sandboxLost != null && typeof sandboxLost === "object" && !Array.isArray(sandboxLost)) {
    return sandboxLost as Record<string, unknown>;
  }
  for (const key of ["metadata", "errorMeta", "resultJson", "cause"]) {
    if (!(key in record)) continue;
    const nested = readSandboxLostMetadata(record[key], depth + 1);
    if (nested) return nested;
  }
  return null;
}

function carriesSandboxLost(value: unknown, depth: number): boolean {
  if (depth > 4 || value == null) return false;
  if (typeof value === "string") return value.includes(SANDBOX_LOST_MARKER);
  if (typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const sandboxLost = record.sandboxLost;
  if (sandboxLost != null && typeof sandboxLost === "object" && !Array.isArray(sandboxLost)) return true;
  if (value instanceof Error && carriesSandboxLost(value.message, depth + 1)) return true;
  return ["metadata", "errorMeta", "resultJson", "cause", "errorMessage", "message", "stderr"].some(key =>
    key in record && carriesSandboxLost(record[key], depth + 1));
}

/**
 * Whether any of the given failure texts, errors (with their causes) or
 * result objects carry the sandbox provider's loss signal.
 */
export function isSandboxLostFailure(...values: unknown[]): boolean {
  return values.some(value => carriesSandboxLost(value, 0));
}

/**
 * `SANDBOX_LOST_CODE` when any source carries the loss signal, otherwise
 * null. Thrown-error settlement calls this after authoritative terminal and
 * infrastructure owners so only generic failures are reclassified.
 */
export function sandboxLostErrorCode(...values: unknown[]): typeof SANDBOX_LOST_CODE | null {
  return isSandboxLostFailure(...values) ? SANDBOX_LOST_CODE : null;
}

type AdapterResultForSandboxLost = {
  exitCode?: number | null;
  errorCode?: string | null;
  errorFamily?: string | null;
  errorMessage?: string | null;
  errorMeta?: Record<string, unknown> | null;
  resultJson?: Record<string, unknown> | null;
  nativeFinalization?: unknown;
};

/**
 * Whether an adapter execution result carries a sandbox-loss signal that must
 * prevent `completeRun` from inferring success (for example when `exitCode` is
 * `null` with no `errorMessage` or `signal`). Structured provider metadata or
 * `errorCode === "sandbox_lost"` always counts; stderr marker text counts only
 * when the process did not exit cleanly with `exitCode === 0`.
 */
export function isAdapterResultSandboxLost(
  adapterResult: AdapterResultForSandboxLost,
  stderrExcerpt?: string | null,
): boolean {
  if (adapterResult.errorCode === SANDBOX_LOST_CODE) return true;
  if (readSandboxLostMetadata(adapterResult.errorMeta) || readSandboxLostMetadata(adapterResult.resultJson)) {
    return true;
  }
  if (isSandboxLostFailure(adapterResult.errorMessage)) return true;
  if (adapterResult.exitCode === 0) return false;
  return isSandboxLostFailure(adapterResult.errorMeta, adapterResult.resultJson, stderrExcerpt);
}

function readNonTransientErrorFamily(adapterResult: AdapterResultForSandboxLost): string | null {
  const topLevel = typeof adapterResult.errorFamily === "string" ? adapterResult.errorFamily.trim() : "";
  const fromResult = typeof adapterResult.resultJson?.errorFamily === "string"
    ? adapterResult.resultJson.errorFamily.trim()
    : "";
  const family = topLevel || fromResult || null;
  return family && family !== "transient_upstream" ? family : null;
}

/**
 * Resolve the persisted `errorCode` for a failed `completeRun` settlement.
 *
 * Authoritative outcomes always win even when the sandbox process wrapper
 * already projected `errorCode: "sandbox_lost"` onto `RunProcessResult` (which
 * adapters such as `codex-local` and `claude-local` forward ahead of their own
 * classification):
 * - A recorded responsible-user denial (`latestRun.errorCode`) wins over a
 *   projected or inferred `sandbox_lost`.
 * - An authoritative `nativeFinalization` keeps its own failure classification
 *   and never enters `sandbox_lost_wait`.
 * - A non-transient adapter `errorFamily` (for example `provider_quota`,
 *   `refresh_token_invalidated`, or `model_refusal`) wins over a projected or
 *   inferred `sandbox_lost`, falling back to `errorFamily` when a projected
 *   `sandbox_lost` masked the adapter's own `errorCode`.
 * - Any other non-replaceable typed hold or dedicated infrastructure code
 *   (`sandbox_disk_full`, `storage_unavailable`, etc.) is preserved verbatim.
 * - Otherwise, a sandbox-loss signal classifies the failure as `sandbox_lost`,
 *   replacing only missing, generic, or downstream transport-loss codes.
 */
export function resolveFailedAdapterResultErrorCode(
  adapterResult: AdapterResultForSandboxLost,
  stderrExcerpt?: string | null,
  recordedResponsibleUserDenialCode?: string | null,
): string {
  const incomingCode = adapterResult.errorCode && adapterResult.errorCode.trim().length > 0
    ? adapterResult.errorCode
    : null;
  const nonTransientErrorFamily = readNonTransientErrorFamily(adapterResult);

  if (recordedResponsibleUserDenialCode) {
    if (incomingCode && incomingCode !== SANDBOX_LOST_CODE) {
      return incomingCode;
    }
    return recordedResponsibleUserDenialCode;
  }

  if (adapterResult.nativeFinalization) {
    if (incomingCode && incomingCode !== SANDBOX_LOST_CODE) {
      return incomingCode;
    }
    return nonTransientErrorFamily ?? "adapter_failed";
  }

  if (nonTransientErrorFamily) {
    if (incomingCode === SANDBOX_LOST_CODE) {
      return nonTransientErrorFamily;
    }
    return incomingCode ?? "adapter_failed";
  }

  if (incomingCode && !REPLACEABLE_ADAPTER_ERROR_CODES.has(incomingCode)) {
    return incomingCode;
  }

  if (isAdapterResultSandboxLost(adapterResult, stderrExcerpt)) {
    return SANDBOX_LOST_CODE;
  }

  return incomingCode ?? "adapter_failed";
}

/**
 * Project structured `metadata.sandboxLost` from a sandbox provider execute
 * result onto the host `RunProcessResult` returned to adapters: sets
 * `errorCode: "sandbox_lost"` unless the provider already returned a
 * non-replaceable typed code, and emits the stable marker line when stderr
 * does not already include it so both `proc.errorCode` and stderr-only
 * adapters reach settlement with the loss signal intact.
 */
export function sandboxLostProcessResultEvidence(result: {
  errorCode?: string | null;
  stderr?: string | null;
  metadata?: Record<string, unknown> | null;
}): { errorCode: typeof SANDBOX_LOST_CODE; stderrNote: string } | null {
  const meta = readSandboxLostMetadata(result.metadata);
  if (!meta) return null;
  if (result.errorCode && !REPLACEABLE_ADAPTER_ERROR_CODES.has(result.errorCode)) {
    return null;
  }
  const stderr = result.stderr ?? "";
  const reason = typeof meta.reason === "string" && meta.reason.trim() ? meta.reason.trim().slice(0, 500) : null;
  const stderrNote = stderr.includes(SANDBOX_LOST_MARKER)
    ? ""
    : `${stderr.length > 0 && !stderr.endsWith("\n") ? "\n" : ""}${SANDBOX_LOST_MARKER}${reason ? ` ${reason}` : ""}\n`;
  return { errorCode: SANDBOX_LOST_CODE, stderrNote };
}

/** Whether a settled run was recorded as a lost sandbox. */
export function isSandboxLostRun(run: { errorCode?: string | null }): boolean {
  return run.errorCode === SANDBOX_LOST_CODE;
}
