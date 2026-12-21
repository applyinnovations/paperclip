import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config.js";
import { readWorkspaceRetentionConfig, WORKSPACE_RETENTION_ENV_KEYS } from "../workspace-retention-config.js";
import {
  createReloadableEnv,
  createReloadableEnvFromEnv,
  diffReloadableEnv,
  readReloadableEnvDir,
  RELOADABLE_ENV_DIR_ENV,
} from "../services/reloadable-env.js";
import {
  executionPolicyReloadConsumer,
  RELOADABLE_ENV_KEYS,
  workspaceRetentionReloadConsumer,
} from "../services/reloadable-env-settings.js";

const silent = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const ALLOWED = new Set(["PAPERCLIP_K8S_DEFAULT_RESOURCES", "PAPERCLIP_IDLE_AFTER_RESULT_SEC", "PAPERCLIP_HIDDEN_SETTINGS"]);
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "reloadable-env-"));
  dirs.push(dir);
  return dir;
}

/** Writes `values` the way the kubelet mounts a ConfigMap: a versioned directory, `..data`, and one symlink per key. */
function writeConfigMap(dir: string, values: Record<string, string>, version: string): void {
  const versionDir = `..${version}`;
  mkdirSync(path.join(dir, versionDir));
  for (const [key, value] of Object.entries(values)) writeFileSync(path.join(dir, versionDir, key), value);
  symlinkSync(versionDir, path.join(dir, "..data_tmp"));
  renameSync(path.join(dir, "..data_tmp"), path.join(dir, "..data"));
  for (const key of Object.keys(values)) {
    try {
      symlinkSync(path.join("..data", key), path.join(dir, key));
    } catch {
      // Already linked by an earlier version.
    }
  }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("readReloadableEnvDir", () => {
  it("reads one value per file and strips the trailing line end a YAML block leaves", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "PAPERCLIP_IDLE_AFTER_RESULT_SEC"), "120\n");
    writeFileSync(path.join(dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), '{"requests":{"cpu":"1"}}');
    expect(readReloadableEnvDir(dir, { allowedKeys: ALLOWED, processKeys: new Set() })).toEqual({
      ok: true,
      values: { PAPERCLIP_IDLE_AFTER_RESULT_SEC: "120", PAPERCLIP_K8S_DEFAULT_RESOURCES: '{"requests":{"cpu":"1"}}' },
    });
  });

  it("reads a ConfigMap mount through ..data and skips the kubelet's dot entries", () => {
    const dir = tempDir();
    writeConfigMap(dir, { PAPERCLIP_IDLE_AFTER_RESULT_SEC: "60" }, "2026_12_03_v1");
    expect(readReloadableEnvDir(dir, { allowedKeys: ALLOWED, processKeys: new Set() })).toEqual({
      ok: true, values: { PAPERCLIP_IDLE_AFTER_RESULT_SEC: "60" },
    });
  });

  it("rejects the whole directory for a key that is not reloadable", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "PAPERCLIP_IDLE_AFTER_RESULT_SEC"), "60");
    writeFileSync(path.join(dir, "DATABASE_URL"), "postgres://x");
    const result = readReloadableEnvDir(dir, { allowedKeys: ALLOWED, processKeys: new Set() });
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.error).toContain("DATABASE_URL cannot be changed without a restart");
  });

  it("rejects the whole directory for a key the process environment also sets", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "PAPERCLIP_IDLE_AFTER_RESULT_SEC"), "60");
    const result = readReloadableEnvDir(dir, { allowedKeys: ALLOWED, processKeys: new Set(["PAPERCLIP_IDLE_AFTER_RESULT_SEC"]) });
    expect(!result.ok && result.error).toContain("set both in the environment and in PAPERCLIP_RELOADABLE_ENV_DIR");
  });

  it("rejects a name that is not an environment variable, a subdirectory and a missing directory", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "not-a-key"), "x");
    expect(readReloadableEnvDir(dir, { allowedKeys: ALLOWED, processKeys: new Set() }).ok).toBe(false);
    rmSync(path.join(dir, "not-a-key"));
    mkdirSync(path.join(dir, "PAPERCLIP_HIDDEN_SETTINGS"));
    expect(readReloadableEnvDir(dir, { allowedKeys: ALLOWED, processKeys: new Set() }).ok).toBe(false);
    expect(readReloadableEnvDir(path.join(dir, "missing"), { allowedKeys: ALLOWED, processKeys: new Set() }).ok).toBe(false);
  });

  it("diffs added, changed and removed keys", () => {
    expect(diffReloadableEnv({ A: "1", B: "2" }, { B: "3", C: "4" })).toEqual([
      { key: "A", previous: "1", value: undefined },
      { key: "B", previous: "2", value: "3" },
      { key: "C", previous: undefined, value: "4" },
    ]);
  });
});

