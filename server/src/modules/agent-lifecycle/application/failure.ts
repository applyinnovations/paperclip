import { readAiConnectionConfigurationFailure } from "../../../lib/ai-connection-configuration-failure.js";
import type { LifecycleFailure } from "./ports.js";

// Only fixed text may leave this boundary. Provider errors can contain secrets.
const connectionReasons = {
  ai_connection_responsible_user_missing: "Set the responsible user before selecting this agent's AI connection.",
  ai_connection_default_missing: "Connect an AI account and choose the responsible user's personal default for this provider.",
  ai_connection_missing: "The selected AI connection is unavailable. Choose an available connection in Configuration.",
  ai_connection_incompatible: "Choose an AI connection compatible with this agent's harness and model in Configuration.",
  ai_connection_unavailable: "Reconnect or validate the selected AI account in Configuration.",
  ai_connection_credential_not_shared: "The credential is not shared with the responsible user. Ask its owner for access or choose an authorized connection.",
} as const;
const reasons = {
  harness_test_failed: "The execution test did not pass. Open Configuration and run the agent test to inspect the failed checks.",
  ai_connection_required: "This agent's environment requires a managed AI connection and an isolated Runner home. Check both in Configuration, then retry.",
  harness_auth_failed: "Authentication failed. Check the agent's AI connection or sign in to its execution tool, then retry.",
  harness_model_unavailable: "The selected model is unavailable. Choose a model supported by the agent's AI connection in Configuration, then retry.",
  harness_command_unavailable: "The execution command was not found. Check the command and its installation in the agent's environment, then retry.",
  harness_cwd_invalid: "The working directory is unavailable. Check the working directory in Configuration, then retry.",
  harness_probe_timed_out: "The execution test timed out. Paperclip will retry automatically. If this continues, run the agent test in Configuration.",
  harness_probe_unexpected_output: "The execution test did not return the expected response. Run the agent test in Configuration to inspect the failed checks.",
  runner_revision_mismatch: "The remote Runner is being updated to match this Paperclip version. Paperclip will check again automatically.",
  test_environment_unavailable: "The test environment is unavailable. Check the agent's environment in Configuration. Paperclip will retry automatically.",
  required_plugin_unavailable: "A required plugin is unavailable. Check the plugin's status in Settings. Paperclip will retry automatically.",
  invalid_lifecycle_result: "A required plugin returned an invalid result. Check the plugin's status in Settings. Paperclip will retry automatically.",
  lifecycle_step_timed_out: "The step did not finish within 30 minutes, so Paperclip stopped retrying it. Choose Retry now to try again.",
} as const;

/** A pending step exceeded its ceiling. `waitingFor` is a fixed code naming what it waited for. */
export class LifecycleStepTimedOut extends Error {
  readonly code = "lifecycle_step_timed_out";
  constructor(readonly waitingFor: string) {
    super(`Lifecycle step still waiting for ${waitingFor} after the retry ceiling`);
    this.name = "LifecycleStepTimedOut";
  }
}

const transientCodes = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "40001", "40P01", "53300", "57P01"]);
const configurationFailures = new Set([
  "ai_connection_required", "harness_auth_failed", "harness_model_unavailable",
  "harness_command_unavailable", "harness_cwd_invalid", "harness_probe_unexpected_output",
]);

export function lifecycleVerificationNeedsRetry(context: LifecycleFailure, error: unknown): boolean {
  const code = lifecycleFailureCode(error) ?? "";
  return ["verifying", "resuming"].includes(context.phase ?? "") && context.stage === "host"
    && (readAiConnectionConfigurationFailure(error) !== null || context.phase === "verifying"
      && (configurationFailures.has(code) || (code === "harness_test_failed" && (context.verificationFailures ?? 0) >= 3)));
}

/** Search the error, its cause chain and aggregated errors (a driver or a
 * connection pool can wrap the classified error several levels deep). */
