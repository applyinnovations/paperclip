import { describe, expect, it } from "vitest";
import { isResolvedInteractionContinuationWakeContext, SANDBOX_LOST_WAIT_RETRY_REASON as DISPATCH_SANDBOX_LOST_WAIT_RETRY_REASON } from "../modules/run-dispatch/index.js";
import { accountingForScheduledRetry, executionFailureRetryCount, executionRetryAttemptCount } from "./execution-recovery-attempt.js";
import { legacyExecutionNeedsReconciliation } from "./legacy-execution-recovery.js";
import { classifyContinuationFailure } from "./recovery/service.js";
import { BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS, isTransientWorkspacePreparationCode } from "./heartbeat/retries.js";
import { RUNNER_REVISION_MISMATCH_RETRY } from "./runner-revision-mismatch.js";
import { isAdapterResultSandboxLost, isSandboxLostFailure, isSandboxLostRun, resolveFailedAdapterResultErrorCode, sandboxLostErrorCode, sandboxLostProcessResultEvidence, SANDBOX_LOST_CODE, SANDBOX_LOST_MARKER, SANDBOX_LOST_RETRY, SANDBOX_LOST_WAIT_RETRY_REASON } from "./sandbox-lost.js";

const stderr = `${SANDBOX_LOST_MARKER} Sandbox pod pc-abc was replaced (uid a -> b)\n`;

