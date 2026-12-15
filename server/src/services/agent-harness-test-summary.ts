import { and, eq, sql } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import type { AdapterEnvironmentCheck, AdapterEnvironmentTestResult } from "@paperclipai/adapter-utils";
import {
  ADAPTER_AUTH_MISSING_CHECK_CODE,
  type AgentHarnessTestCheckSummary,
  type AgentHarnessTestRunner,
  type AgentHarnessTestSummary,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { PLUGIN_RUNNER_AI_CONNECTION_REQUIRED } from "./plugin-runner-ai-connection.js";
import { RUNNER_REVISION_MISMATCH_CODE } from "./runner-revision-mismatch.js";

const HARNESS_TEST_SUMMARY_MAX_CHECKS = 50;
const SAFE_CHECK_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/;
const UNKNOWN_CHECK_CODE = "unknown_check";
const CHECK_LEVELS = new Set<AgentHarnessTestCheckSummary["level"]>(["info", "warn", "error"]);
const RUNNER_KINDS = new Set<AgentHarnessTestRunner["kind"]>(["sandbox", "managed_sandbox", "local", "provider_api"]);

/**
 * Fixed public summaries selected strictly by check code. Adapter check
 * messages, details, and hints are never copied into persisted or
 * agent-readable harness test summaries because adapters may interpolate
 * resolved URLs (including userinfo/query credentials) or raw Error.message
 * values into check.message.
 */
const PUBLIC_CHECK_MESSAGES = new Map<string, string>([
  // Plugin Runner / native runtime
  ["runner_hello_probe_passed", "Runner hello probe succeeded."],
  ["runner_hello_probe_failed", "The plugin environment did not complete the Runner hello probe."],
  ["runner_hello_probe_timed_out", "The Runner hello probe timed out before completing."],
  ["runner_hello_probe_timeout", "The Runner hello probe timed out before completing."],
  ["runner_hello_probe_auth_required", "The Runner hello probe requires authentication."],
  ["runner_hello_probe_model_unavailable", "The selected model is unavailable in the Runner."],
  ["runner_describe_unavailable", "The plugin environment could not describe a compatible Runner."],
  ["runner_credentials_unavailable", "Could not prepare the selected AI account credentials for the Runner."],
  ["runner_exited_before_admission", "The Runner exited before the provider admitted the session."],
  ["runner_account_selection_required", "A saved AI account must be selected for this Runner environment."],
  ["runner_environment_unavailable", "The Runner environment is unavailable."],
  ["antigravity_metadata_verified", "Google Antigravity verified the selected connection and model."],
  ["antigravity_admission_receipt_mismatch", "The Google runtime returned no matching account and model admission receipt."],
  [PLUGIN_RUNNER_AI_CONNECTION_REQUIRED, "A managed AI connection is required for this plugin Runner environment."],
  [RUNNER_REVISION_MISMATCH_CODE, "The environment Runner revision does not match the server."],
  ["acpx_remote_runtime_managed", "Remote ACPX runtime is managed by the environment."],

  // Auth / AI connection / Copilot / Cursor Cloud
  [ADAPTER_AUTH_MISSING_CHECK_CODE, "Adapter authentication is missing or incomplete."],
  ["COPILOT_AUTH_REQUIRED", "GitHub Copilot authentication is required."],
  ["COPILOT_MODEL_UNAVAILABLE", "The selected GitHub Copilot model is unavailable."],
  ["copilot_metadata_verified", "GitHub Copilot metadata verified."],
  ["copilot_environment_unavailable", "GitHub Copilot environment is unavailable."],
  ["ai_connection_api_key_reverified", "The selected AI connection API key was verified."],
  ["ai_connection_validation_incomplete", "AI connection validation did not complete."],
  ["ai_connection_verification_failed", "AI connection verification failed."],
  ["cursor_cloud_account_ready", "Cursor Cloud account is ready."],
  ["cursor_cloud_api_key_missing", "Cursor Cloud API key is missing."],
  ["cursor_cloud_auth_failed", "Cursor Cloud authentication failed."],
  ["cursor_cloud_auth_ok", "Cursor Cloud authentication succeeded."],
  ["cursor_cloud_model_probe_failed", "Cursor Cloud model probe failed."],
  ["cursor_cloud_repo_invalid", "Cursor Cloud repository configuration is invalid."],
  ["cursor_cloud_repo_missing", "Cursor Cloud repository configuration is missing."],
  ["cursor_cloud_repo_present", "Cursor Cloud repository is configured."],

  // Environment / sandbox fallback checks
  ["adapter_engine_unavailable", "The selected adapter engine is unavailable."],
  ["environment_not_found", "The selected environment was not found."],
  ["managed_sandbox_unavailable", "No active platform-managed sandbox environment is available."],
  ["environment_target_unavailable", "Could not resolve an execution target for the environment."],
  ["environment_target_failed", "Could not connect to the environment to run the test."],
  ["environment_target_unsupported", "The adapter is not allowed in the selected environment."],
  ["environment_company_mismatch", "The selected environment does not belong to this company."],
  ["environment_agent_approval_required", "The agent requires hire approval before testing in this environment."],
  ["environment_agent_required", "A saved agent is required before testing in this environment."],
  ["environment_agent_preparing", "The agent environment is still preparing."],
  ["environment_agent_unsaved", "Save the agent with this environment before testing."],
  ["environment_lease_acquire_failed", "Could not acquire a lease for the environment."],
  ["environment_workspace_realize_failed", "Could not prepare a workspace in the environment."],
  ["environment_project_auth_check_unavailable", "Environment project authentication check is unavailable."],
  ["sandbox_test_identity", "Sandbox test execution identity recorded."],

  // OpenClaw gateway checks
  ["openclaw_gateway_url_missing", "OpenClaw gateway WebSocket URL is missing."],
  ["openclaw_gateway_url_invalid", "OpenClaw gateway URL is invalid."],
  ["openclaw_gateway_url_protocol_invalid", "OpenClaw gateway URL protocol is unsupported."],
  ["openclaw_gateway_url_valid", "OpenClaw gateway URL is configured."],
  ["openclaw_gateway_plaintext_remote_ws", "OpenClaw gateway uses plaintext ws:// on a remote host."],
  ["openclaw_gateway_auth_present", "OpenClaw gateway credentials are configured."],
  ["openclaw_gateway_auth_missing", "OpenClaw gateway credentials are missing."],
  ["openclaw_gateway_probe_ok", "OpenClaw gateway probe succeeded."],
  ["openclaw_gateway_probe_challenge_only", "OpenClaw gateway returned an authentication challenge only."],
  ["openclaw_gateway_probe_error", "OpenClaw gateway probe encountered an error."],
  ["openclaw_gateway_probe_failed", "OpenClaw gateway probe failed."],
]);

const PUBLIC_CHECK_SUFFIX_MESSAGES: ReadonlyArray<readonly [string, string]> = [
  ["_hello_probe_passed", "Adapter hello probe succeeded."],
  ["_hello_probe_succeeded", "Adapter hello probe succeeded."],
  ["_hello_probe_timed_out", "Adapter hello probe timed out."],
  ["_hello_probe_timeout", "Adapter hello probe timed out."],
  ["_hello_probe_auth_required", "Adapter hello probe requires authentication."],
  ["_hello_probe_model_unavailable", "The configured model is unavailable or invalid."],
  ["_hello_probe_unexpected_output", "Adapter hello probe returned unexpected output."],
  ["_hello_probe_usage_limited", "Adapter hello probe hit a usage limit."],
  ["_hello_probe_quota_exhausted", "Adapter hello probe hit a quota limit."],
  ["_hello_probe_transient_upstream", "Adapter hello probe hit a transient upstream error."],
  ["_hello_probe_skipped_custom_command", "Adapter hello probe was skipped for a custom command."],
  ["_hello_probe_skipped_unresolved_command", "Adapter hello probe was skipped because the command could not be resolved."],
  ["_hello_probe_skipped_cli_version", "Adapter hello probe was skipped due to CLI version check."],
  ["_hello_probe_failed", "Adapter hello probe failed."],
  ["_command_resolvable", "Adapter command is resolvable."],
  ["_command_unresolvable", "Adapter command could not be resolved."],
  ["_command_skipped", "Adapter command check was skipped."],
  ["_cwd_valid", "Working directory is valid."],
  ["_cwd_invalid", "Working directory is invalid."],
  ["_environment_target", "Execution environment target resolved."],
  ["_environment_unprepared", "Execution environment is not prepared."],
  ["_engine_selected", "Adapter engine selected."],
  ["_managed_provider_configured", "Managed AI provider is configured."],
  ["_api_key_present", "Adapter credentials are configured."],
  ["_oauth_token_configured", "Adapter credentials are configured."],
  ["_native_auth_present", "Adapter credentials are configured."],
  ["_native_auth_detected", "Adapter credentials are configured."],
  ["_auth_detected", "Adapter credentials are configured."],
  ["_credentials_detected", "Adapter credentials are configured."],
  ["_api_key_missing", "Adapter credentials are missing or require authentication."],
  ["_auth_missing", "Adapter credentials are missing or require authentication."],
  ["_auth_required", "Adapter credentials are missing or require authentication."],
  ["_credentials_missing", "Adapter credentials are missing or require authentication."],
  ["_credentials_not_detected", "Adapter credentials are missing or require authentication."],
  ["_no_api_keys", "Adapter credentials are missing or require authentication."],
  ["_cli_version_incompatible", "Adapter CLI version is incompatible."],
  ["_cli_version_probe_mismatch", "Adapter CLI version probe did not match."],
  ["_model_configured", "Model is configured."],
  ["_model_invalid", "The configured model is unavailable or invalid."],
  ["_model_not_found", "The configured model is unavailable or invalid."],
  ["_models_discovered", "Available models were discovered."],
  ["_models_probe_passed", "Available models were discovered."],
  ["_models_discovery_failed", "Model discovery failed."],
  ["_models_probe_failed", "Model discovery failed."],
  ["_models_probe_timed_out", "Model discovery timed out."],
  ["_models_empty", "No available models were returned."],
  ["_runtime_prepared", "Runtime environment is prepared."],
  ["_runtime_preparation_failed", "Runtime environment preparation failed."],
];

const FALLBACK_PUBLIC_MESSAGES: Record<AgentHarnessTestCheckSummary["level"], string> = {
  info: "Harness check passed.",
  warn: "Harness check reported a warning.",
  error: "Harness check failed.",
};

function normalizeCheckLevel(level: unknown): AgentHarnessTestCheckSummary["level"] {
  return typeof level === "string" && CHECK_LEVELS.has(level as AgentHarnessTestCheckSummary["level"])
    ? (level as AgentHarnessTestCheckSummary["level"])
    : "error";
}

function normalizeCheckCode(code: unknown): string {
  return typeof code === "string" && SAFE_CHECK_CODE.test(code) ? code : UNKNOWN_CHECK_CODE;
}

function normalizeFailureCode(code: unknown): string | null {
  if (code == null) return null;
  return typeof code === "string" && SAFE_CHECK_CODE.test(code) ? code : "harness_test_failed";
}

/**
 * Fixed public summary for one harness test check, chosen strictly by check
 * code (with a safe level-based fallback for unknown codes). Never copies
 * adapter diagnostic text.
 */
export function publicHarnessTestCheckMessage(code: string, level: AgentHarnessTestCheckSummary["level"]): string {
  const exact = PUBLIC_CHECK_MESSAGES.get(code);
  if (exact) return exact;
  for (const [suffix, message] of PUBLIC_CHECK_SUFFIX_MESSAGES) {
    if (code.endsWith(suffix)) return message;
  }
  return FALLBACK_PUBLIC_MESSAGES[level];
}

/** Project one raw adapter check into a strictly secret-free summary check. */
export function sanitizeHarnessTestCheck(
  check: Pick<AdapterEnvironmentCheck, "code" | "level">,
): AgentHarnessTestCheckSummary {
  const code = normalizeCheckCode(check?.code);
  const level = normalizeCheckLevel(check?.level);
  return {
    code,
    level,
    message: publicHarnessTestCheckMessage(code, level),
  };
}

/** The image ref and digest of an immutable sandbox image (`ref@sha256:…`), else nulls. */
export function harnessRunnerImageIdentity(image: unknown): { image: string | null; imageDigest: string | null } {
  if (typeof image !== "string") return { image: null, imageDigest: null };
  const match = /^[^\s@?#]+@(sha256:[a-f0-9]{64})$/.exec(image);
  return match ? { image, imageDigest: match[1]! } : { image: null, imageDigest: null };
}

function sanitizeHarnessTestRunner(runner: AgentHarnessTestRunner | null | undefined): AgentHarnessTestRunner | null {
  if (!runner || typeof runner !== "object") return null;
  if (!RUNNER_KINDS.has(runner.kind)) return null;
  const environmentId = typeof runner.environmentId === "string" && runner.environmentId.length > 0
    ? runner.environmentId
    : null;
  return {
    kind: runner.kind,
    environmentId,
    ...harnessRunnerImageIdentity(runner.image),
  };
}

/**
 * The secret-free summary of a harness test that lifecycle verification keeps:
 * each check's validated code, level, and fixed public summary message (never
 * adapter message, detail, or hint), the failure code it mapped to, and the
 * runner image identity.
 */
export function summarizeHarnessTest(
  result: Pick<AdapterEnvironmentTestResult, "status" | "checks" | "testedAt">,
  input: {
    failureCode: string | null;
    runner: AgentHarnessTestRunner | null;
    lifecycleOperationId: string | null;
    lifecycleVersion: number;
    attempts: number | null;
    now?: Date;
  },
): AgentHarnessTestSummary {
  const testedAt = typeof result.testedAt === "string" && !Number.isNaN(Date.parse(result.testedAt))
    ? new Date(result.testedAt).toISOString()
    : (input.now ?? new Date()).toISOString();
  const failureCode = normalizeFailureCode(input.failureCode);
  return {
    testedAt,
    status: (["pass", "warn", "fail"] as const).find(status => status === result.status) ?? "fail",
    passed: failureCode === null,
    failureCode,
    checks: result.checks.slice(0, HARNESS_TEST_SUMMARY_MAX_CHECKS).map(check => sanitizeHarnessTestCheck(check)),
    runner: sanitizeHarnessTestRunner(input.runner),
    lifecycleOperationId: input.lifecycleOperationId,
    lifecycleVersion: input.lifecycleVersion,
    attempts: input.attempts,
  };
}

/**
 * Re-project a stored harness test summary at read time so even legacy rows
 * persisted before fixed public check summaries cannot return raw adapter text.
 */
export function sanitizeHarnessTestSummary(summary: AgentHarnessTestSummary): AgentHarnessTestSummary {
  const checks = Array.isArray(summary.checks)
    ? summary.checks.slice(0, HARNESS_TEST_SUMMARY_MAX_CHECKS).map(check => sanitizeHarnessTestCheck(check))
    : [];
  const failureCode = normalizeFailureCode(summary.failureCode);
  return {
    testedAt: typeof summary.testedAt === "string" && !Number.isNaN(Date.parse(summary.testedAt))
      ? new Date(summary.testedAt).toISOString()
      : new Date(0).toISOString(),
    status: (["pass", "warn", "fail"] as const).find(status => status === summary.status) ?? "fail",
    passed: Boolean(summary.passed) && failureCode === null,
    failureCode,
    checks,
    runner: sanitizeHarnessTestRunner(summary.runner),
    lifecycleOperationId: typeof summary.lifecycleOperationId === "string" ? summary.lifecycleOperationId : null,
    lifecycleVersion: typeof summary.lifecycleVersion === "number" ? summary.lifecycleVersion : 0,
    attempts: typeof summary.attempts === "number" ? summary.attempts : null,
  };
}

/** The failure code a harness test result maps to, or null when it passed. */
export function harnessTestFailureCode(
  result: AdapterEnvironmentTestResult,
  assertPassed: (result: AdapterEnvironmentTestResult) => void,
): string | null {
  try {
    assertPassed(result);
    return null;
  } catch (error) {
    return normalizeFailureCode((error as { code?: unknown }).code) ?? "harness_test_failed";
  }
}

/**
 * Keep the last harness test on the lifecycle operation, which carries it into
 * later operations, so GET /agents/:id/lifecycle can show it after the agent is
 * ready. Fenced by lifecycle version: a superseded test never overwrites. Best
 * effort: failing to record never changes the verification outcome.
 */
export async function recordLastHarnessTest(
  db: Db,
  agentId: string,
  lifecycleVersion: number,
  summary: AgentHarnessTestSummary,
): Promise<void> {
  await db.update(agents).set({
    lifecycleOperation: sql`jsonb_set(${agents.lifecycleOperation}, '{lastHarnessTest}', ${JSON.stringify(summary)}::jsonb)`,
  }).where(and(eq(agents.id, agentId), eq(agents.lifecycleVersion, lifecycleVersion), sql`${agents.lifecycleOperation} is not null`))
    .catch(error => logger.warn({ err: error, agentId }, "Could not record the last harness test"));
}
