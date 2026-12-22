import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { CommandManagedRuntimeRunner } from "@paperclipai/adapter-utils/command-managed-runtime";
import { sanitizeRemoteExecutionEnv } from "@paperclipai/adapter-utils/remote-execution-env";
import {
  configuredEnvironment,
  configuredEnvironmentProjection,
} from "../../vendor/paperclip-runner/index.js";
import {
  captureRemoteWorkspaceDirectory,
  readRemoteWorkspaceArchiveDirectories,
  restoreRemoteWorkspaceArchive,
} from "../remote-workspace-snapshot-archive.js";
import {
  buildSandboxToolCacheEnv,
  isSandboxToolCachePath,
  mergeSandboxToolCacheConfiguredEnv,
  prepareSandboxToolCaches,
} from "./sandbox-tool-caches.js";

const execFileAsync = promisify(execFile);

const remoteCwd = "/workspace/paperclip-workspace";
const cacheRoot = `${remoteCwd}/.paperclip-runtime/cache`;
const expectedFallbackEnv = {
  npm_config_cache: `${cacheRoot}/npm`,
  npm_config_store_dir: `${cacheRoot}/pnpm-store`,
  XDG_CACHE_HOME: `${cacheRoot}/xdg`,
  GOMODCACHE: `${cacheRoot}/go-mod`,
  GOCACHE: `${cacheRoot}/xdg/go-build`,
  npm_config_package_import_method: "hardlink",
};

function sandboxTarget(
  overrides: Partial<{
    remoteCwd: string;
    runnerTask: unknown;
    runner: CommandManagedRuntimeRunner;
  }> = {},
) {
  const runner: CommandManagedRuntimeRunner = overrides.runner ?? {
    execute: vi.fn(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      pid: null,
      startedAt: new Date().toISOString(),
    })),
  };
  return {
    kind: "remote" as const,
    transport: "sandbox" as const,
    providerKey: "kubernetes",
    remoteCwd: overrides.remoteCwd ?? remoteCwd,
    runner,
    ...(overrides.runnerTask ? { runnerTask: overrides.runnerTask as never } : {}),
  };
}

function realShellRunner(containerEnv: Record<string, string> = {}) {
  return vi.fn(async (_runId: string, _target: unknown, script: string, opts: { cwd?: string }) => {
    const { stdout, stderr } = await execFileAsync("/bin/sh", ["-c", script], {
      cwd: opts.cwd,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...containerEnv },
    });
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout,
      stderr,
      pid: null,
      startedAt: new Date().toISOString(),
    };
  });
}

