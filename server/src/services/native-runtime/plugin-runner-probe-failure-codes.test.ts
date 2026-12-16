import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterEnvironmentTestContext } from "@paperclipai/adapter-utils";
import { logger } from "../../middleware/logger.js";

const mocks = vi.hoisted(() => ({ probe: vi.fn(), credentials: vi.fn() }));

vi.mock("../../vendor/paperclip-runner/index.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../vendor/paperclip-runner/index.js")>(),
  probeNativeRunnerEnvironment: mocks.probe,
}));
vi.mock("./plugin-runner-credentials.js", () => ({ preparePluginRunnerCredentials: mocks.credentials }));
vi.mock("./plugin-runner-task.js", async importOriginal => ({
  ...await importOriginal<typeof import("./plugin-runner-task.js")>(),
  createPluginRunnerTaskOwner: () => ({ driver: { prepareLaunch: vi.fn() } }),
}));

import { assertHarnessTestPassed } from "../agent-harness-verification.js";
import { probePluginRunnerEnvironment } from "./plugin-runner-probe.js";
import { antigravityAdmissionReceiptMismatch, pluginRunnerProbeFailure, pluginRunnerProbeProgress } from "./plugin-runner-probe-failure.js";

const SECRET = "private-provider-text sk-fixture-token https://internal.example/path";
// Whitespace-free, identifier-shaped values that a character filter would accept.
const TOKEN = "sk_fixtureCredential123";
const genericMessage = "The selected plugin environment did not complete the Runner hello probe and confirmed cleanup. Check its runtime, account, and model access.";
function withProviderFailure(error: Error, category: string) {
  return Object.assign(error, { providerFailure: {
    schema: "paperclip.provider-failure.v1", provider: "codex", phase: "turn", category,
    retryability: "unknown", message: SECRET, requestId: TOKEN,
  } });
}
const digest = `sha256:${"b".repeat(64)}`;
const description = { kind: "description", launchPreparationVersion: 1, projectAuthCheckVersion: 1, taskId: "probe-task",
  runner: { version: "2026.12.1", digest } };

