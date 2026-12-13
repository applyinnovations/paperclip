import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { writePortableOpenCodeShim } from "../../packages/paperclip-runner/scripts/provider-pack-executable-shims.mjs";
import { providerPackLibc } from "../../packages/paperclip-runner/scripts/provider-pack-runtime-tree.mjs";

const runner = fileURLToPath(new URL("../../packages/paperclip-runner/", import.meta.url));
const pin = JSON.parse(readFileSync(join(runner, "package.json"), "utf8")).dependencies["opencode-ai"];
const linuxX64Glibc = process.arch === "x64" && providerPackLibc() === "glibc";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "provider-shims-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pack = join(root, "temporary pack");
  mkdirSync(join(pack, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(pack, "package.json"), '{"type":"module"}');
  return { root, pack };
}

function installOpenCode(pack, version = pin) {
  const modules = join(pack, "node_modules");
  const entry = `.pnpm/opencode-ai@${pin}/node_modules/opencode-ai`;
  const installed = join(modules, entry);
  const baseline = join(installed, "..", "opencode-linux-x64-baseline");
  for (const [path, name] of [[installed, "opencode-ai"], [baseline, "opencode-linux-x64-baseline"]]) {
    mkdirSync(join(path, "bin"), { recursive: true });
    writeFileSync(join(path, "package.json"), JSON.stringify({ name, version: pin }));
  }
  symlinkSync(entry, join(modules, "opencode-ai"));
  writeFileSync(join(installed, "bin", "opencode.exe"), 'echo "postinstall script was not run" >&2\nexit 1\n', { mode: 0o755 });
  const executable = join(baseline, "bin", "opencode");
  if (linuxX64Glibc && version === pin) {
    // Use the lockfile installation, with no network or provider account.
    // Copy it so materialization cannot change the workspace's permissions.
    const installedRoot = realpathSync(join(runner, "node_modules/opencode-ai"));
    copyFileSync(join(dirname(installedRoot), "opencode-linux-x64-baseline/bin/opencode"), executable);
    return;
  }
  writeFileSync(executable, `#!/bin/sh\n[ "$1" = "--version" ] || exit 2\necho ${version}\n`, { mode: 0o755 });
}

test("replaces the pnpm deploy OpenCode placeholder in the pack before relocation", (t) => {
  const { root, pack } = fixture(t);
  installOpenCode(pack);
  writePortableOpenCodeShim(pack, { platform: "linux", architecture: "x64", libc: "glibc" });
  const relocated = join(root, "relocated pack");
  renameSync(pack, relocated);
  const result = spawnSync(join(relocated, "node_modules", ".bin", "opencode"), ["--version"], {
    cwd: root, env: { HOME: root, PATH: process.env.PATH }, encoding: "utf8", timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), pin);
});

test("the provider pack builder rejects a broken OpenCode binary after deploy", {
  skip: !linuxX64Glibc,
}, (t) => {
  const { root, pack } = fixture(t);
  installOpenCode(pack, "0.0.0");
  // Supply only the deployed package tree. A bad binary must end the build
  // before other providers are materialized or any pack can be published.
  writeFileSync(join(root, "pnpm"), '#!/bin/sh\nset -eu\nfor target do :; done\ncp -R "$DEPLOY_ROOT" "$target"\n', { mode: 0o755 });
  const builder = fileURLToPath(new URL("../../packages/paperclip-runner/scripts/build-provider-pack.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [builder, join(root, "output")], {
    cwd: root, env: { PATH: `${root}:${process.env.PATH}`, DEPLOY_ROOT: pack }, encoding: "utf8", timeout: 10_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes(`Materialized OpenCode executable did not report ${pin}`), result.stderr);
});

test("other OpenCode targets keep their platform-specific executable", (t) => {
  const { pack } = fixture(t);
  const bin = join(pack, "node_modules", "opencode-ai", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "opencode.exe"), "platform binary");
  for (const target of [
    { platform: "darwin", architecture: "x64" },
    { platform: "linux", architecture: "arm64", libc: "glibc" },
    { platform: "linux", architecture: "x64", libc: "musl" },
  ]) {
    writePortableOpenCodeShim(pack, target);
    assert.equal(readFileSync(join(bin, "opencode.exe"), "utf8"), "platform binary");
  }
});