describe("sandbox loss classification", () => {
  it("matches the sandbox provider's marker", () => {
    expect(SANDBOX_LOST_MARKER).toBe("[paperclip:sandbox_lost]");
    expect(SANDBOX_LOST_CODE).toBe("sandbox_lost");
  });

  it.each([
    ["stderr text", `running agent\n${stderr}`],
    ["an error message", new Error(stderr.trim())],
    ["a wrapped error", new Error("Plugin call failed", { cause: new Error(stderr.trim()) })],
    ["a command result's stderr", { exitCode: null, stderr }],
    ["a command result's metadata", { exitCode: null, stderr: "", metadata: { sandboxLost: { reason: "Sandbox pod pc-abc no longer exists" } } }],
    ["a plugin RPC error object", { message: stderr.trim() }],
  ])("recognises a loss reported in %s", (_label, value) => {
    expect(isSandboxLostFailure(value)).toBe(true);
  });

  it("recognises a loss in any of several sources", () => {
    expect(isSandboxLostFailure(null, "Process exited with code null", stderr)).toBe(true);
  });

  it("names the error code settlement records, or defers to the next code", () => {
    expect(sandboxLostErrorCode("Process exited without an exit code", stderr)).toBe(SANDBOX_LOST_CODE);
    expect(sandboxLostErrorCode(new Error("exit 1"), "boom")).toBeNull();
    expect(isSandboxLostRun({ errorCode: SANDBOX_LOST_CODE })).toBe(true);
    expect(isSandboxLostRun({ errorCode: "adapter_failed" })).toBe(false);
  });

  it.each([
    ["no failure", undefined],
    ["an ordinary command failure", "Process exited with code 1"],
    ["an ordinary error", new Error("Kubernetes exec failed without a command exit code")],
    ["a command result without the loss", { exitCode: 1, stderr: "boom", metadata: {} }],
    ["a falsy sandboxLost flag", { metadata: { sandboxLost: null } }],
    ["an array sandboxLost value", { metadata: { sandboxLost: [] } }],
    ["the bare code without the marker", "sandbox_lost"],
  ])("leaves %s alone", (_label, value) => {
    expect(isSandboxLostFailure(value)).toBe(false);
  });

  it("recognises marker-only and structured metadata on adapter results while keeping clean exit 0 successful", () => {
    expect(isAdapterResultSandboxLost({ exitCode: null }, stderr)).toBe(true);
    expect(isAdapterResultSandboxLost({ exitCode: null, errorCode: SANDBOX_LOST_CODE }, "")).toBe(true);
    expect(isAdapterResultSandboxLost({ exitCode: null, resultJson: { metadata: { sandboxLost: { reason: "pod gone" } } } }, "")).toBe(true);
    expect(isAdapterResultSandboxLost({ exitCode: null, errorMeta: { sandboxLost: { reason: "pod gone" } } }, "")).toBe(true);
    expect(isAdapterResultSandboxLost({ exitCode: 0 }, stderr)).toBe(false);
    expect(isAdapterResultSandboxLost({ exitCode: 0, errorMessage: stderr.trim() }, "")).toBe(true);
  });

  it("reclassifies only generic or downstream transport codes and lets authoritative outcomes win even when sandbox_lost was projected", () => {
    for (const replaceable of [null, undefined, "adapter_failed", "duplex_channel_lost", "acpx_handshake_transport_lost", "acpx_runtime_error", "acpx_turn_failed", "codex_harness_crash", SANDBOX_LOST_CODE]) {
      expect(resolveFailedAdapterResultErrorCode({ exitCode: null, errorCode: replaceable }, stderr)).toBe(SANDBOX_LOST_CODE);
    }
    expect(resolveFailedAdapterResultErrorCode({ exitCode: 1, errorCode: "duplex_channel_lost" }, "boom")).toBe("duplex_channel_lost");
    expect(resolveFailedAdapterResultErrorCode({ exitCode: 1 }, "boom")).toBe("adapter_failed");
    expect(resolveFailedAdapterResultErrorCode({ exitCode: null, errorCode: SANDBOX_LOST_CODE, errorFamily: "transient_upstream" }, stderr)).toBe(SANDBOX_LOST_CODE);

    for (const authoritative of [
      "sandbox_disk_full",
      "native_run_payload_too_large",
      "provider_tool_definition_invalid",
      "native_provider_model_rejected",
      "provider_quota",
      "storage_unavailable",
      "kubernetes_api_unavailable",
      "runner_revision_mismatch",
      "configuration_incomplete",
      "claude_auth_required",
    ]) {
      expect(resolveFailedAdapterResultErrorCode({
        exitCode: 1,
        errorCode: authoritative,
        resultJson: { metadata: { sandboxLost: { reason: "pod gone" } } },
      }, stderr)).toBe(authoritative);
    }

    // Recorded responsible-user denial beats both marker stderr and a projected sandbox_lost errorCode.
    expect(resolveFailedAdapterResultErrorCode({ exitCode: null }, stderr, "RESPONSIBLE_USER_UNAUTHORIZED")).toBe("RESPONSIBLE_USER_UNAUTHORIZED");
    expect(resolveFailedAdapterResultErrorCode({ exitCode: null, errorCode: SANDBOX_LOST_CODE }, stderr, "RESPONSIBLE_USER_UNAUTHORIZED")).toBe("RESPONSIBLE_USER_UNAUTHORIZED");
    expect(resolveFailedAdapterResultErrorCode({ exitCode: null, errorCode: SANDBOX_LOST_CODE }, "", "RESPONSIBLE_USER_UNAVAILABLE")).toBe("RESPONSIBLE_USER_UNAVAILABLE");

    // Non-transient error families beat both marker stderr and a projected sandbox_lost errorCode
    // (for example when codex-local or claude-local forwards proc.errorCode ahead of its own code).
    expect(resolveFailedAdapterResultErrorCode({ exitCode: null, errorFamily: "provider_quota" }, stderr)).toBe("adapter_failed");
    expect(resolveFailedAdapterResultErrorCode({ exitCode: 1, errorCode: SANDBOX_LOST_CODE, errorFamily: "provider_quota" }, stderr)).toBe("provider_quota");
    expect(resolveFailedAdapterResultErrorCode({ exitCode: 1, errorCode: SANDBOX_LOST_CODE, errorFamily: "refresh_token_invalidated" }, stderr)).toBe("refresh_token_invalidated");
    expect(resolveFailedAdapterResultErrorCode({ exitCode: 1, errorCode: SANDBOX_LOST_CODE, resultJson: { errorFamily: "model_refusal" } }, stderr)).toBe("model_refusal");

    // Authoritative nativeFinalization never enters sandbox_lost even if projected.
    expect(resolveFailedAdapterResultErrorCode({ exitCode: null, nativeFinalization: { terminal: { runTerminalState: "failed" } } }, stderr)).toBe("adapter_failed");
    expect(resolveFailedAdapterResultErrorCode({ exitCode: null, errorCode: SANDBOX_LOST_CODE, nativeFinalization: { terminal: { runTerminalState: "failed" } } }, stderr)).toBe("adapter_failed");
  });

  it("projects structured provider metadata onto process results without duplicating stderr or overriding typed codes", () => {
    expect(sandboxLostProcessResultEvidence({
      stderr: "",
      metadata: { sandboxLost: { reason: "Sandbox pod pc-abc no longer exists", workspaceExportable: false } },
    })).toEqual({
      errorCode: SANDBOX_LOST_CODE,
      stderrNote: `${SANDBOX_LOST_MARKER} Sandbox pod pc-abc no longer exists\n`,
    });
    expect(sandboxLostProcessResultEvidence({
      stderr,
      metadata: { sandboxLost: { reason: "Sandbox pod pc-abc was replaced", workspaceExportable: false } },
    })).toEqual({
      errorCode: SANDBOX_LOST_CODE,
      stderrNote: "",
    });
    expect(sandboxLostProcessResultEvidence({
      errorCode: "sandbox_disk_full",
      stderr: "",
      metadata: { sandboxLost: { reason: "Sandbox pod pc-abc no longer exists" } },
    })).toBeNull();
    expect(sandboxLostProcessResultEvidence({ stderr: "boom", metadata: {} })).toBeNull();
  });
});