describe("plugin Runner probe failure codes", () => {
  const runnerTask = vi.fn();
  let warn: ReturnType<typeof vi.spyOn>;
  const context = () => ({
    companyId: "company-1", adapterType: "paperclip_runner", config: { provider: "codex", model: "fixture-model" },
    executionTarget: { kind: "remote", transport: "sandbox", remoteCwd: ".", leaseId: "probe-lease",
      runnerTaskProbe: { runId: "probe-run", sessionId: "probe-session" }, runnerTask },
  }) as unknown as AdapterEnvironmentTestContext;
  const probe = () => probePluginRunnerEnvironment(context(), { identity: "id", accountIdentity: "session", agentId: "agent-1" });
  const expectFailure = async (code: string, runner = true) => {
    const result = await probe();
    expect(result).toMatchObject({ status: "fail", checks: [{ code, level: "error" }] });
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: "agent-1", checkCode: code,
      ...(runner ? { runnerVersion: "2026.12.1", runnerDigest: digest } : {}) }), "Plugin Runner probe failed");
    const output = JSON.stringify([result, warn.mock.calls]);
    expect(output).not.toMatch(/private-provider-text|sk-fixture|internal\.example|providerFailure|requestId/);
    expect(output).not.toContain(TOKEN);
    return result;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    warn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    runnerTask.mockResolvedValue(description);
    mocks.credentials.mockResolvedValue({ credential: { type: "provider-env", provider: "codex", environment: {} } });
    mocks.probe.mockImplementation(async input => {
      await input.onCleanupConfirmed?.();
      return { provider: "codex", providerDriver: "codex_app_server", effectiveModel: "fixture-model", helloProbePassed: true };
    });
  });
  afterEach(() => { warn.mockRestore(); });

  it("passes without a failure warning", async () => {
    expect(await probe()).toMatchObject({ status: "pass" });
    expect(warn).not.toHaveBeenCalled();
  });

  describe.each(["direct", "wrapped"])("%s provider errors", form => {
    it.each([
      ["model_unavailable", "runner_hello_probe_model_unavailable", "harness_model_unavailable",
        "Your account does not have access to the selected model."],
      ["authentication", "runner_hello_probe_auth_required", "harness_auth_failed",
        "Your sign-in could not be verified. Please sign in again."],
      ["permission", "runner_hello_probe_permission", "harness_test_failed",
        "Your account does not have permission to make this request."],
      ["quota_exhausted", "runner_hello_probe_quota_exhausted", "harness_test_failed",
        "Your account has no usage remaining. Check your plan's limits or available credits."],
      ["rate_limit", "runner_hello_probe_rate_limit", "harness_test_failed",
        "Your account is temporarily rate limited. Please wait before trying again."],
      ["overloaded", "runner_hello_probe_overloaded", "harness_test_failed",
        "The provider is temporarily unavailable. Please try again shortly."],
      ["timeout", "runner_hello_probe_timeout", "harness_probe_timed_out",
        "The provider did not respond in time. Please try again."],
    ])("reports %s to the user, log and harness", async (category, code, harnessCode, message) => {
      const error = withProviderFailure(new Error(SECRET), category);
      mocks.probe.mockRejectedValueOnce(form === "wrapped" ? new Error(TOKEN, { cause: error }) : error);
      const result = await expectFailure(code);
      expect(result.checks).toEqual([{ code, level: "error", message }]);
      expect(warn.mock.calls[0][0]).toEqual({
        agentId: "agent-1", checkCode: code, errorName: "Error", runnerVersion: "2026.12.1", runnerDigest: digest,
      });
      expect(() => assertHarnessTestPassed(result)).toThrow(expect.objectContaining({ code: harnessCode, checkCodes: [code] }));
    });
  });

  it("keeps setup errors generic even with a provider failure", () => {
    const result = pluginRunnerProbeFailure({ error: withProviderFailure(new Error(SECRET), "authentication"),
      progress: pluginRunnerProbeProgress(), testedAt: new Date().toISOString() });
    expect(result.checks).toEqual([{ code: "runner_hello_probe_failed", level: "error", message: genericMessage }]);
  });

  it.each([
    ["describe", "runner_describe_unavailable"],
    ["credentials", "runner_credentials_unavailable"],
    ["Native provider hello probe timed out.", "runner_hello_probe_timed_out"],
    ["runnerd exited before provider startup", "runner_exited_before_admission"],
  ])("prioritizes %s over a structured provider failure", async (reason, code) => {
    const step = reason === "describe" ? runnerTask : reason === "credentials" ? mocks.credentials : mocks.probe;
    step.mockRejectedValueOnce(withProviderFailure(new Error(reason), "authentication"));
    await expectFailure(code, reason !== "describe");
  });

  it("reports an unavailable Runner describe", async () => {
    runnerTask.mockRejectedValueOnce(new Error(SECRET));
    await expectFailure("runner_describe_unavailable", false);
  });

  it("reports a Runner without launch preparation v1", async () => {
    runnerTask.mockResolvedValueOnce({ ...description, launchPreparationVersion: undefined });
    await expectFailure("runner_describe_unavailable", false);
  });

  it("reports failed credential preparation", async () => {
    mocks.credentials.mockRejectedValueOnce(new TypeError(SECRET));
    await expectFailure("runner_credentials_unavailable");
    expect(warn.mock.calls[0][0]).toMatchObject({ errorName: "TypeError" });
  });

  it("reports a probe timeout", async () => {
    mocks.probe.mockRejectedValueOnce(new Error("Native provider hello probe timed out."));
    await expectFailure("runner_hello_probe_timed_out");
  });

  it("reports a PRP command timeout as a probe timeout", async () => {
    mocks.probe.mockRejectedValueOnce(new Error("runner_command_timeout: PRP command session.open timed out (stalled)"));
    await expectFailure("runner_hello_probe_timed_out");
  });

  it("reports a Runner that exited before admission", async () => {
    mocks.probe.mockRejectedValueOnce(new Error("wrapped", { cause: new Error("runnerd exited before provider startup") }));
    await expectFailure("runner_exited_before_admission");
  });

  it.each([
    ["unstructured timeout", Object.assign(new Error(`${SECRET} timed out`), { name: SECRET })],
    ["unstructured model error", new Error(`model_not_found ${SECRET}`)],
    ["unknown category", withProviderFailure(new Error(SECRET), "unknown")],
  ] as const)("keeps an %s generic and secret-free", async (_, error) => {
    mocks.probe.mockRejectedValueOnce(error);
    const result = await expectFailure("runner_hello_probe_failed");
    expect(warn.mock.calls[0][0]).toMatchObject({ errorName: "Error" });
    expect(Object.keys(warn.mock.calls[0][0] as object).sort()).toEqual(["agentId", "checkCode", "errorName", "runnerDigest", "runnerVersion"]);
    expect(result.checks[0].message).toBe(genericMessage);
  });

  it("does not log an unrecognized Runner version string", async () => {
    runnerTask.mockResolvedValueOnce({ ...description, runner: { version: SECRET, digest } });
    mocks.probe.mockRejectedValueOnce(new Error(SECRET));
    await probe();
    expect(warn.mock.calls[0][0]).toMatchObject({ runnerVersion: "unrecognized", runnerDigest: digest });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-provider-text");
  });

  it("labels an error by class, not by a token-shaped name", async () => {
    mocks.probe.mockRejectedValueOnce(Object.assign(new Error("hidden"), { name: TOKEN }));
    await expectFailure("runner_hello_probe_failed");
    expect(warn.mock.calls[0][0]).toMatchObject({ errorName: "Error" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
  });

  it("does not log a token-shaped error class name", async () => {
    const Named = { [TOKEN]: class extends Error {} }[TOKEN]!;
    mocks.credentials.mockRejectedValueOnce(new Named("hidden"));
    await expectFailure("runner_credentials_unavailable");
    expect(warn.mock.calls[0][0]).toMatchObject({ errorName: "Error" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
  });

  it("labels a non-error rejection with a fixed value", async () => {
    mocks.probe.mockRejectedValueOnce({ name: TOKEN, constructor: { name: TOKEN } });
    await expectFailure("runner_hello_probe_failed");
    expect(warn.mock.calls[0][0]).toMatchObject({ errorName: "non_error" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
  });

  it.each([TOKEN, `1.2.3-${TOKEN.replace(/_/g, "")}`, `1.2.3+${TOKEN.replace(/_/g, "")}`, "12345678.0.0"])(
    "does not log Runner version %s beyond its numeric core", async version => {
      runnerTask.mockResolvedValueOnce({ ...description, runner: { version, digest } });
      mocks.probe.mockRejectedValueOnce(new Error("hidden"));
      await probe();
      const fields = warn.mock.calls[0][0] as { runnerVersion: string };
      expect(fields.runnerVersion).toMatch(/^(\d+\.\d+\.\d+|unrecognized)$/);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/fixtureCredential|12345678/);
    });

  it("logs the numeric core of a prerelease Runner version", async () => {
    runnerTask.mockResolvedValueOnce({ ...description, runner: { version: "2026.12.1-rc.2", digest } });
    mocks.probe.mockRejectedValueOnce(new Error("hidden"));
    await probe();
    expect(warn.mock.calls[0][0]).toMatchObject({ runnerVersion: "2026.12.1", runnerDigest: digest });
  });

  it("names only the mismatched Antigravity receipt fields", () => {
    const receipt = { provider: "acpx", providerDriver: "acpx_runtime", effectiveModel: "fixture-model",
      sessionAdmissionPassed: true, admissionOnly: true, helloProbePassed: false };
    expect(antigravityAdmissionReceiptMismatch(receipt, "fixture-model").fields).toEqual([]);
    expect(antigravityAdmissionReceiptMismatch({ ...receipt, effectiveModel: TOKEN, sessionAdmissionPassed: false }, "fixture-model").fields)
      .toEqual(["effectiveModel", "sessionAdmissionPassed"]);
  });

  it("reports a mismatched Antigravity admission receipt by field name only", () => {
    const error = antigravityAdmissionReceiptMismatch({ provider: "acpx", providerDriver: "acpx_runtime", effectiveModel: TOKEN,
      sessionAdmissionPassed: true, admissionOnly: true, helloProbePassed: false }, "fixture-model");
    withProviderFailure(error, "authentication");
    const progress = { ...pluginRunnerProbeProgress(), stage: "probe" as const, runner: description.runner };
    const result = pluginRunnerProbeFailure({ error, progress, agentId: "agent-1", testedAt: new Date().toISOString() });
    expect(result).toMatchObject({ status: "fail", checks: [{ code: "antigravity_admission_receipt_mismatch", level: "error",
      message: expect.stringContaining("Mismatched receipt fields: effectiveModel.") }] });
    expect(warn).toHaveBeenCalledExactlyOnceWith({ agentId: "agent-1", checkCode: "antigravity_admission_receipt_mismatch",
      errorName: "AdmissionReceiptMismatchError", mismatchedReceiptFields: ["effectiveModel"], runnerVersion: "2026.12.1", runnerDigest: digest },
    "Plugin Runner probe failed");
    expect(JSON.stringify([result, warn.mock.calls])).not.toContain(TOKEN);
  });
});
