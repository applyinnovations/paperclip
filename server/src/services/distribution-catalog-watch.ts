/**
 * PAPERCLIP_DISTRIBUTION_CATALOG_WATCH: a distribution catalog that can change
 * while the server runs.
 *
 * Without it, `distribution/catalog.json` (doc/plugins/DISTRIBUTION-PLUGINS.md)
 * is read once at boot, so a new plugin bundle needs a new server process. With
 * it set to `true`, the server watches the catalog's directory and, on a
 * change (debounced):
 *
 * 1. re-reads the catalog with the same checks as boot
 *    (`readDistributionPluginCatalog`: schema, bundle digest, prebuilt
 *    entrypoints). A catalog that fails them is logged and ignored, and the
 *    last good catalog stays in force;
 * 2. selects the entries whose digest, version or directory changed, among
 *    the keys this process selected at boot (`plugins.autoInstall` or
 *    `PAPERCLIP_PLUGIN_AUTO_INSTALL`). A key outside that selection is never
 *    installed, and a removed entry is never uninstalled;
 * 3. hands each one to the boot path (`ensureBundledPlugins`), which checks
 *    the manifest's identity and version, rebinds the package path and, when
 *    the bundle adds capabilities, persists `upgrade_pending` in the same
 *    write; then restarts a `ready` plugin's worker from the new bundle, or
 *    stops the old worker of a plugin now awaiting approval, as boot would
 *    not have started it;
 * 4. records a `plugin.upgraded` activity for the change.
 *
 * Whatever writes the catalog must write each bundle to a new directory and
 * swap `catalog.json` in with a rename, so a reader never sees a half-written
 * bundle and a running worker keeps its files. Unset, nothing here runs.
 */
import { watch, type FSWatcher } from "node:fs";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { companies, type Db } from "@paperclipai/db";
import { logger as rootLogger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { publishGlobalLiveEvent } from "./live-events.js";
import type { PluginLifecycleManager } from "./plugin-lifecycle.js";
import type { PluginLoader } from "./plugin-loader.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import {
  distributionPluginsRoot,
  readDistributionPluginCatalog,
  type DistributionPlugin,
} from "./distribution-plugin-catalog.js";
import {
  BUNDLED_PLUGIN_CATALOG,
  ensureBundledPlugins,
  type BundledPluginProvisionerDeps,
  type ResolvedBundledPlugin,
} from "./bundled-plugins.js";

export const DISTRIBUTION_CATALOG_WATCH_ENV = "PAPERCLIP_DISTRIBUTION_CATALOG_WATCH";
/** Activity system actor id and `details.source` of every change the watcher makes. */
export const DISTRIBUTION_CATALOG_SOURCE = "plugin-distribution-catalog";
const DEFAULT_DEBOUNCE_MS = 1_000;

export function distributionCatalogWatchEnabled(env: Record<string, string | undefined>): boolean {
  return env[DISTRIBUTION_CATALOG_WATCH_ENV]?.trim().toLowerCase() === "true";
}

/**
 * Entries of `next` the server must act on: selected at boot, and new or
 * changed in digest, version or directory since `previous`.
 */
export function changedDistributionEntries(
  previous: readonly DistributionPlugin[],
  next: readonly DistributionPlugin[],
  selectedKeys: readonly string[],
): DistributionPlugin[] {
  const selected = new Set(selectedKeys);
  return next.filter((entry) => {
    if (!selected.has(entry.key)) return false;
    const before = previous.find((candidate) => candidate.key === entry.key);
    return !before
      || before.digest !== entry.digest
      || before.version !== entry.version
      || before.directory !== entry.directory;
  });
}

type Logger = Pick<typeof rootLogger, "info" | "warn" | "error">;

interface PluginRow {
  id: string;
  pluginKey: string;
  status: string;
  version: string;
  packagePath?: string | null;
  manifestJson: PaperclipPluginManifestV1;
}

export interface DistributionPluginUpgrade {
  pluginId: string;
  pluginKey: string;
  key: string;
  fromVersion: string | null;
  toVersion: string;
  fromDigest: string | null;
  toDigest: string;
  status: string;
}

