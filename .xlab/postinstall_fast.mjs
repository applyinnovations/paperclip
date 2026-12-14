#!/usr/bin/env node
// Fast, lockfile-driven postinstall runner and workspace symlink repair for
// .xlab/dev.sh (APP-3405).
//
// Why this exists:
//   When .xlab/dev.sh restores an exact Nix-verified pnpm store, `pnpm install
//   --frozen-lockfile --offline --no-verify-store-integrity --ignore-scripts`
//   materialises all 1,353 packages and workspace links in ~14s, whereas letting
//   pnpm 9 execute lifecycle scripts adds ~20-30s of repeated workspace bin
//   re-linking across 36 workspaces for ~1s of actual script work.
//
//   This helper discovers every installed package in node_modules/.pnpm with
//   preinstall/install/postinstall scripts, runs them concurrently (honoring
//   `optional: true` from pnpm-lock.yaml just like pnpm, failing hard on any
//   required package error), runs all workspace postinstall scripts, and repairs
//   any stale workspace:* symlinks (same contract as
//   scripts/ensure-workspace-package-links.ts without tsx startup overhead).
//
// Usage:
//   node .xlab/postinstall_fast.mjs              # dep hooks + workspace hooks + links
//   node .xlab/postinstall_fast.mjs --links-only # workspace symlink check/repair only

import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(process.env.XLAB_POSTINSTALL_ROOT || path.resolve(scriptDir, ".."));
const linksOnly = process.argv.includes("--links-only");

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Parse snapshot keys marked `optional: true` in pnpm-lock.yaml.
 * Returns a Set of package `name@version` strings (e.g. `cpu-features@0.0.10`).
 */
function parseOptionalPackages(lockfilePath) {
  const optional = new Set();
  if (!fs.existsSync(lockfilePath)) return optional;
  const text = fs.readFileSync(lockfilePath, "utf8");
  let inSnapshots = false;
  let currentKey = null;
  for (const rawLine of text.split(/\r?\n/)) {
    if (!inSnapshots) {
      if (rawLine === "snapshots:") inSnapshots = true;
      continue;
    }
    if (rawLine.length > 0 && !rawLine.startsWith(" ")) {
      break;
    }
    if (rawLine.startsWith("  ") && !rawLine.startsWith("    ") && rawLine.endsWith(":")) {
      let key = rawLine.slice(2, -1).trim();
      if ((key.startsWith("'") && key.endsWith("'")) || (key.startsWith('"') && key.endsWith('"'))) {
        key = key.slice(1, -1);
      }
      // Strip peer dependency suffix `(foo@1.0.0)` to get `name@version`.
      const parenIdx = key.indexOf("(");
      currentKey = parenIdx >= 0 ? key.slice(0, parenIdx) : key;
    } else if (currentKey && rawLine.trim() === "optional: true") {
      optional.add(currentKey);
    }
  }
  return optional;
}

/**
 * Discover unique dependency packages under node_modules/.pnpm that define
 * preinstall, install, or postinstall scripts.
 */