describe("buildSandboxToolCacheEnv", () => {
  it("points npm, pnpm, XDG and Go caches under <remoteCwd>/.paperclip-runtime/cache/ and leaves provider homes and TMPDIR untouched", () => {
    const result = buildSandboxToolCacheEnv(remoteCwd, {
      HOME: "/tmp/paperclip-ai-1",
      TMPDIR: "/tmp",
      CODEX_HOME: "/tmp/paperclip-ai-1/provider",
      XDG_CONFIG_HOME: "/tmp/paperclip-ai-1/config",
      XDG_DATA_HOME: "/tmp/paperclip-ai-1/data",
    });

    expect(result.env).toEqual(expectedFallbackEnv);
    expect(result.directories).toEqual([
      `${cacheRoot}/npm`,
      `${cacheRoot}/pnpm-store`,
      `${cacheRoot}/xdg`,
      `${cacheRoot}/go-mod`,
      `${cacheRoot}/xdg/go-build`,
    ]);
    expect(result.env).not.toHaveProperty("HOME");
    expect(result.env).not.toHaveProperty("TMPDIR");
    expect(result.env).not.toHaveProperty("CODEX_HOME");
    expect(result.env).not.toHaveProperty("XDG_CONFIG_HOME");
    expect(result.env).not.toHaveProperty("XDG_DATA_HOME");
  });

  it("lets explicit operator or agent values win, including case-insensitive npm_config_* keys", () => {
    const result = buildSandboxToolCacheEnv(remoteCwd, {
      NPM_CONFIG_CACHE: "/custom/npm",
      npm_config_store_dir: "/custom/pnpm-store",
      XDG_CACHE_HOME: "/custom/xdg",
    });

    expect(result.env).toEqual({
      GOMODCACHE: `${cacheRoot}/go-mod`,
    });
    expect(result.directories).toEqual([`${cacheRoot}/go-mod`]);
    // Do not force hardlinks when the operator picked a store dir that may be on another mount.
    expect(result.env).not.toHaveProperty("npm_config_package_import_method");
  });

  it("keeps explicit npm_config_package_import_method when set by the operator", () => {
    const result = buildSandboxToolCacheEnv(remoteCwd, {
      NPM_CONFIG_PACKAGE_IMPORT_METHOD: "copy",
    });

    expect(result.env.npm_config_store_dir).toBe(`${cacheRoot}/pnpm-store`);
    expect(result.env.npm_config_package_import_method).toBeUndefined();
  });

  it("survives sanitizeRemoteExecutionEnv even when the server holds the same key values", () => {
    const { env } = buildSandboxToolCacheEnv(remoteCwd, {});
    const full = {
      ...env,
      COREPACK_HOME: "/cache/corepack",
      COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
      CARGO_HOME: "/cache/cargo",
    } as Record<string, string>;

    // Explicit remote dispatch passes inheritedEnv: {} and must keep all tool cache keys
    // even if the server process happens to hold identical values.
    expect(sanitizeRemoteExecutionEnv(full, {}, { serverEnv: { ...full, DATABASE_URL: "secret" } })).toEqual(full);
    // Lazy process.env merge drops server-valued identity keys while keeping distinct sandbox paths.
    expect(
      sanitizeRemoteExecutionEnv(full, { XDG_CACHE_HOME: "/server/.cache", npm_config_cache: "/server/.npm" }, {
        serverEnv: { XDG_CACHE_HOME: "/server/.cache", npm_config_cache: "/server/.npm", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" },
      }),
    ).toEqual(full);
  });
});

describe("prepareSandboxToolCaches", () => {
  it.each<[string, string | undefined]>([
    ["auto", "auto"],
    ["12", "12"],
    ["0", undefined],
    ["01", undefined],
    ["-2", undefined],
    ["auto ", undefined],
    ["auto\nextra", undefined],
    ["3\r", undefined],
  ])("projects only valid sandbox worker defaults (%j)", async (value, expected) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-workers-"));
    try {
      const result = await prepareSandboxToolCaches({
        runId: "workers",
        target: sandboxTarget({ remoteCwd: root }),
        env: {},
        runShellCommand: realShellRunner({
          PAPERCLIP_VITEST_MAX_WORKERS: value,
          NODE_OPTIONS: "--max-old-space-size=3072",
        }),
      });
      if (!result.applied) throw new Error("expected applied");
      expect(result.env.PAPERCLIP_VITEST_MAX_WORKERS).toBe(expected);
      expect(result.env).not.toHaveProperty("NODE_OPTIONS");
      const merged = mergeSandboxToolCacheConfiguredEnv({}, result.appliedEnv);
      const projected = configuredEnvironmentProjection(merged);
      const remote = sanitizeRemoteExecutionEnv(projected as Record<string, string>, {}, {
        serverEnv: { PAPERCLIP_VITEST_MAX_WORKERS: value },
      });
      expect(configuredEnvironment(remote).PAPERCLIP_VITEST_MAX_WORKERS).toBe(expected);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps explicit worker settings ahead of sandbox defaults", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-workers-"));
    try {
      const explicit = { PAPERCLIP_VITEST_MAX_WORKERS: "2" };
      const defaults = { PAPERCLIP_VITEST_MAX_WORKERS: "auto" };
      const result = await prepareSandboxToolCaches({
        runId: "workers",
        target: sandboxTarget({ remoteCwd: root }),
        env: explicit,
        runShellCommand: realShellRunner(defaults),
      });
      expect(result.env).toMatchObject(explicit);
      expect(mergeSandboxToolCacheConfiguredEnv(explicit, defaults)).toMatchObject(explicit);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not touch local, SSH, or provider-task targets", async () => {
    const runShellCommand = vi.fn();
    const env = { FOO: "bar" };

    expect(await prepareSandboxToolCaches({ runId: "r1", target: null, env, runShellCommand })).toEqual({
      applied: false, env, reason: "not_sandbox",
    });
    expect(await prepareSandboxToolCaches({ runId: "r1", target: { kind: "local" }, env, runShellCommand })).toEqual({
      applied: false, env, reason: "not_sandbox",
    });
    expect(await prepareSandboxToolCaches({
      runId: "r1",
      target: { kind: "remote", transport: "ssh", remoteCwd, spec: { host: "h", port: 22, username: "u", remoteCwd } as never },
      env,
      runShellCommand,
    })).toEqual({ applied: false, env, reason: "not_sandbox" });
    expect(await prepareSandboxToolCaches({
      runId: "r1", target: sandboxTarget({ runnerTask: {} }), env, runShellCommand,
    })).toEqual({ applied: false, env, reason: "provider_task" });
    expect(runShellCommand).not.toHaveBeenCalled();
  });

  it("creates workspace fallback directories with mode 0700 when the container sets no cache env", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-tool-cache-fallback-"));
    try {
      const target = sandboxTarget({ remoteCwd: root });
      const runShellCommand = realShellRunner({});
      const result = await prepareSandboxToolCaches({
        runId: "r1",
        target,
        env: { HOME: "/tmp/provider-home", TMPDIR: "/tmp" },
        runShellCommand,
      });

      const rootCache = path.posix.join(root, ".paperclip-runtime", "cache");
      expect(result.applied).toBe(true);
      if (!result.applied) throw new Error("expected applied");
      expect(result.appliedEnv).toEqual({
        npm_config_cache: `${rootCache}/npm`,
        npm_config_store_dir: `${rootCache}/pnpm-store`,
        XDG_CACHE_HOME: `${rootCache}/xdg`,
        GOMODCACHE: `${rootCache}/go-mod`,
        GOCACHE: `${rootCache}/xdg/go-build`,
        npm_config_package_import_method: "hardlink",
      });
      expect(result.targetXdgCacheHome).toBe(`${rootCache}/xdg`);
      expect(result.env).toMatchObject({ HOME: "/tmp/provider-home", TMPDIR: "/tmp", ...result.appliedEnv });
      for (const rel of ["npm", "pnpm-store", "xdg", "go-mod", "xdg/go-build"]) {
        const info = await stat(path.join(rootCache, rel));
        expect(info.isDirectory()).toBe(true);
        expect(info.mode & 0o777).toBe(0o700);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves writable container-mounted cache env (e.g. /cache volume), skips hardlink override, and falls back only unset keys", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-tool-cache-container-"));
    const workspaceDir = path.join(root, "workspace");
    // Use a non-/tmp path to exercise the off-/tmp container cache check when os.tmpdir() is /tmp.
    const cacheBase = path.join(workspaceDir, "..", "mounted-cache");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(cacheBase, { recursive: true });
    try {
      const nonTmp = !root.startsWith("/tmp/") && root !== "/tmp";
      const containerCacheDir = nonTmp ? cacheBase : null;
      const target = sandboxTarget({ remoteCwd: workspaceDir });
      // Simulate a sandbox pod whose admission policy mounted /cache and injected container env.
      const syntheticCacheRoot = containerCacheDir ?? "/var/tmp/paperclip-test-cache-unused";
      if (containerCacheDir) {
        const containerEnv = {
          npm_config_cache: `${syntheticCacheRoot}/npm`,
          npm_config_store_dir: `${syntheticCacheRoot}/pnpm-store`,
          COREPACK_HOME: `${syntheticCacheRoot}/corepack`,
          COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
          XDG_CACHE_HOME: `${syntheticCacheRoot}/xdg`,
          CARGO_HOME: `${syntheticCacheRoot}/cargo`,
        };
        const result = await prepareSandboxToolCaches({
          runId: "r-container",
          target,
          env: { TASK_FLAG: "1" },
          runShellCommand: realShellRunner(containerEnv),
        });
        expect(result.applied).toBe(true);
        if (!result.applied) throw new Error("expected applied");
        expect(result.appliedEnv).toEqual({
          ...containerEnv,
          GOCACHE: `${syntheticCacheRoot}/xdg/go-build`,
          GOMODCACHE: `${workspaceDir}/.paperclip-runtime/cache/go-mod`,
        });
        // Store came from container mount, not workspace volume: do not force cross-device hardlink.
        expect(result.appliedEnv.npm_config_package_import_method).toBeUndefined();
        expect(result.targetXdgCacheHome).toBe(`${syntheticCacheRoot}/xdg`);
      }

      // Also verify container probe parsing directly with canonical non-/tmp `/cache/*` paths.
      const mockContainerProbe = vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: [
          "PAPERCLIP_SANDBOX_TOOL_CACHES_V1",
          "C\tnpm_config_cache\t/cache/npm",
          "C\tnpm_config_store_dir\t/cache/pnpm-store",
          "C\tXDG_CACHE_HOME\t/cache/xdg",
          `W\tGOMODCACHE\t${workspaceDir}/.paperclip-runtime/cache/go-mod`,
          "C\tGOCACHE\t/cache/xdg/go-build",
          "C\tCOREPACK_HOME\t/cache/corepack",
          "C\tCARGO_HOME\t/cache/cargo",
          "C\tCOREPACK_ENABLE_DOWNLOAD_PROMPT\t0",
        ].join("\n"),
        stderr: "",
        pid: null,
        startedAt: new Date().toISOString(),
      }));
      const parsed = await prepareSandboxToolCaches({
        runId: "r-canonical-cache",
        target,
        env: { TASK_FLAG: "1" },
        runShellCommand: mockContainerProbe,
      });
      expect(parsed.applied).toBe(true);
      if (!parsed.applied) throw new Error("expected applied");
      expect(parsed.appliedEnv).toEqual({
        npm_config_cache: "/cache/npm",
        npm_config_store_dir: "/cache/pnpm-store",
        XDG_CACHE_HOME: "/cache/xdg",
        GOMODCACHE: `${workspaceDir}/.paperclip-runtime/cache/go-mod`,
        GOCACHE: "/cache/xdg/go-build",
        COREPACK_HOME: "/cache/corepack",
        CARGO_HOME: "/cache/cargo",
        COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
      });
      expect(parsed.appliedEnv.npm_config_package_import_method).toBeUndefined();
      expect(parsed.targetXdgCacheHome).toBe("/cache/xdg");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects container paths under /tmp and falls back to the workspace cache root", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-tool-cache-tmp-reject-"));
    try {
      const target = sandboxTarget({ remoteCwd: root });
      const result = await prepareSandboxToolCaches({
        runId: "r-tmp-reject",
        target,
        env: {},
        runShellCommand: realShellRunner({
          npm_config_cache: "/tmp/should-not-use-npm",
          npm_config_store_dir: "/tmp/should-not-use-store",
          XDG_CACHE_HOME: "/tmp/should-not-use-xdg",
          COREPACK_HOME: "/tmp/should-not-use-corepack",
          COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
        }),
      });
      const rootCache = path.posix.join(root, ".paperclip-runtime", "cache");
      expect(result.applied).toBe(true);
      if (!result.applied) throw new Error("expected applied");
      expect(result.appliedEnv).toEqual({
        npm_config_cache: `${rootCache}/npm`,
        npm_config_store_dir: `${rootCache}/pnpm-store`,
        XDG_CACHE_HOME: `${rootCache}/xdg`,
        GOMODCACHE: `${rootCache}/go-mod`,
        GOCACHE: `${rootCache}/xdg/go-build`,
        COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
        npm_config_package_import_method: "hardlink",
      });
      expect(result.appliedEnv.COREPACK_HOME).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("falls back cleanly when a container cache directory is read-only", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-tool-cache-ro-"));
    const roDir = path.join(root, "readonly-cache");
    await mkdir(roDir, { mode: 0o500 });
    try {
      const target = sandboxTarget({ remoteCwd: root });
      const result = await prepareSandboxToolCaches({
        runId: "r-ro",
        target,
        env: {},
        runShellCommand: realShellRunner({ npm_config_cache: `${roDir}/npm` }),
      });
      const rootCache = path.posix.join(root, ".paperclip-runtime", "cache");
      expect(result.applied).toBe(true);
      if (!result.applied) throw new Error("expected applied");
      expect(result.appliedEnv.npm_config_cache).toBe(`${rootCache}/npm`);
    } finally {
      await chmod(roDir, 0o700).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves the run env unchanged if mkdir fails or times out", async () => {
    const env = { HOME: "/tmp/h" };
    const failed = await prepareSandboxToolCaches({
      runId: "r-fail",
      target: sandboxTarget(),
      env,
      runShellCommand: vi.fn(async () => ({
        exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "permission denied", pid: null, startedAt: "",
      })),
    });
    expect(failed).toEqual({ applied: false, env, reason: "mkdir_failed", detail: "exit=1 timedOut=false permission denied" });
  });

  it("merges applied sandbox tool caches into configuredTaskEnvironment so PAPERCLIP_CONFIGURED_ENV_KEYS carries them across runnerd", () => {
    const applied = {
      npm_config_cache: "/cache/npm",
      npm_config_store_dir: "/cache/pnpm-store",
      COREPACK_HOME: "/cache/corepack",
      COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
      XDG_CACHE_HOME: "/cache/xdg",
      CARGO_HOME: "/cache/cargo",
      GOCACHE: "/cache/xdg/go-build",
      GOMODCACHE: `${cacheRoot}/go-mod`,
    };
    const merged = mergeSandboxToolCacheConfiguredEnv(
      { TASK_FLAG: "kept", NPM_CONFIG_CACHE: "/explicit/npm" },
      applied,
    );
    expect(merged.NPM_CONFIG_CACHE).toBe("/explicit/npm");
    expect(merged.npm_config_cache).toBeUndefined();
    expect(merged.npm_config_store_dir).toBe("/cache/pnpm-store");
    expect(merged.COREPACK_ENABLE_DOWNLOAD_PROMPT).toBe("0");

    const projection = configuredEnvironmentProjection(merged);
    const decoded = configuredEnvironment(projection);
    expect(decoded).toMatchObject({
      TASK_FLAG: "kept",
      NPM_CONFIG_CACHE: "/explicit/npm",
      npm_config_store_dir: "/cache/pnpm-store",
      COREPACK_HOME: "/cache/corepack",
      COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
      XDG_CACHE_HOME: "/cache/xdg",
      CARGO_HOME: "/cache/cargo",
      GOCACHE: "/cache/xdg/go-build",
      GOMODCACHE: `${cacheRoot}/go-mod`,
    });
  });

  it("leaves sandbox tool caches under .paperclip-runtime/cache out of the workspace snapshot archive", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-tool-cache-archive-"));
    const sourceDir = path.join(root, "source");
    const restoredDir = path.join(root, "restored");
    const archivePath = path.join(root, "snapshot.pcws");
    await mkdir(sourceDir, { recursive: true });
    try {
      await writeFile(path.join(sourceDir, "README.md"), "kept\n");
      for (const relative of ["npm/_cacache/index", "pnpm-store/v3/files/00/blob", "xdg/go-build/00/obj", "go-mod/cache/mod.zip"]) {
        const target = path.join(sourceDir, ".paperclip-runtime", "cache", relative);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, "cache\n");
      }
      const snapshot = await captureRemoteWorkspaceDirectory({ cwd: sourceDir, archivePath, requireNoGit: true });
      const directories = await readRemoteWorkspaceArchiveDirectories(archivePath, snapshot.manifestDigest);
      expect(JSON.stringify(directories)).not.toContain(".paperclip-runtime");
      await restoreRemoteWorkspaceArchive({
        archivePath,
        targetDir: restoredDir,
        expectedManifestDigest: snapshot.manifestDigest,
      });
      expect(await readFile(path.join(restoredDir, "README.md"), "utf8")).toBe("kept\n");
      await expect(lstat(path.join(restoredDir, ".paperclip-runtime"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("recognizes only paths inside the workspace cache root as workspace-owned", () => {
    expect(isSandboxToolCachePath(remoteCwd, expectedFallbackEnv.XDG_CACHE_HOME)).toBe(true);
    expect(isSandboxToolCachePath(remoteCwd, cacheRoot)).toBe(true);
    expect(isSandboxToolCachePath(remoteCwd, "/home/paperclip/.cache")).toBe(false);
    expect(isSandboxToolCachePath(remoteCwd, `${cacheRoot}-other/xdg`)).toBe(false);
    expect(isSandboxToolCachePath(remoteCwd, `${cacheRoot}/../../../etc`)).toBe(false);
    expect(isSandboxToolCachePath(remoteCwd, ".paperclip-runtime/cache/xdg")).toBe(false);
    expect(isSandboxToolCachePath(remoteCwd, undefined)).toBe(false);
  });
});