describe("sandbox loss retry lane", () => {
  it("uses the same retry reason as run dispatch", () => {
    expect(SANDBOX_LOST_WAIT_RETRY_REASON).toBe(DISPATCH_SANDBOX_LOST_WAIT_RETRY_REASON);
    expect(SANDBOX_LOST_RETRY.retryReason).toBe(SANDBOX_LOST_WAIT_RETRY_REASON);
  });

  it("waits longer than the short transient retries and at least as long as a Runner update wait", () => {
    const transientWaitMs = BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS.reduce((total, delay) => total + delay, 0);
    expect(SANDBOX_LOST_RETRY.maxAttempts).toBeGreaterThan(BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS.length);
    expect(SANDBOX_LOST_RETRY.delayMs).toBeGreaterThan(Math.max(...BOUNDED_TRANSIENT_HEARTBEAT_RETRY_DELAYS_MS));
    expect(SANDBOX_LOST_RETRY.maxAttempts * SANDBOX_LOST_RETRY.delayMs)
      .toBeGreaterThanOrEqual(RUNNER_REVISION_MISMATCH_RETRY.maxAttempts * RUNNER_REVISION_MISMATCH_RETRY.delayMs);
    expect(SANDBOX_LOST_RETRY.maxAttempts * SANDBOX_LOST_RETRY.delayMs).toBeGreaterThan(transientWaitMs);
  });

  it("retries a sandbox lost during setup", () => {
    expect(isTransientWorkspacePreparationCode(SANDBOX_LOST_CODE)).toBe(true);
  });
});

describe("sandbox loss wait accounting", () => {
  const ledger = (failureRetries: number) => ({ executionRetryAccounting: { version: 1, failureRetries, maxTurnContinuations: 0 } });

  it("counts only consecutive sandbox-loss retries and never spends the failure budget", () => {
    const failed = { scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 1, contextSnapshot: ledger(1) };
    expect(executionRetryAttemptCount(failed, SANDBOX_LOST_WAIT_RETRY_REASON)).toBe(0);
    const waited = { scheduledRetryReason: SANDBOX_LOST_WAIT_RETRY_REASON, scheduledRetryAttempt: 4,
      contextSnapshot: { ...ledger(1), executionRetryAccounting: accountingForScheduledRetry(failed, SANDBOX_LOST_WAIT_RETRY_REASON, 4) } };
    expect(executionRetryAttemptCount(waited, SANDBOX_LOST_WAIT_RETRY_REASON)).toBe(4);
    expect(executionFailureRetryCount(waited)).toBe(1);
  });

  it("cannot erase prior infrastructure debits or spend more", () => {
    expect(executionFailureRetryCount({ scheduledRetryReason: SANDBOX_LOST_WAIT_RETRY_REASON, scheduledRetryAttempt: 20,
      contextSnapshot: { executionRetryAccounting: { version: 1, failureRetries: 2, maxTurnContinuations: 1 } },
    })).toBe(2);
  });
});

describe("sandbox loss recovery ownership", () => {
  it("keeps a resolved interaction continuation through a sandbox-loss wait", () => {
    const context = { interactionId: "interaction-1", interactionStatus: "answered", mutation: "interaction", retryReason: SANDBOX_LOST_WAIT_RETRY_REASON, wakeReason: "sandbox_lost_retry" };
    expect(isResolvedInteractionContinuationWakeContext(context)).toBe(true);
    expect(isResolvedInteractionContinuationWakeContext({ ...context, mutation: undefined })).toBe(false);
  });

  it("does not invent unknown provider actions after exhausted bootstrap retries", () => {
    expect(legacyExecutionNeedsReconciliation({ runtimeMode: "legacy", status: "failed", errorCode: SANDBOX_LOST_CODE, scheduledRetryAttempt: 2,
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } } as Parameters<typeof legacyExecutionNeedsReconciliation>[0])).toBe(false);
  });

  it("does not grant generic continuation another recovery budget", () => {
    expect(classifyContinuationFailure({ errorCode: SANDBOX_LOST_CODE } as unknown as Parameters<typeof classifyContinuationFailure>[0]))
      .toMatchObject({ kind: "non_retryable", maxAttempts: 0 });
  });
});
