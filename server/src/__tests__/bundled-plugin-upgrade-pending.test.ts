import { describe, expect, it, vi } from "vitest";
import { ensureBundledPlugins, type BundledPluginProvisionerDeps, type ResolvedBundledPlugin } from "../services/bundled-plugins.js";
import {
  BUNDLED_PLUGIN_CAPABILITY_APPROVAL_MESSAGE,
  BUNDLED_PLUGIN_UPGRADE_PENDING_MESSAGE,
} from "../services/bundled-plugin-upgrade-pending.js";

// Fork tests for APP-1641 and APP-1552, kept out of upstream's bundled-plugins.test.ts.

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

const WIDGET_PATH = "/app/packages/plugins/distribution/widget";
const WIDGET_DISTRIBUTION = {
  key: "widget",
  pluginKey: "acme.widget",
  version: "0.1.0",
  directory: "widget",
  digest: `sha256:${"a".repeat(64)}`,
  localPath: WIDGET_PATH,
  entrypoints: { worker: "dist/worker.js" },
};
const WIDGET: ResolvedBundledPlugin = { ...WIDGET_DISTRIBUTION, distribution: WIDGET_DISTRIBUTION };

function widgetManifest(capabilities: string[]) {
  return { id: "acme.widget", apiVersion: 1, version: "0.1.0", displayName: "acme.widget", description: "test", author: "test", categories: ["automation"], entrypoints: { worker: "dist/worker.js" }, capabilities };
}

function makeWidgetDeps(status: string, stored: string[], bundle: string[]): BundledPluginProvisionerDeps {
  const deps = makeDeps(status);
  vi.mocked(deps.registry.getByKey).mockResolvedValue({ id: "row-widget", pluginKey: "acme.widget", status, version: "0.1.0", packagePath: WIDGET_PATH, manifestJson: widgetManifest(stored) } as never);
  vi.mocked(deps.loader.loadManifest).mockResolvedValue(widgetManifest(bundle) as never);
  return deps;
}

describe("bundled plugin capability approval warning (APP-1552)", () => {
  it("warns with the added capabilities when a bundle needs approval", async () => {
    const deps = makeWidgetDeps("ready", ["issues.read"], ["issues.read", "issues.update"]);
    await ensureBundledPlugins([WIDGET], deps, { reinstallUninstalled: true });
    expect(deps.registry.update).toHaveBeenCalledWith("row-widget", expect.objectContaining({ status: "upgrade_pending" }));
    expect(deps.logger.warn).toHaveBeenCalledExactlyOnceWith(
      { pluginKey: "acme.widget", version: "0.1.0", addedCapabilities: ["issues.update"] },
      BUNDLED_PLUGIN_CAPABILITY_APPROVAL_MESSAGE,
    );
  });

  it("does not warn on a same-version rollback that adds nothing", async () => {
    const deps = makeWidgetDeps("upgrade_pending", ["issues.read", "issues.update"], ["issues.read"]);
    await ensureBundledPlugins([WIDGET], deps, { reinstallUninstalled: true });
    expect(deps.registry.update).toHaveBeenCalledExactlyOnceWith("row-widget", { version: "0.1.0", manifest: widgetManifest(["issues.read"]) });
    expect(deps.logger.warn).not.toHaveBeenCalled();
  });
});