function discoverDepHookPackages(repoRoot) {
  const pnpmDir = path.join(repoRoot, "node_modules", ".pnpm");
  if (!fs.existsSync(pnpmDir)) return [];

  const seenRealDirs = new Set();
  const found = [];

  for (const entry of fs.readdirSync(pnpmDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const nmDir = path.join(pnpmDir, entry.name, "node_modules");
    if (!fs.existsSync(nmDir)) continue;

    let pkgEntries;
    try {
      pkgEntries = fs.readdirSync(nmDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const pkgEntry of pkgEntries) {
      if (pkgEntry.name === ".bin" || pkgEntry.name.startsWith(".")) continue;
      if (pkgEntry.name.startsWith("@")) {
        const scopeDir = path.join(nmDir, pkgEntry.name);
        let scopedEntries;
        try {
          scopedEntries = fs.readdirSync(scopeDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const scoped of scopedEntries) {
          inspectDepDir(path.join(scopeDir, scoped.name), nmDir, seenRealDirs, found);
        }
      } else {
        inspectDepDir(path.join(nmDir, pkgEntry.name), nmDir, seenRealDirs, found);
      }
    }
  }

  found.sort((a, b) => a.id.localeCompare(b.id));
  return found;
}

function inspectDepDir(pkgDir, nmDir, seenRealDirs, found) {
  let realDir;
  try {
    // Only run scripts for the canonical directory inside its own .pnpm entry,
    // not symlinks pointing to another package's directory.
    if (fs.lstatSync(pkgDir).isSymbolicLink()) return;
    realDir = fs.realpathSync(pkgDir);
  } catch {
    return;
  }
  if (seenRealDirs.has(realDir)) return;
  seenRealDirs.add(realDir);

  const pkgJsonPath = path.join(realDir, "package.json");
  const pkgJson = readJsonSafe(pkgJsonPath);
  if (!pkgJson || !pkgJson.scripts || typeof pkgJson.scripts !== "object") return;

  const hooks = [];
  for (const stage of ["preinstall", "install", "postinstall"]) {
    if (typeof pkgJson.scripts[stage] === "string" && pkgJson.scripts[stage].trim().length > 0) {
      hooks.push({ stage, cmd: pkgJson.scripts[stage] });
    }
  }
  if (hooks.length === 0) return;

  const name = typeof pkgJson.name === "string" ? pkgJson.name : path.basename(realDir);
  const version = typeof pkgJson.version === "string" ? pkgJson.version : "";
  const id = version ? `${name}@${version}` : name;
  found.push({ id, name, version, dir: realDir, nmDir, hooks });
}

function runShell(cmd, cwd, extraBinDirs) {
  return new Promise((resolve) => {
    const pathParts = [...extraBinDirs, process.env.PATH || ""].filter(Boolean);
    const child = spawn("sh", ["-c", cmd], {
      cwd,
      env: { ...process.env, PATH: pathParts.join(path.delimiter) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.once("error", (err) => {
      resolve({ code: 1, output: `${output}\n${err.message}` });
    });
    child.once("close", (code) => {
      resolve({ code: code ?? 1, output });
    });
  });
}

async function runWithConcurrency(items, concurrency, fn) {
  let idx = 0;
  const errors = [];
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx++];
      try {
        await fn(current);
      } catch (err) {
        errors.push(err);
      }
    }
  });
  await Promise.all(workers);
  if (errors.length > 0) {
    throw errors[0];
  }
}

function discoverWorkspacePackagePaths(repoRoot) {
  const packagePaths = new Map();
  const ignoredDirNames = new Set([".git", ".paperclip", "dist", "node_modules"]);

  function visit(dirPath) {
    if (!fs.existsSync(dirPath)) return;
    const packageJsonPath = path.join(dirPath, "package.json");
    if (fs.existsSync(packageJsonPath)) {
      const packageJson = readJsonSafe(packageJsonPath);
      if (packageJson && typeof packageJson.name === "string" && packageJson.name.length > 0) {
        packagePaths.set(packageJson.name, dirPath);
      }
    }
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (ignoredDirNames.has(entry.name)) continue;
      visit(path.join(dirPath, entry.name));
    }
  }

  for (const top of ["packages", "server", "ui", "cli"]) {
    visit(path.join(repoRoot, top));
  }
  return packagePaths;
}

async function runDepPostinstalls(repoRoot) {
  const optionalPkgs = parseOptionalPackages(path.join(repoRoot, "pnpm-lock.yaml"));
  const depPkgs = discoverDepHookPackages(repoRoot);
  if (depPkgs.length === 0) return;

  const rootBin = path.join(repoRoot, "node_modules", ".bin");
  const concurrency = Math.max(1, Math.min(4, os.cpus().length || 2));

  await runWithConcurrency(depPkgs, concurrency, async (pkg) => {
    const binDirs = [
      path.join(pkg.nmDir, ".bin"),
      path.join(pkg.dir, "node_modules", ".bin"),
      rootBin,
    ].filter((d) => fs.existsSync(d));

    for (const hook of pkg.hooks) {
      const res = await runShell(hook.cmd, pkg.dir, binDirs);
      if (res.code !== 0) {
        if (optionalPkgs.has(pkg.id)) {
          process.stderr.write(`::: postinstall-fast: optional ${pkg.id} ${hook.stage} skipped (exit ${res.code})\n`);
          return;
        }
        throw new Error(
          `postinstall-fast: ${pkg.id} ${hook.stage} failed (exit ${res.code}):\n${res.output.trim()}`,
        );
      }
    }
  });
}

async function runWorkspacePostinstalls(repoRoot, workspacePackagePaths) {
  const rootBin = path.join(repoRoot, "node_modules", ".bin");
  // Order: root first, then packages/* (so internal packages like paperclip-runner
  // run before server/cli/ui that depend on them).
  const candidateDirs = [
    repoRoot,
    ...Array.from(new Set(workspacePackagePaths.values())).sort((a, b) => {
      const ra = path.relative(repoRoot, a);
      const rb = path.relative(repoRoot, b);
      const rank = (r) => (r.startsWith("packages/") ? 0 : 1);
      return rank(ra) - rank(rb) || ra.localeCompare(rb);
    }),
  ];

  for (const dir of candidateDirs) {
    const pkgJson = readJsonSafe(path.join(dir, "package.json"));
    const script = pkgJson?.scripts?.postinstall;
    if (typeof script !== "string" || script.trim().length === 0) continue;
    const binDirs = [path.join(dir, "node_modules", ".bin"), rootBin].filter((d) => fs.existsSync(d));
    const res = await runShell(script, dir, binDirs);
    if (res.code !== 0) {
      const rel = path.relative(repoRoot, dir) || ".";
      throw new Error(`postinstall-fast: workspace ${rel} postinstall failed (exit ${res.code}):\n${res.output.trim()}`);
    }
  }
}

async function ensureWorkspaceLinks(repoRoot, workspacePackagePaths) {
  const workspaceDirs = Array.from(
    new Set(
      Array.from(workspacePackagePaths.values())
        .map((pkgPath) => path.relative(repoRoot, pkgPath))
        .filter((d) => d.length > 0),
    ),
  ).sort();

  for (const workspaceDir of workspaceDirs) {
    const nodeModulesDir = path.join(repoRoot, workspaceDir, "node_modules");
    if (!fs.existsSync(nodeModulesDir)) continue;

    const packageJson = readJsonSafe(path.join(repoRoot, workspaceDir, "package.json"));
    if (!packageJson) continue;
    const dependencies = {
      ...(packageJson.dependencies || {}),
      ...(packageJson.devDependencies || {}),
    };

    for (const [packageName, version] of Object.entries(dependencies)) {
      if (typeof version !== "string" || !version.startsWith("workspace:")) continue;
      const expectedPath = workspacePackagePaths.get(packageName);
      if (!expectedPath) continue;

      const linkPath = path.join(repoRoot, workspaceDir, "node_modules", ...packageName.split("/"));
      let actualPath = null;
      if (fs.existsSync(linkPath)) {
        try {
          actualPath = path.resolve(fs.realpathSync(linkPath));
        } catch {
          actualPath = null;
        }
      }
      if (actualPath === path.resolve(expectedPath)) continue;

      await fsp.mkdir(path.dirname(linkPath), { recursive: true });
      await fsp.rm(linkPath, { recursive: true, force: true });
      await fsp.symlink(path.resolve(expectedPath), linkPath);
    }
  }
}

async function main() {
  const workspacePackagePaths = discoverWorkspacePackagePaths(rootDir);
  if (!linksOnly) {
    await runDepPostinstalls(rootDir);
    await runWorkspacePostinstalls(rootDir, workspacePackagePaths);
  }
  await ensureWorkspaceLinks(rootDir, workspacePackagePaths);
}

main().catch((err) => {
  process.stderr.write(`${err?.stack || err}\n`);
  process.exit(1);
});