describe("createReloadableEnv", () => {
  it("is off when PAPERCLIP_RELOADABLE_ENV_DIR is unset", () => {
    expect(createReloadableEnvFromEnv({}, { allowedKeys: ALLOWED })).toBeNull();
  });

  it("writes the directory into the environment at startup and refuses a rejected directory", () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "PAPERCLIP_IDLE_AFTER_RESULT_SEC"), "60");
    const env: NodeJS.ProcessEnv = { [RELOADABLE_ENV_DIR_ENV]: dir };
    createReloadableEnvFromEnv(env, { allowedKeys: ALLOWED, logger: silent })!.loadAtStartup();
    expect(env.PAPERCLIP_IDLE_AFTER_RESULT_SEC).toBe("60");

    const conflicting: NodeJS.ProcessEnv = { PAPERCLIP_IDLE_AFTER_RESULT_SEC: "30" };
    expect(() => createReloadableEnv({ dir, env: conflicting, allowedKeys: ALLOWED, logger: silent }).loadAtStartup())
      .toThrow(/set both in the environment/);
    expect(conflicting.PAPERCLIP_IDLE_AFTER_RESULT_SEC).toBe("30");
  });

  it("applies a change, unsets a removed key, and tells only the consumers whose keys changed", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "PAPERCLIP_IDLE_AFTER_RESULT_SEC"), "60");
    writeFileSync(path.join(dir, "PAPERCLIP_HIDDEN_SETTINGS"), "instance.plugins");
    const env: NodeJS.ProcessEnv = {};
    const reloadable = createReloadableEnv({ dir, env, allowedKeys: ALLOWED, logger: silent });
    reloadable.loadAtStartup();
    const k8s = vi.fn();
    const idle = vi.fn();
    const applied = vi.fn();
    reloadable.register({ name: "k8s", keys: ["PAPERCLIP_K8S_DEFAULT_RESOURCES"], apply: k8s });
    reloadable.register({ name: "idle", keys: ["PAPERCLIP_IDLE_AFTER_RESULT_SEC", "PAPERCLIP_HIDDEN_SETTINGS"], apply: idle });
    reloadable.onApplied(applied);

    expect(await reloadable.reload()).toEqual({ status: "unchanged" });

    writeFileSync(path.join(dir, "PAPERCLIP_IDLE_AFTER_RESULT_SEC"), "120");
    rmSync(path.join(dir, "PAPERCLIP_HIDDEN_SETTINGS"));
    const result = await reloadable.reload();

    expect(result.status).toBe("applied");
    expect(env.PAPERCLIP_IDLE_AFTER_RESULT_SEC).toBe("120");
    expect("PAPERCLIP_HIDDEN_SETTINGS" in env).toBe(false);
    expect(k8s).not.toHaveBeenCalled();
    expect(idle).toHaveBeenCalledWith([
      { key: "PAPERCLIP_HIDDEN_SETTINGS", previous: "instance.plugins", value: undefined },
      { key: "PAPERCLIP_IDLE_AFTER_RESULT_SEC", previous: "60", value: "120" },
    ]);
    expect(applied).toHaveBeenCalledTimes(1);
    expect(reloadable.current()).toEqual({ PAPERCLIP_IDLE_AFTER_RESULT_SEC: "120" });
  });

  it("keeps the last good values when the directory or a consumer rejects a change", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), '{"requests":{"cpu":"1"}}');
    const env: NodeJS.ProcessEnv = {};
    const reloadable = createReloadableEnv({ dir, env, allowedKeys: ALLOWED, logger: silent });
    reloadable.loadAtStartup();
    const apply = vi.fn();
    reloadable.register({
      name: "k8s",
      keys: ["PAPERCLIP_K8S_DEFAULT_RESOURCES"],
      validate: (candidate) => JSON.parse(candidate.PAPERCLIP_K8S_DEFAULT_RESOURCES ?? "{}"),
      apply,
    });

    writeFileSync(path.join(dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), "{not json");
    expect(await reloadable.reload()).toMatchObject({ status: "rejected" });

    writeFileSync(path.join(dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), '{"requests":{"cpu":"2"}}');
    writeFileSync(path.join(dir, "NODE_ENV"), "development");
    expect(await reloadable.reload()).toMatchObject({ status: "rejected" });

    expect(env.PAPERCLIP_K8S_DEFAULT_RESOURCES).toBe('{"requests":{"cpu":"1"}}');
    expect(env.NODE_ENV).toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
  });

  it("keeps a change a consumer failed to apply pending, retries it with the directory unchanged, and records it only once applied", async () => {
    const dir = tempDir();
    const env: NodeJS.ProcessEnv = {};
    const reloadable = createReloadableEnv({ dir, env, allowedKeys: ALLOWED, logger: silent });
    reloadable.loadAtStartup();
    let failures = 1;
    const apply = vi.fn(() => {
      if (failures-- > 0) throw new Error("database unavailable");
    });
    const recorded = vi.fn();
    reloadable.register({ name: "k8s", keys: ["PAPERCLIP_K8S_DEFAULT_RESOURCES"], apply });
    reloadable.onApplied(recorded);
    expect(reloadable.hasPendingWork()).toBe(false);

    writeFileSync(path.join(dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), '{"requests":{"cpu":"2"}}');
    expect(await reloadable.reload()).toEqual({ status: "pending", changes: [], failed: ["k8s"] });
    // The desired value is in the environment, but nothing records it as applied.
    expect(env.PAPERCLIP_K8S_DEFAULT_RESOURCES).toBe('{"requests":{"cpu":"2"}}');
    expect(recorded).not.toHaveBeenCalled();
    expect(reloadable.hasPendingWork()).toBe(true);

    // The dependency recovered; the directory did not change.
    const change = { key: "PAPERCLIP_K8S_DEFAULT_RESOURCES", previous: undefined, value: '{"requests":{"cpu":"2"}}' };
    expect(await reloadable.reload()).toEqual({ status: "applied", changes: [change] });
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenLastCalledWith([change]);
    expect(recorded).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveBeenCalledWith([change], { PAPERCLIP_K8S_DEFAULT_RESOURCES: '{"requests":{"cpu":"2"}}' });
    expect(reloadable.hasPendingWork()).toBe(false);
    expect(await reloadable.reload()).toEqual({ status: "unchanged" });
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it("records a change other consumers applied while one consumer is still pending", async () => {
    const dir = tempDir();
    const env: NodeJS.ProcessEnv = {};
    const reloadable = createReloadableEnv({ dir, env, allowedKeys: ALLOWED, logger: silent });
    reloadable.loadAtStartup();
    const recorded = vi.fn();
    reloadable.register({ name: "k8s", keys: ["PAPERCLIP_K8S_DEFAULT_RESOURCES"], apply: () => { throw new Error("boom"); } });
    reloadable.onApplied(recorded);
    writeFileSync(path.join(dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), "{}");
    writeFileSync(path.join(dir, "PAPERCLIP_IDLE_AFTER_RESULT_SEC"), "45");

    expect(await reloadable.reload()).toMatchObject({ status: "pending", failed: ["k8s"] });
    expect(env.PAPERCLIP_IDLE_AFTER_RESULT_SEC).toBe("45");
    expect(recorded).toHaveBeenCalledTimes(1);
    expect(recorded.mock.calls[0]![0]).toEqual([{ key: "PAPERCLIP_IDLE_AFTER_RESULT_SEC", previous: undefined, value: "45" }]);
  });

  it("retries recording a change whose record failed", async () => {
    const dir = tempDir();
    const reloadable = createReloadableEnv({ dir, env: {}, allowedKeys: ALLOWED, logger: silent });
    reloadable.loadAtStartup();
    let failures = 1;
    const recorded = vi.fn(() => {
      if (failures-- > 0) throw new Error("database unavailable");
    });
    reloadable.onApplied(recorded);
    writeFileSync(path.join(dir, "PAPERCLIP_IDLE_AFTER_RESULT_SEC"), "45");
    expect(await reloadable.reload()).toMatchObject({ status: "pending", failed: ["record"] });
    expect(await reloadable.reload()).toMatchObject({ status: "applied" });
    expect(recorded).toHaveBeenCalledTimes(2);
    expect(reloadable.hasPendingWork()).toBe(false);
  });

  it("still retries a pending change while the directory's new content is rejected", async () => {
    const dir = tempDir();
    const reloadable = createReloadableEnv({ dir, env: {}, allowedKeys: ALLOWED, logger: silent });
    reloadable.loadAtStartup();
    let failures = 1;
    const apply = vi.fn(() => {
      if (failures-- > 0) throw new Error("database unavailable");
    });
    reloadable.register({ name: "k8s", keys: ["PAPERCLIP_K8S_DEFAULT_RESOURCES"], apply });
    writeFileSync(path.join(dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), "{}");
    expect(await reloadable.reload()).toMatchObject({ status: "pending" });
    writeFileSync(path.join(dir, "NODE_ENV"), "development");
    expect(await reloadable.reload()).toMatchObject({ status: "rejected" });
    expect(apply).toHaveBeenCalledTimes(2);
    expect(reloadable.hasPendingWork()).toBe(false);
  });

  it("reconciles a partly applied change when the directory reverts to the last applied value", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), "A");
    const env: NodeJS.ProcessEnv = {};
    const reloadable = createReloadableEnv({ dir, env, allowedKeys: ALLOWED, logger: silent });
    reloadable.loadAtStartup();
    // What the consumer has written outside the process, as the execution
    // policy writes instance settings before it fails on an environment row.
    let external = env.PAPERCLIP_K8S_DEFAULT_RESOURCES;
    let failures = 1;
    const apply = vi.fn(() => {
      external = env.PAPERCLIP_K8S_DEFAULT_RESOURCES;
      if (failures-- > 0) throw new Error("one company failed");
    });
    const recorded = vi.fn();
    reloadable.register({ name: "k8s", keys: ["PAPERCLIP_K8S_DEFAULT_RESOURCES"], apply });
    reloadable.onApplied(recorded);

    writeFileSync(path.join(dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), "B");
    expect(await reloadable.reload()).toMatchObject({ status: "pending", failed: ["k8s"] });
    expect(external).toBe("B");

    writeFileSync(path.join(dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), "A");
    expect(await reloadable.reload()).toEqual({ status: "applied", changes: [] });
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenLastCalledWith([{ key: "PAPERCLIP_K8S_DEFAULT_RESOURCES", previous: "B", value: "A" }]);
    expect(external).toBe("A");
    expect(env.PAPERCLIP_K8S_DEFAULT_RESOURCES).toBe("A");
    expect(reloadable.hasPendingWork()).toBe(false);
    expect(recorded).not.toHaveBeenCalled();
    expect(await reloadable.reload()).toEqual({ status: "unchanged" });
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it("stays dirty while a reverted change keeps failing", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), "A");
    const reloadable = createReloadableEnv({ dir, env: {}, allowedKeys: ALLOWED, logger: silent });
    reloadable.loadAtStartup();
    let failures = 2;
    const apply = vi.fn(() => {
      if (failures-- > 0) throw new Error("database unavailable");
    });
    reloadable.register({ name: "k8s", keys: ["PAPERCLIP_K8S_DEFAULT_RESOURCES"], apply });
    writeFileSync(path.join(dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), "B");
    expect(await reloadable.reload()).toMatchObject({ status: "pending" });
    writeFileSync(path.join(dir, "PAPERCLIP_K8S_DEFAULT_RESOURCES"), "A");
    expect(await reloadable.reload()).toMatchObject({ status: "pending", failed: ["k8s"] });
    expect(reloadable.hasPendingWork()).toBe(true);
    expect(await reloadable.reload()).toEqual({ status: "applied", changes: [] });
    expect(apply).toHaveBeenCalledTimes(3);
    expect(reloadable.hasPendingWork()).toBe(false);
  });

  it("refuses a consumer that reads a key that is not reloadable", () => {
    const reloadable = createReloadableEnv({ dir: tempDir(), env: {}, allowedKeys: ALLOWED, logger: silent });
    expect(() => reloadable.register({ name: "db", keys: ["DATABASE_URL"] })).toThrow(/not reloadable/);
  });

  it("picks up a ConfigMap update by watching the directory", async () => {
    const dir = tempDir();
    writeConfigMap(dir, { PAPERCLIP_IDLE_AFTER_RESULT_SEC: "60" }, "v1");
    const env: NodeJS.ProcessEnv = {};
    const reloadable = createReloadableEnv({ dir, env, allowedKeys: ALLOWED, logger: silent, debounceMs: 20 });
    reloadable.loadAtStartup();
    reloadable.watch();
    try {
      writeConfigMap(dir, { PAPERCLIP_IDLE_AFTER_RESULT_SEC: "90" }, "v2");
      await vi.waitFor(() => expect(env.PAPERCLIP_IDLE_AFTER_RESULT_SEC).toBe("90"), { timeout: 5_000 });
    } finally {
      reloadable.close();
    }
  });
});

