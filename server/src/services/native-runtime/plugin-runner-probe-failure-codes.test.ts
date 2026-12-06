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

import { probePluginRunnerEnvironment } from "./plugin-runner-probe.js";

const SECRET = "private-provider-text sk-fixture-token https://internal.example/path";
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
    expect(JSON.stringify(result)).not.toContain("private-provider-text");
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private-provider-text|sk-fixture|internal\.example/);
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

  it("keeps an unrecognized provider failure generic and secret-free", async () => {
    mocks.probe.mockRejectedValueOnce(Object.assign(new Error(`${SECRET} timed out`), { name: SECRET }));
    const result = await expectFailure("runner_hello_probe_failed");
    expect(warn.mock.calls[0][0]).toMatchObject({ errorName: "Error" });
    expect(Object.keys(warn.mock.calls[0][0] as object).sort()).toEqual(["agentId", "checkCode", "errorName", "runnerDigest", "runnerVersion"]);
    expect(result.checks[0].message).toBe("The selected plugin environment did not complete the Runner hello probe and confirmed cleanup. Check its runtime, account, and model access.");
  });

  it("does not log an unrecognized Runner version string", async () => {
    runnerTask.mockResolvedValueOnce({ ...description, runner: { version: SECRET, digest } });
    mocks.probe.mockRejectedValueOnce(new Error(SECRET));
    await probe();
    expect(warn.mock.calls[0][0]).toMatchObject({ runnerVersion: "unrecognized", runnerDigest: digest });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-provider-text");
  });
});
