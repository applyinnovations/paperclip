import { resolveGrokDisableWebSearch } from "../../vendor/paperclip-runner/index.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterEnvironmentTestContext, AdapterEnvironmentTestResult } from "@paperclipai/adapter-utils";
import { resolvePaperclipRunnerPiThinkingLevel } from "@paperclipai/adapter-utils";
import { environmentTaskResultSchema } from "@paperclipai/plugin-sdk";
import { NativeEnvironmentProbeCleanupError, probeNativeRunnerEnvironment, resolveClaudeEffort, resolveGrokEffort } from "../../vendor/paperclip-runner/index.js";
import { preparePluginRunnerCredentials } from "./plugin-runner-credentials.js";
import { createPluginRunnerTaskOwner } from "./plugin-runner-task.js";
import { resolvePaperclipRunnerProviderProfile } from "./provider-profile.js";
import { resolveAcpxQualification } from "./acpx-qualification.js";
import { antigravityConnectionRefusal } from "./antigravity-connection-policy.js";
import { antigravityReleasePending } from "./antigravity-release.js";
import { isRunnerRevisionMismatch, runnerRevisionMismatchTestResult, RUNNER_REVISION_MISMATCH_CODE } from "../runner-revision-mismatch.js";
import { logger } from "../../middleware/logger.js";
import { ZodError } from "zod";

// Provider and Runner failures may contain credentials or private addressing,
// so a failed probe reports only one of these fixed codes and messages.
const probeFailures = {
  runner_describe_unavailable: "The selected plugin environment could not describe a Runner with launch preparation v1. Check the environment's plugin and Runner version.",
  runner_credentials_unavailable: "Paperclip could not prepare the selected AI account's credentials for the Runner. Check the agent's AI connection.",
  runner_hello_probe_timed_out: "The Runner hello probe timed out before it completed and confirmed cleanup. Paperclip will retry automatically.",
  runner_exited_before_admission: "The Runner exited before the provider admitted the session. Check the environment's runtime image and provider pack.",
  antigravity_admission_receipt_mismatch: "The selected Google runtime returned no matching account and model admission receipt.",
  runner_hello_probe_failed: "The selected plugin environment did not complete the Runner hello probe and confirmed cleanup. Check its runtime, account, and model access.",
} as const;
type ProbeFailureCode = keyof typeof probeFailures;
type ProbeStage = "setup" | "describe" | "credentials" | "probe";

/** The Antigravity receipt fields that did not match, by name only. */
class AdmissionReceiptMismatchError extends Error {
  constructor(readonly fields: readonly string[]) {
    super("The selected Google runtime returned no matching account and model admission receipt.");
    this.name = "AdmissionReceiptMismatchError";
  }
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

function classifyProbeFailure(stage: ProbeStage, error: unknown): ProbeFailureCode {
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
    ...(input.runner ? { runnerVersion: loggedRunnerVersion(input.runner.version),
      runnerDigest: input.runner.digest } : {}),
  }, "Plugin Runner probe failed");
}

