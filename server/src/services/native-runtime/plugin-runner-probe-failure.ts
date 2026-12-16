import type { AdapterEnvironmentCheck, AdapterEnvironmentTestResult } from "@paperclipai/adapter-utils";
import { ZodError } from "zod";
import { logger } from "../../middleware/logger.js";
import { isRunnerRevisionMismatch, runnerRevisionMismatchTestResult, RUNNER_REVISION_MISMATCH_CODE } from "../runner-revision-mismatch.js";
import { setupProbeFailure } from "./setup-probe-failure.js";

// Provider and Runner failures may contain credentials or private addressing,
// so use fixed messages for Runner failures and the generic fallback.
const probeFailures = {
  runner_describe_unavailable: "The selected plugin environment could not describe a Runner with launch preparation v1. Check the environment's plugin and Runner version.",
  runner_credentials_unavailable: "Paperclip could not prepare the selected AI account's credentials for the Runner. Check the agent's AI connection.",
  runner_hello_probe_timed_out: "The Runner hello probe timed out before it completed and confirmed cleanup. Paperclip will retry automatically.",
  runner_exited_before_admission: "The Runner exited before the provider admitted the session. Check the environment's runtime image and provider pack.",
  antigravity_admission_receipt_mismatch: "The selected Google runtime returned no matching account and model admission receipt.",
  runner_hello_probe_failed: "The selected plugin environment did not complete the Runner hello probe and confirmed cleanup. Check its runtime, account, and model access.",
} as const;
type ProbeFailureCode = keyof typeof probeFailures;

/** How far a plugin Runner probe got, so a failure can be classified by step. */
export interface PluginRunnerProbeProgress {
  stage: "setup" | "describe" | "credentials" | "probe";
  /** The Runner artifact from `describe`, once known. */
  runner?: { version: string; digest: string };
}

export function pluginRunnerProbeProgress(): PluginRunnerProbeProgress {
  return { stage: "setup" };
}

/** The Antigravity receipt fields that did not match, by name only. */
export class AdmissionReceiptMismatchError extends Error {
  constructor(readonly fields: readonly string[]) {
    super(probeFailures.antigravity_admission_receipt_mismatch);
    this.name = "AdmissionReceiptMismatchError";
  }
}

/** The error for an Antigravity admission receipt that does not match, naming
 * only the mismatched fields and never their values. */
export function antigravityAdmissionReceiptMismatch(result: {
  provider?: unknown; providerDriver?: unknown; effectiveModel?: unknown;
  sessionAdmissionPassed?: unknown; admissionOnly?: unknown; helloProbePassed?: unknown;
}, model: unknown): AdmissionReceiptMismatchError {
  return new AdmissionReceiptMismatchError(Object.entries({
    provider: result.provider === "acpx", providerDriver: result.providerDriver === "acpx_runtime",
    effectiveModel: result.effectiveModel === model, sessionAdmissionPassed: result.sessionAdmissionPassed === true,
    admissionOnly: result.admissionOnly === true, helloProbePassed: result.helloProbePassed === false,
  }).filter(([, matches]) => !matches).map(([field]) => field));
}

// Fixed texts thrown by the Runner transport; matched to classify, never copied out.
const timeoutMessage = /^(Native provider hello probe timed out\.$|[a-z0-9_]+: PRP command [A-Za-z0-9_.]+ timed out\b)/;
const exitMessage = /^(runnerd exited (before|while) |runnerd transport closed during provider startup$|native_[a-z0-9_]*runner_exited:)/;

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (let candidate = error; candidate && typeof candidate === "object" && chain.length < 5; candidate = (candidate as { cause?: unknown }).cause) {
    chain.push(candidate);
  }
  return chain;
}

