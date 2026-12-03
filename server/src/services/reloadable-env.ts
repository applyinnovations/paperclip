/**
 * PAPERCLIP_RELOADABLE_ENV_DIR: settings that change without a restart.
 *
 * The variable names a directory holding one file per setting: the file name
 * is the environment variable name and the file content is its value. That is
 * how Kubernetes mounts a ConfigMap as a volume (mount the directory, never
 * with `subPath`, or the kubelet never updates it). Only keys on an allowlist
 * may appear there; each is one the server reads per use, or one a registered
 * consumer re-applies on change.
 *
 * The directory's values are written into `process.env`, so every reader sees
 * `{ ...env, ...directory }` and the existing parsers are used unchanged.
 *
 * The whole directory is rejected when it holds a key that is not allowlisted,
 * or a key that is also set in the process environment (nobody should believe
 * a restart-only setting went live, or wonder which of two values won):
 *  - at startup, the server refuses to start;
 *  - after startup, the last good values stay and the reason is logged.
 * A change a consumer's `validate` rejects is also not applied at all.
 *
 * Changes are picked up by watching the directory (a ConfigMap update swaps
 * its `..data` symlink), debounced, and read through `..data` so one reload
 * sees one ConfigMap version. Removing a file unsets the variable.
 *
 * Unset, nothing here runs.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { logger as rootLogger } from "../middleware/logger.js";

export const RELOADABLE_ENV_DIR_ENV = "PAPERCLIP_RELOADABLE_ENV_DIR";
/** Activity `details.source` and system actor id of every change the directory makes. */
export const RELOADABLE_ENV_SOURCE = "reloadable-env";
const DEFAULT_DEBOUNCE_MS = 1_000;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
/** The kubelet's atomic-writer symlink to the current ConfigMap version. */
const KUBERNETES_DATA_LINK = "..data";

export type ReloadableEnvValues = Readonly<Record<string, string>>;

export type ReloadableEnvReadResult =
  | { ok: true; values: ReloadableEnvValues }
  | { ok: false; error: string };

export type ReloadableEnvChange = { key: string; previous: string | undefined; value: string | undefined };

/**
 * Something that reads allowlisted keys and must act when they change.
 * `validate` sees the candidate environment before anything is written and
 * throws to reject the change; `apply` runs after `process.env` holds it.
 */
export type ReloadableEnvConsumer = {
  name: string;
  keys: readonly string[];
  validate?(env: NodeJS.ProcessEnv): void;
  apply?(changes: readonly ReloadableEnvChange[]): Promise<void> | void;
};

/** Strip the line ends a YAML block scalar leaves; values are otherwise kept as written. */
function fileValue(text: string): string {
  return text.replace(/(?:\r?\n)+$/, "");
}

/**
 * Read the directory. Dot entries (the kubelet's `..data` and versioned
 * directories) are skipped; every other entry must be a file named after an
 * allowlisted key that the process environment does not also set.
 */
