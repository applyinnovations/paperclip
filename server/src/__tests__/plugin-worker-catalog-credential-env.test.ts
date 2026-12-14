import { describe, expect, it } from "vitest";
import { buildPluginWorkerEnv } from "../services/plugin-loader.js";

// Fork-owned (APP-1766, CTO decision on APP-2566 item 3): a distribution
// catalog's `workerCredentialEnv` must not inject host `*_API_KEY` values into
// plugin workers. Only the fixed, reviewed passthrough lists apply.
describe("buildPluginWorkerEnv catalog credential passthrough", () => {
  const instanceInfo = { deploymentMode: "authenticated", deploymentExposure: "public" };
  const processEnv = {
    TEST_PROVIDER_API_KEY: "fixture-provider-key",
    SECOND_PROVIDER_API_KEY: "fixture-second-key",
    OPENAI_API_KEY: "openai-token",
  };

  it("does not forward catalog-declared credentials to a verified distribution environment driver", () => {
    const env = buildPluginWorkerEnv({
      manifest: {
        capabilities: ["environment.drivers.register"],
        environmentDrivers: [{ driverKey: "fixture-tasks" }],
      },
      packageName: "@example/fixture-tasks",
      packagePath: null,
      verifiedDistribution: { workerCredentialEnv: ["TEST_PROVIDER_API_KEY", "SECOND_PROVIDER_API_KEY"] },
      instanceInfo,
      processEnv,
    });
    expect(env).not.toHaveProperty("TEST_PROVIDER_API_KEY");
    expect(env).not.toHaveProperty("SECOND_PROVIDER_API_KEY");
    // The reviewed model-provider passthrough is unchanged.
    expect(env).toMatchObject({ OPENAI_API_KEY: "openai-token" });
  });

  it("does not forward catalog-declared credentials to a plugin without the driver capability", () => {
    const env = buildPluginWorkerEnv({
      manifest: { capabilities: [] },
      verifiedDistribution: { workerCredentialEnv: ["TEST_PROVIDER_API_KEY"] },
      instanceInfo,
      processEnv,
    });
    expect(env).toEqual({
      PAPERCLIP_DEPLOYMENT_MODE: "authenticated",
      PAPERCLIP_DEPLOYMENT_EXPOSURE: "public",
    });
  });
});
