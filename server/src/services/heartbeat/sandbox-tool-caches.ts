import path from "node:path";
import {
  runAdapterExecutionTargetShellCommand,
  type AdapterExecutionTarget,
} from "@paperclipai/adapter-utils/execution-target";
import { isVitestWorkerSetting } from "../../vendor/paperclip-runner/index.js";

/**
 * Sandbox tool caches (APP-20 / APP-21).
 *
 * A sandbox pod mounts `/tmp` as an emptyDir, and package stores / build caches
 * can easily outgrow it (or fill `/workspace` with unlinked clones) unless their
 * cache env variables point at a writable off-`/tmp` volume AND survive the
 * native runner's cleared process environment (`PAPERCLIP_CONFIGURED_ENV_KEYS`).
 *
 * Resolution order per key:
 * 1. Explicit Paperclip operator / agent / task env (`input.env`) always wins.
 * 2. Sandbox container env (for example a dedicated cache volume mounted by the
 *    pod spec or an admission policy, with `npm_config_cache`,
 *    `npm_config_store_dir`, `COREPACK_HOME`, `COREPACK_ENABLE_DOWNLOAD_PROMPT`,
 *    `XDG_CACHE_HOME`, `CARGO_HOME`, `GOMODCACHE`, `GOCACHE`) is preserved when
 *    it points at a writable non-`/tmp` absolute directory — and forwarded into
 *    `configuredTaskEnvironment` so `paperclip-runnerd`'s `.env_clear()` and
 *    driver sanitizers do not strip it.
 * 3. Workspace-volume fallback under `<remoteCwd>/.paperclip-runtime/cache/`:
 *    - `.paperclip-runtime` is git-ignored and excluded from sync-out and the
 *      workspace snapshot, so cache contents never ship back as edits.
 *    - When `npm_config_store_dir` falls back to the workspace volume, it
 *      shares a filesystem with `node_modules`, so pnpm is asked for hardlinks
 *      (`npm_config_package_import_method=hardlink`). On XFS, pnpm's default
 *      reflink clones are separate inodes charged in full by kubelet quotas
 *      (7.2 GB against 3.7 GB). When the container supplies its own store dir
 *      (often on a separate mount), hardlink is not forced.
 *    - Go writes `GOMODCACHE` read-only (`0444`). That is safe here because
 *      `.paperclip-runtime` is preserved by workspace wipes and the volume goes
 *      away with the pod. `GOCACHE` is also pinned to `<resolved XDG>/go-build`
 *      so it stays off `/tmp` and out of per-session directories even when a
 *      runner driver isolates `XDG_CACHE_HOME`.
 *
 * Provider homes and `TMPDIR` stay where they are. A `TMPDIR` inside
 * `<remoteCwd>/.paperclip-runtime/` sits inside the workspace repo's ignored
 * tree, so Git run from a temp dir finds the workspace repo and
 * `git ls-files --ignored --directory` fails; Paperclip's Git runner drops
 * `GIT_*` env, so `GIT_CEILING_DIRECTORIES` cannot fence it off.
 */
export const SANDBOX_TOOL_CACHE_RELATIVE_ROOT = path.posix.join(".paperclip-runtime", "cache");

const SANDBOX_TOOL_CACHE_FALLBACK_DIRECTORIES = {
  npm_config_cache: "npm",
  npm_config_store_dir: "pnpm-store",
  XDG_CACHE_HOME: "xdg",
  // Go's build cache (GOCACHE) follows XDG_CACHE_HOME unless isolated, while
  // the module cache defaults to $GOPATH/pkg/mod ($HOME/go). Move only the
  // module cache: GOPATH also decides where `go install` puts binaries.
  GOMODCACHE: "go-mod",
} as const;

const CONTAINER_PRESERVED_DIRECTORY_KEYS = [
  "COREPACK_HOME",
  "CARGO_HOME",
] as const;

const CONTAINER_PRESERVED_SCALAR_KEYS = [
  "COREPACK_ENABLE_DOWNLOAD_PROMPT",
  "PAPERCLIP_VITEST_MAX_WORKERS",
] as const;

const GO_BUILD_CACHE_KEY = "GOCACHE" as const;
const PNPM_IMPORT_METHOD_KEY = "npm_config_package_import_method" as const;

type SandboxToolCacheFallbackDirectoryKey = keyof typeof SANDBOX_TOOL_CACHE_FALLBACK_DIRECTORIES;
type ContainerPreservedDirectoryKey = typeof CONTAINER_PRESERVED_DIRECTORY_KEYS[number];
type ContainerPreservedScalarKey = typeof CONTAINER_PRESERVED_SCALAR_KEYS[number];