function classifyProbeFailure(stage: PluginRunnerProbeProgress["stage"], error: unknown): ProbeFailureCode {
  if (error instanceof AdmissionReceiptMismatchError) return "antigravity_admission_receipt_mismatch";
  if (stage === "describe") return "runner_describe_unavailable";
  if (stage === "credentials") return "runner_credentials_unavailable";
  if (stage !== "probe") return "runner_hello_probe_failed";
  const messages = errorChain(error).map(item => item instanceof Error ? item.message : "");
  if (messages.some(message => timeoutMessage.test(message))) return "runner_hello_probe_timed_out";
  if (messages.some(message => exitMessage.test(message))) return "runner_exited_before_admission";
  return "runner_hello_probe_failed";
}

// Error classes are labelled by `instanceof`, never by `name` or `constructor.name`,
// because those are arbitrary strings that can carry provider text.
const errorClassLabels: ReadonlyArray<readonly [abstract new (...args: never[]) => unknown, string]> = [
  [AdmissionReceiptMismatchError, "AdmissionReceiptMismatchError"],
  [ZodError, "ZodError"],
  [TypeError, "TypeError"],
  [RangeError, "RangeError"],
  [SyntaxError, "SyntaxError"],
  [ReferenceError, "ReferenceError"],
  [AggregateError, "AggregateError"],
  [Error, "Error"],
];

function errorClassName(error: unknown): string {
  for (const [type, label] of errorClassLabels) if (error instanceof type) return label;
  return "non_error";
}

// Runner versions follow the semantic version contract in
// paperclip-runner/src/contracts/runner-version.ts. Only the numeric
// MAJOR.MINOR.PATCH core is logged: prerelease and build parts are free text.
// The schema-validated digest identifies the exact artifact.
const runnerVersionCore = /^((?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5}))(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function loggedRunnerVersion(version: string): string {
  const match = version.length <= 96 ? runnerVersionCore.exec(version) : null;
  return match ? match[1]! : "unrecognized";
}

/** One warning per failed probe: identifiers only, never messages, URLs, env or tokens. */
function logProbeFailure(input: { agentId?: string; checkCode: string; error: unknown; runner?: { version: string; digest: string } }) {
  logger.warn({
    ...(input.agentId ? { agentId: input.agentId } : {}),
    checkCode: input.checkCode,
    errorName: errorClassName(input.error),
    ...(input.error instanceof AdmissionReceiptMismatchError ? { mismatchedReceiptFields: [...input.error.fields] } : {}),
    ...(input.runner ? { runnerVersion: loggedRunnerVersion(input.runner.version), runnerDigest: input.runner.digest } : {}),
  }, "Plugin Runner probe failed");
}

function probeFailureCheck(stage: PluginRunnerProbeProgress["stage"], error: unknown): AdapterEnvironmentCheck {
  const code = classifyProbeFailure(stage, error);
  if (stage === "probe" && code === "runner_hello_probe_failed") {
    const upstream = setupProbeFailure(error);
    if (upstream.code !== "runner_hello_probe_failed") return upstream;
  }
  const message = error instanceof AdmissionReceiptMismatchError
    ? `${probeFailures[code]} Mismatched receipt fields: ${error.fields.join(", ")}.` : probeFailures[code];
  return { code, level: "error", message };
}

/** The failed test result for a plugin Runner probe error: a fixed, secret-free
 * check code and message, logged once with identifiers only. */
export function pluginRunnerProbeFailure(input: {
  error: unknown; progress: PluginRunnerProbeProgress; agentId?: string; testedAt: string;
}): AdapterEnvironmentTestResult {
  const { error, progress, agentId, testedAt } = input;
  if (isRunnerRevisionMismatch(error)) {
    logProbeFailure({ agentId, checkCode: RUNNER_REVISION_MISMATCH_CODE, error, runner: progress.runner });
    return runnerRevisionMismatchTestResult("paperclip_runner", testedAt);
  }
  const check = probeFailureCheck(progress.stage, error);
  logProbeFailure({ agentId, checkCode: check.code, error, runner: progress.runner });
  return { adapterType: "paperclip_runner", status: "fail", testedAt, checks: [check] };
}