export function lifecycleFailureCode(error: unknown): string | undefined {
  const selectionFailure = readAiConnectionConfigurationFailure(error);
  if (selectionFailure) return selectionFailure;
  const queue: unknown[] = [error];
  const seen = new Set<unknown>();
  while (queue.length && seen.size < 16) {
    const candidate = queue.shift();
    if (!candidate || typeof candidate !== "object" || seen.has(candidate)) continue;
    seen.add(candidate);
    const { code, cause, errors } = candidate as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof code === "string" && (Object.hasOwn(reasons, code) || transientCodes.has(code))) return code;
    queue.push(cause, ...(Array.isArray(errors) ? errors : []));
  }
  return undefined;
}

const safeName = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// Errno names (ECONNREFUSED) and SQLSTATE codes (40P01): identifiers, never provider text.
const safeCode = /^(E[A-Z0-9_]{2,31}|[0-9A-Z]{5})$/;

/** What an unclassified failure was, for logs: error class names and
 * identifier-shaped codes along its cause chain, never messages. */
export function lifecycleErrorShape(error: unknown): { errorNames?: string[]; errorCodes?: string[] } {
  const names: string[] = [];
  const codes: string[] = [];
  let candidate = error;
  for (let depth = 0; depth < 5 && candidate && typeof candidate === "object"; depth++) {
    const { name, code, cause } = candidate as { name?: unknown; code?: unknown; cause?: unknown };
    const label = typeof name === "string" && safeName.test(name) ? name : (candidate as object).constructor?.name;
    if (typeof label === "string" && label !== "Object" && safeName.test(label)) names.push(label);
    if (typeof code === "string" && safeCode.test(code)) codes.push(code);
    candidate = cause;
  }
  return { ...(names.length ? { errorNames: names } : {}), ...(codes.length ? { errorCodes: codes } : {}) };
}

const safeCheckCode = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/;

/** The failed adapter check codes a harness test attached to its error, for
 * logs: identifier-shaped codes only, never check messages. */
export function lifecycleFailureCheckCodes(error: unknown): { checkCodes?: string[] } {
  let candidate = error;
  for (let depth = 0; depth < 5 && candidate && typeof candidate === "object"; depth++) {
    const { checkCodes, cause } = candidate as { checkCodes?: unknown; cause?: unknown };
    if (Array.isArray(checkCodes)) {
      const codes = checkCodes.filter((code): code is string => typeof code === "string" && safeCheckCode.test(code)).slice(0, 16);
      return codes.length ? { checkCodes: codes } : {};
    }
    candidate = cause;
  }
  return {};
}

export function lifecycleFailureMessage(context: LifecycleFailure, error: unknown): string {
  const phases = {
    preparing: "Agent preparation", verifying: "Execution configuration check", pausing: "Stopping agent execution",
    resuming: "Starting agent resources", terminating: "Stopping agent execution", cleaning_up: "Agent resource cleanup",
  };
  const phase = context.phase && Object.hasOwn(phases, context.phase)
    ? phases[context.phase as keyof typeof phases] : "Agent setup";
  const step = context.stage === "plugin" ? `${phase}: required plugin step`
    : context.stage === "select_plugins" ? `${phase}: finding required plugins`
    : ["save_plugins", "complete_host", "complete_plugin", "transition"].includes(context.stage)
      ? `${phase}: saving progress` : phase;
  const code = lifecycleFailureCode(error);
  const reason = code && Object.hasOwn(connectionReasons, code) ? connectionReasons[code as keyof typeof connectionReasons]
    : code && Object.hasOwn(reasons, code) ? reasons[code as keyof typeof reasons]
    : "Paperclip could not complete this step. It will retry automatically. If this continues, contact your instance administrator.";
  return `${step} failed. ${reason}${lifecycleVerificationNeedsRetry(context, error)
    ? " Automatic verification is paused. Update Configuration or choose Retry now." : ""}${
    code === "lifecycle_step_timed_out" && context.phase === "pausing" ? " Resuming the agent cancels the pause." : ""}`;
}