/** Core verifies a real Runner; providers only implement their task API. */
export async function probePluginRunnerEnvironment(context: AdapterEnvironmentTestContext,
  managed?: { identity: string; accountIdentity: string; home?: string; agentId?: string },
): Promise<AdapterEnvironmentTestResult> {
  const testedAt = new Date().toISOString();
  const target = context.executionTarget;
  if (target?.kind !== "remote" || target.transport !== "sandbox" || !target.runnerTask || !target.runnerTaskProbe || !target.leaseId) {
    throw new Error("Plugin Runner setup requires a Core-issued probe lease");
  }
  const task = target.runnerTask;
  const binding = target.runnerTaskProbe;
  const runnerId = `probe-${randomUUID()}`;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paperclip-runner-probe-")));
  let cleanupConfirmed = false;
  let probeStarted = false;
  let stage: ProbeStage = "setup";
  let runnerArtifact: { version: string; digest: string } | undefined;
  try {
    const environment = (context.config.env ?? {}) as NodeJS.ProcessEnv;
    const isAntigravityConfig = context.config.provider === "acpx" && context.config.acpxAgent === "antigravity";
    if (isAntigravityConfig) {
      const refusal = antigravityConnectionRefusal({
        apiKey: Boolean(environment.GEMINI_API_KEY?.trim()),
        remote: true,
        releasePending: antigravityReleasePending(),
        remoteCandidateAdmitted: false,
      });
      if (refusal) {
        return { adapterType: "paperclip_runner", status: "fail", testedAt,
          checks: [{ code: refusal.code, level: "error", message: refusal.message }] };
      }
    }
    const profile = resolvePaperclipRunnerProviderProfile(context.config);
    if (profile.provider !== "codex" && profile.provider !== "opencode" && profile.provider !== "acpx") throw new Error("Plugin Runner setup requires a workspace harness");
    if (!managed && (isAntigravityConfig || context.config.managedAiConnection || Object.values(environment).some(value => Boolean(value)))) {
      return { adapterType: "paperclip_runner", status: "fail", testedAt,
        checks: [{ code: "runner_account_selection_required", level: "error",
          message: "Select a saved AI account, or remove local environment overrides to test the installed account." }] };
    }
    stage = "describe";
    const description = environmentTaskResultSchema.parse(await task({ kind: "describe" }));
    if (description.kind !== "description" || description.launchPreparationVersion !== 1 || description.projectAuthCheckVersion !== 1) throw new Error("Plugin Runner launch preparation v1 unavailable");
    runnerArtifact = description.runner;
    stage = "credentials";
    const credentials = await preparePluginRunnerCredentials({
      provider: profile.provider === "acpx" ? profile.acpxAgent! : profile.provider,
      identity: managed?.identity, accountIdentity: managed?.accountIdentity,
      home: managed?.home, environment,
    });
    const owner = createPluginRunnerTaskOwner({ ...credentials, taskId: description.taskId, projectAuthCheckVersion: description.projectAuthCheckVersion,
      githubCredentialBrokerVersion: description.githubCredentialBrokerVersion, task, projectIds: [],
      harness: profile.provider === "acpx" ? profile.acpxAgent! : profile.provider,
      credentialIdentity: managed?.identity });
    probeStarted = true;
    stage = "probe";
    const effort = context.config.modelReasoningEffort ?? context.config.reasoningEffort ?? context.config.effort;
    const isAntigravity = profile.provider === "acpx" && profile.acpxAgent === "antigravity";
    const result = await probeNativeRunnerEnvironment({ runtimeDirectory: root, provider: profile.provider,
      // Plugin preparation selects the physical workspace; the probe uses its own logical scope.
      model: profile.model, timeoutMs: 45_000,
      ...(isAntigravity ? { admissionOnly: true } : {}),
      ...(profile.provider === "codex" && typeof effort === "string" && effort ? { reasoningEffort: effort } : {}),
      environment: {},
      transportOptions: {
        ...owner.driver, runnerArtifact: description.runner,
        ...(profile.provider === "opencode" ? { opencodePermissionMode: "deny" } : {}),
        ...(profile.provider === "acpx" ? { acpxAgent: profile.acpxAgent, acpxPermissionMode: "deny-all", acpxPermissionModePinned: true,
          ...(profile.acpxAgent === "pi" ? { piThinkingLevel: resolvePaperclipRunnerPiThinkingLevel("acpx", "pi", context.config.piThinkingLevel) } : {}),
          ...(profile.acpxAgent === "claude" ? { claudeEffort: resolveClaudeEffort("claude", context.config.modelReasoningEffort ?? context.config.reasoningEffort ?? context.config.effort) } : {}),
          ...(profile.acpxAgent === "grok" ? { grokEffort: resolveGrokEffort("grok", context.config.modelReasoningEffort ?? context.config.reasoningEffort ?? context.config.effort), grokDisableWebSearch: resolveGrokDisableWebSearch("grok", context.config.disableWebSearch) } : {}),
          acpxCandidateProfile: profile.acpxAgent === "pi" ? undefined : resolveAcpxQualification({ kind: "acpx", agent: profile.acpxAgent, model: profile.model }, process.env) } : {}),
        prpIdentity: { runnerInstanceId: runnerId, environmentLeaseId: target.leaseId, runId: binding.runId,
          normalizedSessionId: binding.sessionId, turnId: `turn-${binding.runId}`, itemId: `item-${binding.runId}` },
      },
      onCleanupConfirmed: async () => { rmSync(root, { recursive: true, force: true }); cleanupConfirmed = true; },
    });
    if (isAntigravity) {
      const mismatched = Object.entries({
        provider: result.provider === "acpx", providerDriver: result.providerDriver === "acpx_runtime",
        effectiveModel: result.effectiveModel === profile.model, sessionAdmissionPassed: result.sessionAdmissionPassed === true,
        admissionOnly: result.admissionOnly === true, helloProbePassed: result.helloProbePassed === false,
      }).filter(([, matches]) => !matches).map(([field]) => field);
      if (mismatched.length) throw new AdmissionReceiptMismatchError(mismatched);
      return { adapterType: "paperclip_runner", status: "pass", testedAt,
        checks: [{ code: "antigravity_metadata_verified", level: "info",
          message: "Google Antigravity verified the selected connection and exact model. No model prompt was sent." }] };
    }
    return { adapterType: "paperclip_runner", status: "pass", testedAt,
      checks: [{ code: "runner_hello_probe_passed", level: "info", message: `Runner verified ${result.providerDriver} with model ${result.effectiveModel}.` }] };
  } catch (error) {
    if (error instanceof NativeEnvironmentProbeCleanupError) throw error;
    if (isRunnerRevisionMismatch(error)) {
      logProbeFailure({ agentId: managed?.agentId, checkCode: RUNNER_REVISION_MISMATCH_CODE, error, runner: runnerArtifact });
      return runnerRevisionMismatchTestResult("paperclip_runner", testedAt);
    }
    const code = classifyProbeFailure(stage, error);
    logProbeFailure({ agentId: managed?.agentId, checkCode: code, error, runner: runnerArtifact });
    const message = error instanceof AdmissionReceiptMismatchError
      ? `${probeFailures[code]} Mismatched receipt fields: ${error.fields.join(", ")}.` : probeFailures[code];
    return { adapterType: "paperclip_runner", status: "fail", testedAt,
      checks: [{ code, level: "error", message }] };
  } finally {
    if (!probeStarted || cleanupConfirmed) rmSync(root, { recursive: true, force: true });
  }
}