export interface DistributionCatalogWatcherDeps {
  provisioner: Omit<BundledPluginProvisionerDeps, "registry" | "logger"> & {
    registry: BundledPluginProvisionerDeps["registry"] & {
      getByKey(pluginKey: string): Promise<PluginRow | null>;
    };
  };
  /** Same options boot passes to `ensureBundledPlugins`. */
  provisionOptions: { reinstallUninstalled: boolean; preservePackagePath?: boolean };
  workers: { isRunning(pluginId: string): boolean };
  /** Deactivate and reactivate a running `ready` plugin, re-reading its package. */
  restartWorker(pluginId: string): Promise<void>;
  /** Activate a `ready` plugin with no running worker. */
  activate(pluginId: string): Promise<void>;
  /** Stop a plugin's worker and runtime registrations without a status change. */
  deactivate(pluginId: string, pluginKey: string): Promise<void>;
  recordUpgrade(upgrade: DistributionPluginUpgrade): Promise<void>;
}

export interface DistributionCatalogWatcher {
  /** The catalog in force: the boot catalog, then the last good re-read. */
  entries(): readonly DistributionPlugin[];
  /** Watch the catalog directory and apply changes, debounced. */
  watch(): void;
  /** Re-read the catalog now and apply changed entries (queued). */
  reload(): Promise<void>;
  /** Resolves once every queued re-read has finished. */
  idle(): Promise<void>;
  close(): void;
}

export function createDistributionCatalogWatcher(opts: {
  catalogRoot: string;
  initial: readonly DistributionPlugin[];
  /** Catalog keys this process selected at boot; nothing else is acted on. */
  selectedKeys: readonly string[];
  deps: DistributionCatalogWatcherDeps;
  logger?: Logger;
  debounceMs?: number;
  read?: (catalogRoot: string) => DistributionPlugin[];
}): DistributionCatalogWatcher {
  const { catalogRoot, deps, selectedKeys } = opts;
  const log = opts.logger ?? rootLogger.child({ service: DISTRIBUTION_CATALOG_SOURCE });
  const debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const read = opts.read ?? ((root: string) => readDistributionPluginCatalog(root, BUNDLED_PLUGIN_CATALOG));
  const directory = distributionPluginsRoot(catalogRoot);
  let current: readonly DistributionPlugin[] = opts.initial;
  let watcher: FSWatcher | null = null;
  let debounceTimer: NodeJS.Timeout | null = null;
  let closed = false;
  let queue: Promise<void> = Promise.resolve();

  async function applyEntry(entry: DistributionPlugin, previous: DistributionPlugin | undefined): Promise<void> {
    const context = { key: entry.key, pluginKey: entry.pluginKey, toVersion: entry.version, toDigest: entry.digest };
    const registry = deps.provisioner.registry;
    const before = await registry.getByKey(entry.pluginKey);
    const install: ResolvedBundledPlugin = {
      key: entry.key,
      pluginKey: entry.pluginKey,
      localPath: entry.localPath,
      distribution: entry,
    };
    await ensureBundledPlugins([install], { ...deps.provisioner, logger: log }, deps.provisionOptions);
    const after = await registry.getByKey(entry.pluginKey);
    if (!after) {
      log.error(context, "distribution plugin is not in the registry after reconciling the new catalog entry");
      return;
    }
    const running = deps.workers.isRunning(after.id);
    if (after.status === "ready") {
      // A plugin that was ready and running still runs the old bundle; a new
      // install was activated by the provisioner; an errored one was reset.
      if (before && before.status === "ready" && running) await deps.restartWorker(after.id);
      else if (!running) await deps.activate(after.id);
    } else if (running) {
      // upgrade_pending (new capabilities) or disabled: boot would not start it.
      await deps.deactivate(after.id, after.pluginKey);
    }
    const changed = !before
      || before.version !== after.version
      || before.packagePath !== after.packagePath
      || before.status !== after.status;
    if (!changed) {
      log.info({ ...context, status: after.status }, "distribution catalog entry changed; the plugin was already current");
      return;
    }
    const upgrade: DistributionPluginUpgrade = {
      pluginId: after.id,
      pluginKey: after.pluginKey,
      key: entry.key,
      fromVersion: before?.version ?? null,
      toVersion: after.version,
      fromDigest: previous?.digest ?? null,
      toDigest: entry.digest,
      status: after.status,
    };
    log.info(upgrade, after.status === "ready"
      ? "distribution plugin upgraded from the new catalog without a server restart"
      : `distribution plugin updated from the new catalog; status ${after.status}`);
    await deps.recordUpgrade(upgrade);
  }

  async function reloadNow(): Promise<void> {
    let next: DistributionPlugin[];
    try {
      next = read(catalogRoot);
    } catch (err) {
      log.error(
        { directory, err: err instanceof Error ? err.message : String(err) },
        "distribution catalog re-read failed; keeping the last good catalog",
      );
      return;
    }
    const previous = current;
    const changed = changedDistributionEntries(previous, next, selectedKeys);
    const ignored = next
      .filter((entry) => !selectedKeys.includes(entry.key) && !previous.some((p) => p.key === entry.key))
      .map((entry) => entry.key);
    if (ignored.length) {
      log.warn({ ignored }, "distribution catalog lists keys this server did not select at boot; ignoring them");
    }
    current = next;
    for (const entry of changed) {
      try {
        await applyEntry(entry, previous.find((candidate) => candidate.key === entry.key));
      } catch (err) {
        log.error(
          { key: entry.key, pluginKey: entry.pluginKey, err: err instanceof Error ? err.message : String(err) },
          "failed to apply a changed distribution catalog entry",
        );
      }
    }
  }

  function reload(): Promise<void> {
    queue = queue.then(reloadNow).catch((err) => {
      log.error({ err }, "distribution catalog reload failed");
    });
    return queue;
  }

  function scheduleReload(): void {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void reload();
    }, debounceMs);
    debounceTimer.unref?.();
  }

  return {
    entries: () => current,
    watch() {
      if (watcher || closed) return;
      try {
        // Bundles are staged beside the catalog; only a catalog swap matters.
        watcher = watch(directory, { persistent: false }, (_event, filename) => {
          if (!filename || filename === "catalog.json") scheduleReload();
        });
        watcher.on("error", (err) => {
          log.error({ err, directory }, "watching the distribution catalog directory failed");
        });
      } catch (err) {
        log.error(
          { directory, err: err instanceof Error ? err.message : String(err) },
          "cannot watch the distribution catalog directory; catalog changes apply on restart",
        );
      }
    },
    reload,
    idle: () => queue,
    close() {
      closed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = null;
      watcher?.close();
      watcher = null;
    },
  };
}

