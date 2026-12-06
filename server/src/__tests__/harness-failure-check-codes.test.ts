import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterEnvironmentTestResult } from "@paperclipai/adapter-utils";
import { assertHarnessTestPassed } from "../services/agent-harness-verification.js";
import { createAgentLifecycleEffects } from "../services/agent-lifecycle.js";
import { harnessFailureCheckCodes, lifecycleFailureCheckCodes } from "../services/harness-failure-check-codes.js";
import { logger } from "../middleware/logger.js";

const result = (checks: AdapterEnvironmentTestResult["checks"]): AdapterEnvironmentTestResult =>
  ({ adapterType: "paperclip_runner", status: "fail", testedAt: new Date().toISOString(), checks });
const failure = (input: AdapterEnvironmentTestResult): unknown => {
  try { assertHarnessTestPassed(input); } catch (error) { return error; }
  return expect.fail("Expected verification to fail");
};

afterEach(() => { vi.restoreAllMocks(); });

describe("plugin Runner probe codes in harness verification", () => {
  it.each([
    ["runner_hello_probe_timed_out", "harness_probe_timed_out"],
    ["runner_describe_unavailable", "harness_test_failed"],
    ["runner_credentials_unavailable", "harness_test_failed"],
    ["runner_exited_before_admission", "harness_test_failed"],
    ["antigravity_admission_receipt_mismatch", "harness_test_failed"],
  ])("maps %s to %s and attaches the check code", (checkCode, code) => {
    expect(failure(result([{ code: checkCode, level: "error", message: "private provider detail" }])))
      .toMatchObject({ code, checkCodes: [checkCode], message: "The harness test failed" });
  });

  it("attaches only failed, identifier-shaped check codes", () => {
    expect(harnessFailureCheckCodes(result([
      { code: "runner_exited_before_admission", level: "error", message: "private" },
      { code: "runner_exited_before_admission", level: "warn", message: "private" },
      { code: "private provider detail", level: "error", message: "private" },
      { code: "runner_environment_ready", level: "info", message: "ready" },
    ]))).toEqual({ checkCodes: ["runner_exited_before_admission"] });
  });

  it("reads check codes from an error's cause chain, identifier-shaped only", () => {
    const error = new Error("outer", { cause: Object.assign(new Error("inner"), { checkCodes: ["runner_describe_unavailable", "sk live token", 7] }) });
    expect(lifecycleFailureCheckCodes(error)).toEqual({ checkCodes: ["runner_describe_unavailable"] });
    expect(lifecycleFailureCheckCodes(new Error("none"))).toEqual({});
    expect(lifecycleFailureCheckCodes(Object.assign(new Error("bad"), { checkCodes: ["has space"] }))).toEqual({});
  });

  it("logs failed harness check codes on the lifecycle failure line without check messages", () => {
    const log = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const context = { stage: "host" as const, agentId: "agent", phase: "verifying" as const, operationId: "operation", version: 3 };
    createAgentLifecycleEffects().reportFailure(context, failure(result([
      { code: "runner_exited_before_admission", level: "error", message: "private provider detail" },
      { code: "private provider detail", level: "error", message: "private" },
      { code: "runner_environment_ready", level: "info", message: "ready" },
    ])));
    expect(log).toHaveBeenCalledExactlyOnceWith({ ...context, failureCode: "harness_test_failed", errorNames: ["Error"],
      checkCodes: ["runner_exited_before_admission"] }, "Agent lifecycle operation failed");
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
  });
});
