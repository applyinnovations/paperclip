import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import {
  changedDistributionEntries,
  createDistributionCatalogWatcher,
  distributionCatalogWatchEnabled,
  type DistributionCatalogWatcherDeps,
} from "../services/distribution-catalog-watch.js";
import {
  distributionBundleDigest,
  distributionPluginActivationGuard,
  readDistributionPluginCatalog,
  type DistributionPlugin,
} from "../services/distribution-plugin-catalog.js";
import { BUNDLED_PLUGIN_CATALOG } from "../services/bundled-plugins.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function manifest(id: string, version: string, capabilities: string[] = ["events.subscribe"]): PaperclipPluginManifestV1 {
  return {
    id,
    apiVersion: 1,
    version,
    displayName: id,
    description: id,
    author: "test",
    categories: ["automation"],
    capabilities,
    entrypoints: { worker: "dist/worker.js" },
  } as PaperclipPluginManifestV1;
}

/** A distribution directory whose bundles and catalog the test rewrites like the sync sidecar. */
function distribution() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "distribution-watch-"))); roots.push(root);
  const dir = path.join(root, "distribution");
  mkdirSync(dir);
  const manifests = new Map<string, PaperclipPluginManifestV1>();
  function bundle(key: string, version: string, directory: string, capabilities?: string[]) {
    const localPath = path.join(dir, directory);
    mkdirSync(path.join(localPath, "dist"), { recursive: true });
    writeFileSync(path.join(localPath, "package.json"), JSON.stringify({ name: key, version, paperclipPlugin: { manifest: "./dist/manifest.js", worker: "./dist/worker.js" } }));
    writeFileSync(path.join(localPath, "dist", "manifest.js"), `export default ${JSON.stringify(version)};`);
    writeFileSync(path.join(localPath, "dist", "worker.js"), "export default {};");
    manifests.set(localPath, manifest(key, version, capabilities));
    return { key, pluginKey: key, version, directory, digest: distributionBundleDigest(localPath) };
  }
  function publish(plugins: unknown[]) {
    // Atomic swap, as the sidecar does it.
    writeFileSync(path.join(dir, "catalog.json.tmp"), JSON.stringify({ schemaVersion: 1, plugins }));
    renameSync(path.join(dir, "catalog.json.tmp"), path.join(dir, "catalog.json"));
  }
  const read = () => readDistributionPluginCatalog(root, BUNDLED_PLUGIN_CATALOG);
  return { root, dir, manifests, bundle, publish, read };
}

type Row = { id: string; pluginKey: string; status: string; version: string; packagePath: string | null; manifestJson: PaperclipPluginManifestV1; lastError?: string | null };

function harness(d: ReturnType<typeof distribution>, rows: Row[]) {
  const byKey = new Map(rows.map((row) => [row.pluginKey, row]));
  const running = new Set(rows.filter((row) => row.status === "ready").map((row) => row.id));
  const calls: string[] = [];
  const deps: DistributionCatalogWatcherDeps = {
    provisioner: {
      registry: {
        getByKey: async (key) => (byKey.get(key) ? { ...byKey.get(key)! } : null),
        async update(id, data) {
          const row = [...byKey.values()].find((r) => r.id === id)!;
          if (data.version) row.version = data.version;
          if (data.manifest) row.manifestJson = data.manifest;
          if (data.packagePath) row.packagePath = data.packagePath;
          if (data.status) row.status = data.status;
        },
        async updateStatus(id, input) {
          const row = [...byKey.values()].find((r) => r.id === id)!;
          row.status = input.status; row.lastError = input.lastError;
        },
      },
      loader: {
        async installPlugin({ localPath }) {
          const m = d.manifests.get(localPath)!;
          byKey.set(m.id, { id: `id-${m.id}`, pluginKey: m.id, status: "installed", version: m.version, packagePath: localPath, manifestJson: m });
          return { manifest: m };
        },
        loadManifest: async (localPath) => d.manifests.get(localPath) ?? null,
      },
      lifecycle: {
        async load(id) {
          calls.push(`load ${id}`);
          const row = [...byKey.values()].find((r) => r.id === id)!;
          row.status = "ready"; running.add(id);
        },
      },
    },
    provisionOptions: { reinstallUninstalled: false },
    workers: { isRunning: (id) => running.has(id) },
    restartWorker: async (id) => { calls.push(`restart ${id}`); },
    activate: async (id) => { calls.push(`activate ${id}`); running.add(id); },
    deactivate: async (id) => { calls.push(`deactivate ${id}`); running.delete(id); },
    recordUpgrade: vi.fn(async () => undefined),
  };
  return { deps, byKey, calls };
}