/**
 * The watcher for PAPERCLIP_DISTRIBUTION_CATALOG_WATCH, or null when it is off.
 * Self-hosted only: a managed instance resolves its bundles from the boot
 * catalog (`createBundledPluginPackageResolver`) and keeps doing so.
 */
export function createDistributionCatalogWatcherFromEnv(
  env: Record<string, string | undefined>,
  input: {
    db: Db;
    catalogRoot: string;
    initial: readonly DistributionPlugin[];
    selectedKeys: readonly string[];
    managed: boolean;
    registry: DistributionCatalogWatcherDeps["provisioner"]["registry"];
    loader: Pick<PluginLoader, "installPlugin" | "loadManifest" | "loadSingle" | "unloadSingle">;
    /** A lifecycle manager with a runtime-capable loader, so a new install activates. */
    lifecycle: Pick<PluginLifecycleManager, "load" | "restartWorker">;
    workerManager: Pick<PluginWorkerManager, "isRunning">;
    logger?: Logger;
  },
): DistributionCatalogWatcher | null {
  if (!distributionCatalogWatchEnabled(env)) return null;
  const log = input.logger ?? rootLogger.child({ service: DISTRIBUTION_CATALOG_SOURCE });
  if (input.managed) {
    log.warn(`${DISTRIBUTION_CATALOG_WATCH_ENV} is ignored on a managed instance; catalog changes apply on restart`);
    return null;
  }
  const { db, loader } = input;
  return createDistributionCatalogWatcher({
    catalogRoot: input.catalogRoot,
    initial: input.initial,
    selectedKeys: input.selectedKeys,
    logger: log,
    deps: {
      provisioner: { registry: input.registry, loader, lifecycle: input.lifecycle },
      provisionOptions: { reinstallUninstalled: false },
      workers: input.workerManager,
      restartWorker: (pluginId) => input.lifecycle.restartWorker(pluginId),
      async activate(pluginId) {
        const result = await loader.loadSingle(pluginId);
        if (!result.success) throw new Error(result.error ?? `Failed to activate plugin ${pluginId}`);
      },
      deactivate: (pluginId, pluginKey) => loader.unloadSingle(pluginId, pluginKey),
      async recordUpgrade(upgrade) {
        // Plugins are instance-wide; the activity log is per company.
        const rows = await db.select({ id: companies.id }).from(companies);
        await Promise.all(rows.map((row) => logActivity(db, {
          companyId: row.id,
          actorType: "system",
          actorId: DISTRIBUTION_CATALOG_SOURCE,
          action: "plugin.upgraded",
          entityType: "plugin",
          entityId: upgrade.pluginId,
          details: { source: DISTRIBUTION_CATALOG_SOURCE, ...upgrade },
        })));
        publishGlobalLiveEvent({ type: "plugin.ui.updated", payload: { pluginId: upgrade.pluginId, action: "upgraded" } });
      },
    },
  });
}
