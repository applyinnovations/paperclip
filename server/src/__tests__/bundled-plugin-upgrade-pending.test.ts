import { describe, expect, it, vi } from "vitest";
import { ensureBundledPlugins, type BundledPluginProvisionerDeps, type ResolvedBundledPlugin } from "../services/bundled-plugins.js";
import { BUNDLED_PLUGIN_UPGRADE_PENDING_MESSAGE } from "../services/bundled-plugin-upgrade-pending.js";

// Fork tests for APP-1641, kept out of upstream's bundled-plugins.test.ts.

const K8S: ResolvedBundledPlugin = {
  key: "kubernetes",
  pluginKey: "paperclip.kubernetes-sandbox-provider",
  localPath: "/app/packages/plugins/sandbox-providers/kubernetes",
};

function makeDeps(status: string): BundledPluginProvisionerDeps {
  const manifest = { id: K8S.pluginKey, apiVersion: 1, version: "0.1.0", capabilities: [] };
  return {
    registry: {
      getByKey: vi.fn(async () => ({ id: "row-1", pluginKey: K8S.pluginKey, status, version: "0.1.0", manifestJson: manifest })),
      update: vi.fn(async () => undefined),
      updateStatus: vi.fn(async () => undefined),
    } as unknown as BundledPluginProvisionerDeps["registry"],
    loader: {
      installPlugin: vi.fn(async () => ({ manifest: { id: K8S.pluginKey } })),
      loadManifest: vi.fn(async () => manifest),
    } as unknown as BundledPluginProvisionerDeps["loader"],
    lifecycle: { load: vi.fn(async () => undefined) },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    bundleManifestExists: () => true,
  };
}

describe("ensureBundledPlugins upgrade_pending reporting (APP-1641)", () => {
  it("logs an error when a bundled plugin stays in upgrade_pending after boot", async () => {
    const deps = makeDeps("upgrade_pending");
    await ensureBundledPlugins([K8S], deps, { reinstallUninstalled: true });
    expect(deps.logger.error).toHaveBeenCalledExactlyOnceWith(
      { pluginId: "row-1", pluginKey: K8S.pluginKey, previousStatus: "upgrade_pending" },
      BUNDLED_PLUGIN_UPGRADE_PENDING_MESSAGE,
    );
  });

  it("does not log the upgrade_pending error for a bundled plugin that boots ready", async () => {
    const deps = makeDeps("ready");
    await ensureBundledPlugins([K8S], deps, { reinstallUninstalled: true });
    expect(deps.logger.error).not.toHaveBeenCalled();
  });
});