export type SandboxToolCacheKey =
  | SandboxToolCacheFallbackDirectoryKey
  | typeof GO_BUILD_CACHE_KEY
  | ContainerPreservedDirectoryKey
  | ContainerPreservedScalarKey
  | typeof PNPM_IMPORT_METHOD_KEY;

export const SANDBOX_TOOL_CACHE_KEYS = [
  ...(Object.keys(SANDBOX_TOOL_CACHE_FALLBACK_DIRECTORIES) as SandboxToolCacheFallbackDirectoryKey[]),
  GO_BUILD_CACHE_KEY,
  ...CONTAINER_PRESERVED_DIRECTORY_KEYS,
  ...CONTAINER_PRESERVED_SCALAR_KEYS,
  PNPM_IMPORT_METHOD_KEY,
] as const;

const SENTINEL_HEADER = "PAPERCLIP_SANDBOX_TOOL_CACHES_V1";

/**
 * True when `candidate` is an absolute POSIX path inside
 * `<remoteCwd>/.paperclip-runtime/cache` (or that directory itself). Used to
 * tell target-owned workspace cache paths apart from controller host paths.
 */
export function isSandboxToolCachePath(remoteCwd: string, candidate: unknown): boolean {
  if (typeof candidate !== "string" || !candidate.startsWith("/") || candidate.includes("\0")) return false;
  const root = path.posix.normalize(path.posix.join(remoteCwd, SANDBOX_TOOL_CACHE_RELATIVE_ROOT));
  const normalized = path.posix.normalize(candidate);
  return normalized === root || normalized.startsWith(`${root}/`);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function hasExplicitValue(env: Record<string, unknown>, key: string): boolean {
  // npm reads its config keys case-insensitively (npm_config_cache and
  // NPM_CONFIG_CACHE are the same setting), so either spelling counts as an
  // explicit operator or agent choice.
  const upper = key.toUpperCase();
  return Object.entries(env).some(
    ([candidate, value]) => candidate.toUpperCase() === upper && typeof value === "string" && value.trim().length > 0,
  );
}

function isSafeOffTmpAbsolutePath(candidate: string): boolean {
  if (!candidate.startsWith("/") || candidate.includes("\0") || candidate.includes("\n") || candidate.includes("\r")) {
    return false;
  }
  const segments = candidate.split("/");
  if (segments.includes("..")) return false;
  const normalized = path.posix.normalize(candidate);
  if (normalized === "/tmp" || normalized.startsWith("/tmp/")) return false;
  return true;
}

function isSafeScalarValue(key: typeof PNPM_IMPORT_METHOD_KEY | ContainerPreservedScalarKey, value: string): boolean {
  if (value.includes("\0") || value.includes("\n") || value.includes("\r")) return false;
  if (key === "PAPERCLIP_VITEST_MAX_WORKERS") return isVitestWorkerSetting(value);
  if (key === "COREPACK_ENABLE_DOWNLOAD_PROMPT") return /^[01]$/.test(value);
  if (key === PNPM_IMPORT_METHOD_KEY) return /^[a-z][a-z0-9-]{0,31}$/.test(value);
  return false;
}

/**
 * The workspace-volume fallback cache env for a run in `remoteCwd`. Keys the
 * run env already sets are left out, so an explicit operator or agent value wins.
 */
export function buildSandboxToolCacheEnv(
  remoteCwd: string,
  existingEnv: Record<string, unknown>,
): { env: Partial<Record<SandboxToolCacheKey, string>>; directories: string[] } {
  const root = path.posix.join(remoteCwd, SANDBOX_TOOL_CACHE_RELATIVE_ROOT);
  const env: Partial<Record<SandboxToolCacheKey, string>> = {};
  const directories: string[] = [];
  for (const key of Object.keys(SANDBOX_TOOL_CACHE_FALLBACK_DIRECTORIES) as SandboxToolCacheFallbackDirectoryKey[]) {
    if (hasExplicitValue(existingEnv, key)) continue;
    const directory = path.posix.join(root, SANDBOX_TOOL_CACHE_FALLBACK_DIRECTORIES[key]);
    env[key] = directory;
    directories.push(directory);
  }
  if (env.XDG_CACHE_HOME && !hasExplicitValue(existingEnv, GO_BUILD_CACHE_KEY)) {
    const goBuildDir = path.posix.join(env.XDG_CACHE_HOME, "go-build");
    env[GO_BUILD_CACHE_KEY] = goBuildDir;
    directories.push(goBuildDir);
  }
  if (env.npm_config_store_dir && !hasExplicitValue(existingEnv, PNPM_IMPORT_METHOD_KEY)) {
    env[PNPM_IMPORT_METHOD_KEY] = "hardlink";
  }
  return { env, directories };
}

/**
 * Merges applied sandbox tool cache entries into `configuredTaskEnvironment`
 * so `configuredEnvironmentProjection` (`PAPERCLIP_CONFIGURED_ENV_KEYS`)
 * carries them through `paperclip-runner`'s cleared environment to every
 * provider and shell tool. Explicit configured keys always win.
 */
export function mergeSandboxToolCacheConfiguredEnv(
  configuredTaskEnv: Record<string, string>,
  appliedEnv: Partial<Record<SandboxToolCacheKey, string>>,
): Record<string, string> {
  let merged: Record<string, string> | null = null;
  for (const [key, value] of Object.entries(appliedEnv)) {
    if (typeof value !== "string" || value.length === 0) continue;
    if (hasExplicitValue(configuredTaskEnv, key)) continue;
    if (!merged) merged = { ...configuredTaskEnv };
    merged[key] = value;
  }
  return merged ?? configuredTaskEnv;
}

function shellEnvLookupExpression(key: string): string {
  const upper = key.toUpperCase();
  if (upper !== key) return `\${${key}:-\${${upper}:-}}`;
  return `\${${key}:-}`;
}

function buildSandboxToolCacheProbeScript(
  remoteCwd: string,
  existingEnv: Record<string, unknown>,
): { script: string; hasWork: boolean } {
  const root = path.posix.join(remoteCwd, SANDBOX_TOOL_CACHE_RELATIVE_ROOT);
  const lines: string[] = [
    "umask 077",
    "usable_container_dir() {",
    '  case "$1" in',
    "    /*) ;;",
    "    *) return 1 ;;",
    "  esac",
    '  case "$1" in',
    "    /tmp|/tmp/*) return 1 ;;",
    "  esac",
    '  case "/$1/" in',
    "    */../*) return 1 ;;",
    "  esac",
    '  case "$1" in',
    "    *'",
    "'*) return 1 ;;",
    "  esac",
    '  mkdir -p "$1" 2>/dev/null && [ -d "$1" ] && [ -w "$1" ]',
    "}",
    `printf '%s\\n' ${shellQuote(SENTINEL_HEADER)}`,
  ];

  let hasWork = false;
  let tracksXdg = false;

  for (const key of Object.keys(SANDBOX_TOOL_CACHE_FALLBACK_DIRECTORIES) as SandboxToolCacheFallbackDirectoryKey[]) {
    if (hasExplicitValue(existingEnv, key)) continue;
    hasWork = true;
    const fallback = path.posix.join(root, SANDBOX_TOOL_CACHE_FALLBACK_DIRECTORIES[key]);
    const lookup = shellEnvLookupExpression(key);
    lines.push(`val="${lookup}"`);
    lines.push('if [ -n "$val" ] && usable_container_dir "$val"; then');
    lines.push(`  printf 'C\\t%s\\t%s\\n' ${shellQuote(key)} "$val"`);
    if (key === "XDG_CACHE_HOME") {
      tracksXdg = true;
      lines.push('  resolved_xdg="$val"');
      lines.push('  resolved_xdg_src="C"');
    }
    lines.push("else");
    lines.push(`  mkdir -p ${shellQuote(fallback)} && chmod 700 ${shellQuote(fallback)} || exit 1`);
    lines.push(`  printf 'W\\t%s\\t%s\\n' ${shellQuote(key)} ${shellQuote(fallback)}`);
    if (key === "XDG_CACHE_HOME") {
      lines.push(`  resolved_xdg=${shellQuote(fallback)}`);
      lines.push('  resolved_xdg_src="W"');
    }
    lines.push("fi");
  }

  if (!hasExplicitValue(existingEnv, GO_BUILD_CACHE_KEY)) {
    hasWork = true;
    const lookup = shellEnvLookupExpression(GO_BUILD_CACHE_KEY);
    lines.push(`val="${lookup}"`);
    lines.push('if [ -n "$val" ] && usable_container_dir "$val"; then');
    lines.push(`  printf 'C\\t%s\\t%s\\n' ${shellQuote(GO_BUILD_CACHE_KEY)} "$val"`);
    if (tracksXdg) {
      lines.push('elif [ -n "${resolved_xdg:-}" ]; then');
      lines.push('  go_build="${resolved_xdg%/}/go-build"');
      lines.push('  if mkdir -p "$go_build" 2>/dev/null && [ -w "$go_build" ]; then');
      lines.push('    if [ "${resolved_xdg_src:-W}" = "W" ]; then chmod 700 "$go_build" || exit 1; fi');
      lines.push(`    printf '%s\\t%s\\t%s\\n' "\${resolved_xdg_src:-W}" ${shellQuote(GO_BUILD_CACHE_KEY)} "$go_build"`);
      lines.push("  fi");
    }
    lines.push("fi");
  }

  for (const key of CONTAINER_PRESERVED_DIRECTORY_KEYS) {
    if (hasExplicitValue(existingEnv, key)) continue;
    hasWork = true;
    const lookup = shellEnvLookupExpression(key);
    lines.push(`val="${lookup}"`);
    lines.push('if [ -n "$val" ] && usable_container_dir "$val"; then');
    lines.push(`  printf 'C\\t%s\\t%s\\n' ${shellQuote(key)} "$val"`);
    lines.push("fi");
  }

  for (const key of [...CONTAINER_PRESERVED_SCALAR_KEYS, PNPM_IMPORT_METHOD_KEY] as const) {
    if (hasExplicitValue(existingEnv, key)) continue;
    hasWork = true;
    const lookup = shellEnvLookupExpression(key);
    lines.push(`val="${lookup}"`);
    // Reject line breaks before framing. Otherwise a valid first line alone
    // could pass validation or a second line could introduce another entry.
    lines.push('case "$val" in', "  *'\n'*|*'\r'*) val= ;;", "esac");
    lines.push('if [ -n "$val" ]; then');
    lines.push(`  printf 'C\\t%s\\t%s\\n' ${shellQuote(key)} "$val"`);
    lines.push("fi");
  }

  return { script: lines.join("\n"), hasWork };
}

function parseSandboxToolCacheProbeOutput(
  stdout: string,
  remoteCwd: string,
  existingEnv: Record<string, unknown>,
): { appliedEnv: Partial<Record<SandboxToolCacheKey, string>>; targetXdgCacheHome?: string } | null {
  const lines = stdout.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => line.trim() === SENTINEL_HEADER);
  if (headerIndex === -1) return null;

  const fallback = buildSandboxToolCacheEnv(remoteCwd, existingEnv).env;
  const fallbackKeys = new Set<string>(Object.keys(SANDBOX_TOOL_CACHE_FALLBACK_DIRECTORIES));
  const preservedDirKeys = new Set<string>(CONTAINER_PRESERVED_DIRECTORY_KEYS);
  const scalarKeys = new Set<string>([...CONTAINER_PRESERVED_SCALAR_KEYS, PNPM_IMPORT_METHOD_KEY]);

  const appliedEnv: Partial<Record<SandboxToolCacheKey, string>> = {};
  let storeFromWorkspace = false;

  for (const rawLine of lines.slice(headerIndex + 1)) {
    if (!rawLine) continue;
    const parts = rawLine.split("\t");
    if (parts.length !== 3) continue;
    const [source, key, value] = parts;
    if (source !== "C" && source !== "W") continue;
    if (hasExplicitValue(existingEnv, key)) continue;

    if (fallbackKeys.has(key)) {
      const validPath = source === "W"
        ? isSandboxToolCachePath(remoteCwd, value)
        : isSafeOffTmpAbsolutePath(value);
      if (!validPath) continue;
      const typedKey = key as SandboxToolCacheFallbackDirectoryKey;
      appliedEnv[typedKey] = path.posix.normalize(value);
      if (typedKey === "npm_config_store_dir") {
        storeFromWorkspace = source === "W";
      }
      continue;
    }

    if (key === GO_BUILD_CACHE_KEY) {
      const validPath = source === "W"
        ? isSandboxToolCachePath(remoteCwd, value)
        : isSafeOffTmpAbsolutePath(value);
      if (!validPath) continue;
      appliedEnv[GO_BUILD_CACHE_KEY] = path.posix.normalize(value);
      continue;
    }

    if (preservedDirKeys.has(key)) {
      if (source !== "C" || !isSafeOffTmpAbsolutePath(value)) continue;
      appliedEnv[key as ContainerPreservedDirectoryKey] = path.posix.normalize(value);
      continue;
    }

    if (scalarKeys.has(key)) {
      const typedKey = key as typeof PNPM_IMPORT_METHOD_KEY | ContainerPreservedScalarKey;
      if (source !== "C" || !isSafeScalarValue(typedKey, value)) continue;
      appliedEnv[typedKey] = value;
    }
  }

  // Fill any expected fallback key that was missing or rejected in probe output.
  for (const key of Object.keys(SANDBOX_TOOL_CACHE_FALLBACK_DIRECTORIES) as SandboxToolCacheFallbackDirectoryKey[]) {
    if (hasExplicitValue(existingEnv, key) || appliedEnv[key]) continue;
    if (fallback[key]) {
      appliedEnv[key] = fallback[key];
      if (key === "npm_config_store_dir") storeFromWorkspace = true;
    }
  }

  if (
    storeFromWorkspace &&
    appliedEnv.npm_config_store_dir &&
    !appliedEnv[PNPM_IMPORT_METHOD_KEY] &&
    !hasExplicitValue(existingEnv, PNPM_IMPORT_METHOD_KEY)
  ) {
    appliedEnv[PNPM_IMPORT_METHOD_KEY] = "hardlink";
  }

  return {
    appliedEnv,
    targetXdgCacheHome: appliedEnv.XDG_CACHE_HOME,
  };
}