export function readReloadableEnvDir(
  dir: string,
  opts: { allowedKeys: ReadonlySet<string>; processKeys: ReadonlySet<string> },
): ReloadableEnvReadResult {
  const invalid = (error: string): ReloadableEnvReadResult => ({ ok: false, error });
  // Read one ConfigMap version: names from `..data` when the kubelet wrote it.
  let source = dir;
  try {
    source = realpathSync(path.join(dir, KUBERNETES_DATA_LINK));
  } catch {
    // Not a ConfigMap mount: read the directory itself.
  }
  let names: string[];
  try {
    names = readdirSync(source);
  } catch (err) {
    return invalid(`cannot read ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const values: Record<string, string> = {};
  for (const name of names.sort()) {
    if (name.startsWith(".")) continue;
    if (!ENV_NAME.test(name)) return invalid(`"${name}" is not an environment variable name`);
    if (!opts.allowedKeys.has(name)) return invalid(`${name} cannot be changed without a restart; set it in the environment`);
    if (opts.processKeys.has(name)) return invalid(`${name} is set both in the environment and in ${RELOADABLE_ENV_DIR_ENV}; set it in one place`);
    const file = path.join(source, name);
    try {
      if (!statSync(file).isFile()) return invalid(`${name} is not a file`);
      values[name] = fileValue(readFileSync(file, "utf8"));
    } catch (err) {
      return invalid(`cannot read ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { ok: true, values };
}

/** The keys whose value differs between two directory reads, sorted. */
export function diffReloadableEnv(previous: ReloadableEnvValues, next: ReloadableEnvValues): ReloadableEnvChange[] {
  const keys = [...new Set([...Object.keys(previous), ...Object.keys(next)])].sort();
  return keys
    .filter((key) => previous[key] !== next[key])
    .map((key) => ({ key, previous: previous[key], value: next[key] }));
}

export function sha256OfReloadableEnv(values: ReloadableEnvValues): string {
  return createHash("sha256").update(JSON.stringify(Object.entries(values).sort(([a], [b]) => a.localeCompare(b))))
    .digest("hex");
}

type Logger = Pick<typeof rootLogger, "info" | "warn" | "error">;

export type ReloadableEnvReloadResult =
  | { status: "unchanged" }
  | { status: "applied"; changes: ReloadableEnvChange[] }
  | { status: "rejected"; error: string };

export type ReloadableEnv = {
  readonly dir: string;
  /** The values currently written into the environment. */
  current(): ReloadableEnvValues;
  /** Read the directory and write it into the environment; throws when it is rejected. Startup only. */
  loadAtStartup(): ReloadableEnvValues;
  register(consumer: ReloadableEnvConsumer): void;
  /** Called once per applied change, after every consumer has run. */
  onApplied(listener: (changes: readonly ReloadableEnvChange[], values: ReloadableEnvValues) => Promise<void> | void): void;
  /** Re-read the directory and apply what changed (queued). */
  reload(): Promise<ReloadableEnvReloadResult>;
  /** Watch the directory and reload on change, debounced. */
  watch(): void;
  /** Resolves once every queued reload has finished. */
  idle(): Promise<void>;
  close(): void;
};

export function createReloadableEnv(opts: {
  dir: string;
  allowedKeys: Iterable<string>;
  /** The environment to overlay; `process.env` in the server. */
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  debounceMs?: number;
}): ReloadableEnv {
  const { dir } = opts;
  const env = opts.env ?? process.env;
  const log = opts.logger ?? rootLogger.child({ service: RELOADABLE_ENV_SOURCE });
  const debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const allowedKeys = new Set(opts.allowedKeys);
  // Captured before the directory is written into `env`: an allowlisted key
  // the process already has stays owned by the process environment.
  const processKeys = new Set([...allowedKeys].filter((key) => env[key] !== undefined));
  const consumers: ReloadableEnvConsumer[] = [];
  const listeners: Array<(changes: readonly ReloadableEnvChange[], values: ReloadableEnvValues) => Promise<void> | void> = [];

  let values: ReloadableEnvValues = {};
  let watcher: FSWatcher | null = null;
  let debounceTimer: NodeJS.Timeout | null = null;
  let closed = false;
  let queue: Promise<unknown> = Promise.resolve();

  const read = () => readReloadableEnvDir(dir, { allowedKeys, processKeys });

  function write(next: ReloadableEnvValues, target: NodeJS.ProcessEnv): void {
    for (const key of Object.keys(values)) if (!(key in next)) delete target[key];
    Object.assign(target, next);
  }

  async function reloadNow(): Promise<ReloadableEnvReloadResult> {
    const result = read();
    if (!result.ok) {
      log.error({ dir, reason: result.error }, `${RELOADABLE_ENV_DIR_ENV}: ${result.error}; keeping the last good values`);
      return { status: "rejected", error: result.error };
    }
    const changes = diffReloadableEnv(values, result.values);
    if (changes.length === 0) return { status: "unchanged" };
    const changed = new Set(changes.map((change) => change.key));
    const affected = consumers.filter((consumer) => consumer.keys.some((key) => changed.has(key)));

    const candidate: NodeJS.ProcessEnv = { ...env };
    write(result.values, candidate);
    for (const consumer of affected) {
      try {
        consumer.validate?.(candidate);
      } catch (err) {
        const error = `${consumer.name}: ${err instanceof Error ? err.message : String(err)}`;
        log.error({ dir, keys: [...changed], reason: error }, `${RELOADABLE_ENV_DIR_ENV}: change rejected (${error}); keeping the last good values`);
        return { status: "rejected", error };
      }
    }

    write(result.values, env);
    values = result.values;
    log.info({ dir, keys: [...changed], sha256: sha256OfReloadableEnv(values) }, `${RELOADABLE_ENV_DIR_ENV}: applied a change`);
    for (const consumer of affected) {
      try {
        await consumer.apply?.(changes.filter((change) => consumer.keys.includes(change.key)));
      } catch (err) {
        log.error({ err, consumer: consumer.name, keys: [...changed] }, `${RELOADABLE_ENV_DIR_ENV}: ${consumer.name} failed to apply the change`);
      }
    }
    for (const listener of listeners) {
      try {
        await listener(changes, values);
      } catch (err) {
        log.error({ err }, `${RELOADABLE_ENV_DIR_ENV}: recording the change failed`);
      }
    }
    return { status: "applied", changes };
  }

  function reload(): Promise<ReloadableEnvReloadResult> {
    const run = queue.then(reloadNow, reloadNow);
    queue = run.catch(() => undefined);
    return run;
  }

  function scheduleReload(): void {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void reload().catch((err) => log.error({ err, dir }, `${RELOADABLE_ENV_DIR_ENV}: reload failed`));
    }, debounceMs);
    debounceTimer.unref?.();
  }

  return {
    dir,
    current: () => values,
    loadAtStartup() {
      const result = read();
      if (!result.ok) throw new Error(`${RELOADABLE_ENV_DIR_ENV} (${dir}): ${result.error}`);
      write(result.values, env);
      values = result.values;
      const keys = Object.keys(values);
      if (keys.length > 0) log.info({ dir, keys, sha256: sha256OfReloadableEnv(values) }, `${RELOADABLE_ENV_DIR_ENV}: loaded`);
      return values;
    },
    register(consumer) {
      const outside = consumer.keys.filter((key) => !allowedKeys.has(key));
      if (outside.length > 0) throw new Error(`${consumer.name} reads keys that are not reloadable: ${outside.join(", ")}`);
      consumers.push(consumer);
    },
    onApplied(listener) {
      listeners.push(listener);
    },
    reload,
    watch() {
      if (watcher || closed) return;
      try {
        watcher = watch(dir, { persistent: false }, () => scheduleReload());
        watcher.on("error", (err) => {
          log.error({ err, dir }, `${RELOADABLE_ENV_DIR_ENV}: watching the directory failed`);
        });
      } catch (err) {
        log.error(
          { dir, err: err instanceof Error ? err.message : String(err) },
          `${RELOADABLE_ENV_DIR_ENV}: cannot watch the directory; changes apply on restart`,
        );
      }
    },
    idle: () => queue.then(() => undefined),
    close() {
      closed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = null;
      watcher?.close();
      watcher = null;
    },
  };
}

/** The reloadable environment for PAPERCLIP_RELOADABLE_ENV_DIR, or null when the variable is unset. */
export function createReloadableEnvFromEnv(
  env: NodeJS.ProcessEnv,
  opts: Omit<Parameters<typeof createReloadableEnv>[0], "dir" | "env">,
): ReloadableEnv | null {
  const raw = env[RELOADABLE_ENV_DIR_ENV]?.trim();
  if (!raw) return null;
  return createReloadableEnv({ ...opts, dir: path.resolve(raw), env });
}