describe("reloadable settings", () => {
  it("allows only the keys that apply without a restart", () => {
    expect(RELOADABLE_ENV_KEYS).toContain("PAPERCLIP_K8S_DEFAULT_RESOURCES");
    expect(RELOADABLE_ENV_KEYS).toContain("PAPERCLIP_IDLE_AFTER_RESULT_SEC");
    expect(RELOADABLE_ENV_KEYS).toContain("PAPERCLIP_HIDDEN_SETTINGS");
    expect(RELOADABLE_ENV_KEYS).toContain("PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS");
    for (const key of ["PAPERCLIP_EXECUTION_MODE", "PAPERCLIP_ADAPTERS", "DATABASE_URL", "HEARTBEAT_SCHEDULER_ENABLED"]) {
      expect(RELOADABLE_ENV_KEYS).not.toContain(key);
    }
  });

  it("rejects an execution-policy value the bootstrap parser rejects", () => {
    const consumer = executionPolicyReloadConsumer({} as never);
    expect(() => consumer.validate!({ PAPERCLIP_EXECUTION_MODE: "kubernetes", PAPERCLIP_K8S_BACKEND: "pods" }))
      .toThrow(/PAPERCLIP_K8S_BACKEND/);
    expect(() => consumer.validate!({ PAPERCLIP_EXECUTION_ALLOWED_SANDBOX_PROVIDERS: "e2b" }))
      .toThrow(/only applies with PAPERCLIP_EXECUTION_MODE=kubernetes/);
    expect(() => consumer.validate!({ PAPERCLIP_EXECUTION_MODE: "kubernetes", PAPERCLIP_K8S_BACKEND: "job" })).not.toThrow();
  });

  it("wakes the retention workers on a retention change", async () => {
    const wake = vi.fn();
    const consumer = workspaceRetentionReloadConsumer(wake);
    expect(consumer.keys).toEqual(WORKSPACE_RETENTION_ENV_KEYS);
    await consumer.apply!([]);
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("reads the workspace retention settings the same way loadConfig does", () => {
    vi.stubEnv("PAPERCLIP_WORKSPACE_REAPER_COOLDOWN_DAYS", "3");
    vi.stubEnv("PAPERCLIP_GIT_RESTORE_POINTS_ENABLED", "true");
    vi.stubEnv("PAPERCLIP_TASK_DIRECTORY_ORPHAN_GRACE_DAYS", "0");
    const retention = readWorkspaceRetentionConfig(process.env);
    expect(retention).toMatchObject({ workspaceReaperCooldownDays: 3, gitRestorePointsEnabled: true, taskDirectoryOrphanGraceDays: 1 });
    expect(loadConfig()).toMatchObject(retention);
  });
});