export type SandboxToolCachesResult =
  | {
      applied: true;
      env: Record<string, unknown>;
      appliedEnv: Partial<Record<SandboxToolCacheKey, string>>;
      /** Sandbox-verified XDG_CACHE_HOME (container cache volume or workspace cache root). */
      targetXdgCacheHome?: string;
    }
  | {
      applied: false;
      env: Record<string, unknown>;
      reason: "not_sandbox" | "provider_task" | "nothing_to_set" | "mkdir_failed";
      detail?: string;
    };

/**
 * Resolves and prepares sandbox tool cache directories and env before the agent
 * command runs.
 *
 * Only command-capable sandbox targets change. Local and SSH runs keep their
 * env, and provider-owned runner tasks decide their own runtime layout. If the
 * probe/mkdir command fails, the env is returned unchanged.
 */
export async function prepareSandboxToolCaches(input: {
  runId: string;
  target: AdapterExecutionTarget | null | undefined;
  env: Record<string, unknown>;
  runShellCommand?: typeof runAdapterExecutionTargetShellCommand;
}): Promise<SandboxToolCachesResult> {
  const target = input.target;
  if (!target || target.kind !== "remote" || target.transport !== "sandbox") {
    return { applied: false, env: input.env, reason: "not_sandbox" };
  }
  if (target.runnerTask) return { applied: false, env: input.env, reason: "provider_task" };
  const { script, hasWork } = buildSandboxToolCacheProbeScript(target.remoteCwd, input.env);
  if (!hasWork) return { applied: false, env: input.env, reason: "nothing_to_set" };
  const runShellCommand = input.runShellCommand ?? runAdapterExecutionTargetShellCommand;
  let stdout = "";
  try {
    const result = await runShellCommand(input.runId, target, script, {
      cwd: target.remoteCwd,
      env: {},
      timeoutSec: 30,
    });
    if (result.timedOut || result.exitCode !== 0) {
      return {
        applied: false,
        env: input.env,
        reason: "mkdir_failed",
        detail: `exit=${result.exitCode} timedOut=${result.timedOut} ${(result.stderr ?? "").trim().slice(-512)}`.trim(),
      };
    }
    stdout = result.stdout ?? "";
  } catch (error) {
    return {
      applied: false,
      env: input.env,
      reason: "mkdir_failed",
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  const parsed = parseSandboxToolCacheProbeOutput(stdout, target.remoteCwd, input.env);
  if (parsed) {
    if (Object.keys(parsed.appliedEnv).length === 0) {
      return { applied: false, env: input.env, reason: "nothing_to_set" };
    }
    return {
      applied: true,
      env: { ...input.env, ...parsed.appliedEnv },
      appliedEnv: parsed.appliedEnv,
      ...(parsed.targetXdgCacheHome ? { targetXdgCacheHome: parsed.targetXdgCacheHome } : {}),
    };
  }

  // Fallback for stubbed shell runners that return exitCode 0 with empty stdout.
  const fallback = buildSandboxToolCacheEnv(target.remoteCwd, input.env);
  if (fallback.directories.length === 0) {
    return { applied: false, env: input.env, reason: "nothing_to_set" };
  }
  return {
    applied: true,
    env: { ...input.env, ...fallback.env },
    appliedEnv: fallback.env,
    ...(fallback.env.XDG_CACHE_HOME ? { targetXdgCacheHome: fallback.env.XDG_CACHE_HOME } : {}),
  };
}