describe("distribution catalog watch", () => {
  it("is off unless PAPERCLIP_DISTRIBUTION_CATALOG_WATCH is true", () => {
    expect(distributionCatalogWatchEnabled({})).toBe(false);
    expect(distributionCatalogWatchEnabled({ PAPERCLIP_DISTRIBUTION_CATALOG_WATCH: "1" })).toBe(false);
    expect(distributionCatalogWatchEnabled({ PAPERCLIP_DISTRIBUTION_CATALOG_WATCH: "true" })).toBe(true);
  });

  it("acts only on selected keys whose digest, version or directory changed", () => {
    const base = { pluginKey: "a", version: "1.0.0", directory: "a", digest: `sha256:${"1".repeat(64)}`, localPath: "/x", entrypoints: { worker: "w" } };
    const prev: DistributionPlugin[] = [{ ...base, key: "a" }, { ...base, key: "b", pluginKey: "b", directory: "b" }];
    const next: DistributionPlugin[] = [
      { ...base, key: "a", digest: `sha256:${"2".repeat(64)}`, directory: "a-2" },
      { ...base, key: "b", pluginKey: "b", directory: "b" },
      { ...base, key: "c", pluginKey: "c", directory: "c" },
    ];
    expect(changedDistributionEntries(prev, next, ["a", "b"]).map((e) => e.key)).toEqual(["a"]);
    expect(changedDistributionEntries(prev, next, ["a", "b", "c"]).map((e) => e.key)).toEqual(["a", "c"]);
  });

  it("upgrades a running plugin in place: package rebound, worker restarted, activity recorded", async () => {
    const d = distribution();
    const v1 = d.bundle("acme.widget", "1.0.0", "acme.widget-1");
    d.publish([v1]);
    const initial = d.read();
    const { deps, byKey, calls } = harness(d, [{
      id: "p1", pluginKey: "acme.widget", status: "ready", version: "1.0.0",
      packagePath: initial[0]!.localPath, manifestJson: d.manifests.get(initial[0]!.localPath)!,
    }]);
    const watcher = createDistributionCatalogWatcher({ catalogRoot: d.root, initial, selectedKeys: ["acme.widget"], deps, logger });
    const guard = distributionPluginActivationGuard(d.root, () => watcher.entries(), ["acme.widget"]);

    const v2 = d.bundle("acme.widget", "1.1.0", "acme.widget-2");
    d.publish([v2]);
    await watcher.reload();

    const row = byKey.get("acme.widget")!;
    expect(row).toMatchObject({ status: "ready", version: "1.1.0", packagePath: path.join(d.dir, "acme.widget-2") });
    expect(calls).toEqual(["restart p1"]);
    expect(deps.recordUpgrade).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: "p1", key: "acme.widget", fromVersion: "1.0.0", toVersion: "1.1.0", fromDigest: v1.digest, toDigest: v2.digest, status: "ready",
    }));
    // The activation guard follows the live catalog: new bundle in, old bundle out.
    expect(() => guard({ pluginKey: "acme.widget", packageRoot: path.join(d.dir, "acme.widget-2"), manifest: row.manifestJson })).not.toThrow();
    expect(() => guard({ pluginKey: "acme.widget", packageRoot: path.join(d.dir, "acme.widget-1") })).toThrow(/absent or not selected/);
  });

  it("holds a bundle that adds capabilities in upgrade_pending and stops the old worker", async () => {
    const d = distribution();
    d.publish([d.bundle("acme.widget", "1.0.0", "acme.widget-1")]);
    const initial = d.read();
    const { deps, byKey, calls } = harness(d, [{
      id: "p1", pluginKey: "acme.widget", status: "ready", version: "1.0.0",
      packagePath: initial[0]!.localPath, manifestJson: d.manifests.get(initial[0]!.localPath)!,
    }]);
    const watcher = createDistributionCatalogWatcher({ catalogRoot: d.root, initial, selectedKeys: ["acme.widget"], deps, logger });

    d.publish([d.bundle("acme.widget", "2.0.0", "acme.widget-2", ["events.subscribe", "http.outbound"])]);
    await watcher.reload();

    expect(byKey.get("acme.widget")).toMatchObject({ status: "upgrade_pending", version: "2.0.0" });
    expect(calls).toEqual(["deactivate p1"]);
    expect(deps.recordUpgrade).toHaveBeenCalledWith(expect.objectContaining({ status: "upgrade_pending", toVersion: "2.0.0" }));
  });

  it("never installs a key the server did not select at boot", async () => {
    const d = distribution();
    d.publish([]);
    const { deps, byKey, calls } = harness(d, []);
    const watcher = createDistributionCatalogWatcher({ catalogRoot: d.root, initial: d.read(), selectedKeys: ["kubernetes"], deps, logger });

    d.publish([d.bundle("acme.widget", "1.0.0", "acme.widget-1")]);
    await watcher.reload();

    expect(byKey.size).toBe(0);
    expect(calls).toEqual([]);
    expect(deps.recordUpgrade).not.toHaveBeenCalled();
  });

  it("installs and activates a selected key that arrives after boot", async () => {
    const d = distribution();
    d.publish([]);
    const { deps, byKey, calls } = harness(d, []);
    const watcher = createDistributionCatalogWatcher({ catalogRoot: d.root, initial: d.read(), selectedKeys: ["acme.widget"], deps, logger });

    d.publish([d.bundle("acme.widget", "1.0.0", "acme.widget-1")]);
    await watcher.reload();

    expect(byKey.get("acme.widget")).toMatchObject({ status: "ready", version: "1.0.0" });
    expect(calls).toEqual(["load id-acme.widget"]);
    expect(deps.recordUpgrade).toHaveBeenCalledWith(expect.objectContaining({ fromVersion: null, toVersion: "1.0.0" }));
  });

  it("keeps the last good catalog when a re-read fails verification", async () => {
    const d = distribution();
    d.publish([d.bundle("acme.widget", "1.0.0", "acme.widget-1")]);
    const initial = d.read();
    const { deps, calls } = harness(d, []);
    const watcher = createDistributionCatalogWatcher({ catalogRoot: d.root, initial, selectedKeys: ["acme.widget"], deps, logger });

    const v2 = d.bundle("acme.widget", "1.1.0", "acme.widget-2");
    writeFileSync(path.join(d.dir, "acme.widget-2", "dist", "worker.js"), "tampered();");
    d.publish([v2]);
    await watcher.reload();

    expect(watcher.entries()).toBe(initial);
    expect(calls).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ err: expect.stringMatching(/digest mismatch/) }), expect.stringMatching(/keeping the last good catalog/));
  });

  it("applies a catalog swapped in on disk once watching", async () => {
    const d = distribution();
    d.publish([d.bundle("acme.widget", "1.0.0", "acme.widget-1")]);
    const initial = d.read();
    const { deps, byKey } = harness(d, [{
      id: "p1", pluginKey: "acme.widget", status: "ready", version: "1.0.0",
      packagePath: initial[0]!.localPath, manifestJson: d.manifests.get(initial[0]!.localPath)!,
    }]);
    const watcher = createDistributionCatalogWatcher({ catalogRoot: d.root, initial, selectedKeys: ["acme.widget"], deps, logger, debounceMs: 20 });
    watcher.watch();
    try {
      d.publish([d.bundle("acme.widget", "1.2.0", "acme.widget-3")]);
      await vi.waitFor(async () => {
        await watcher.idle();
        expect(byKey.get("acme.widget")?.version).toBe("1.2.0");
      }, { timeout: 5_000 });
    } finally {
      watcher.close();
    }
  });
});
