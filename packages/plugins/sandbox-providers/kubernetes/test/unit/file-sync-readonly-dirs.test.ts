import { afterEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { performSyncIn, type PodStreamExec } from "../../src/file-sync.js";
import { extractOverReadOnlyDirsScript } from "../../src/file-sync-readonly-dirs.js";

// APP-4283: a directory syncIn into a sandbox that a previous syncIn already
// populated must not fail on read-only directories, and must leave directories
// the archive does not carry exactly as it found them. Runs the generated
// script against the real host shell + tar, with a temp dir as the sandbox.

function makeRealExec(): PodStreamExec {
  return async (command, io) =>
    await new Promise((resolve, reject) => {
      const child = spawn(command[0], command.slice(1));
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf-8");
      });
      child.stdout.resume();
      child.on("error", reject);
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") reject(error);
      });
      if (io.stdin) io.stdin.pipe(child.stdin);
      else child.stdin.end();
      child.on("close", (code) => resolve({ exitCode: code ?? 0, stderr }));
    });
}

const tmpDirs: string[] = [];
async function makeTmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function chmodTreeWritable(dir: string): Promise<void> {
  await fs.chmod(dir, 0o755).catch(() => undefined);
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) await chmodTreeWritable(path.join(dir, entry.name));
  }
}

afterEach(async () => {
  for (const dir of tmpDirs.splice(0)) {
    await chmodTreeWritable(dir);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const modeOf = async (p: string) => (await fs.stat(p)).mode & 0o777;

async function makeSkill(host: string, body: string): Promise<string> {
  const skill = path.join(host, "new-secret");
  await chmodTreeWritable(skill);
  await fs.mkdir(path.join(skill, "scripts"), { recursive: true });
  await fs.writeFile(path.join(skill, "SKILL.md"), body);
  const script = path.join(skill, "scripts", "new-secret.sh");
  await fs.chmod(script, 0o755).catch(() => undefined);
  await fs.writeFile(script, `#!/bin/sh\necho ${body}\n`);
  await fs.chmod(script, 0o555);
  await fs.chmod(path.join(skill, "scripts"), 0o555);
  return skill;
}

async function syncSkill(skill: string, target: string, remoteDir: string, exclude?: string[]) {
  return await performSyncIn({
    exec: makeRealExec(),
    remoteDir,
    timeoutMs: 30_000,
    operations: [
      { operationId: "op-skill", files: [{ sourcePath: skill, targetPath: target, kind: "directory", exclude }] },
    ],
  });
}

describe("kubernetes directory syncIn over read-only directories", () => {
  it("re-syncs a skill whose read-only scripts/ already holds the same file", async () => {
    const remoteDir = await makeTmp("k8s-sandbox-");
    const host = await makeTmp("k8s-host-");
    const target = path.join(remoteDir, "skills", "new-secret");

    await syncSkill(await makeSkill(host, "v1"), target, remoteDir);
    // The first extract restored the archived read-only mode in the sandbox.
    expect(await modeOf(path.join(target, "scripts"))).toBe(0o555);

    // Before the fix: "tar: scripts/new-secret.sh: Cannot open: File exists" (exit 43).
    await expect(syncSkill(await makeSkill(host, "v2"), target, remoteDir)).resolves.toBeDefined();
    expect(await fs.readFile(path.join(target, "scripts", "new-secret.sh"), "utf-8")).toBe("#!/bin/sh\necho v2\n");
    expect(await modeOf(path.join(target, "scripts"))).toBe(0o555);

    // A third identical sync is still idempotent.
    await expect(syncSkill(await makeSkill(host, "v2"), target, remoteDir)).resolves.toBeDefined();
    expect(await modeOf(path.join(target, "scripts"))).toBe(0o555);
  });

  it("applies the archived mode when the source dir became writable", async () => {
    const remoteDir = await makeTmp("k8s-sandbox-");
    const host = await makeTmp("k8s-host-");
    const target = path.join(remoteDir, "skills", "new-secret");
    const skill = await makeSkill(host, "v1");
    await syncSkill(skill, target, remoteDir);
    expect(await modeOf(path.join(target, "scripts"))).toBe(0o555);

    await fs.chmod(path.join(skill, "scripts"), 0o750);
    await syncSkill(skill, target, remoteDir);
    expect(await modeOf(path.join(target, "scripts"))).toBe(0o750);
  });

  it("leaves read-only excluded, target-only and target-root directories untouched", async () => {
    const remoteDir = await makeTmp("k8s-sandbox-");
    const host = await makeTmp("k8s-host-");
    const target = path.join(remoteDir, "skills", "new-secret");
    const skill = await makeSkill(host, "v1");
    await fs.mkdir(path.join(skill, "cache"));
    await fs.writeFile(path.join(skill, "cache", "host-only"), "x");
    await syncSkill(skill, target, remoteDir, ["cache"]);

    // Sandbox-side state the archive does not carry.
    await fs.mkdir(path.join(target, "cache"));
    await fs.writeFile(path.join(target, "cache", "sandbox-only"), "keep");
    await fs.chmod(path.join(target, "cache"), 0o555);
    await fs.mkdir(path.join(target, "local", "nested"), { recursive: true });
    await fs.chmod(path.join(target, "local", "nested"), 0o500);
    await fs.chmod(path.join(target, "local"), 0o551);
    await fs.chmod(target, 0o555);

    await expect(syncSkill(await makeSkill(host, "v2"), target, remoteDir, ["cache"])).resolves.toBeDefined();
    expect(await fs.readFile(path.join(target, "SKILL.md"), "utf-8")).toBe("v2");
    expect(await modeOf(path.join(target, "scripts"))).toBe(0o555);
    expect(await modeOf(path.join(target, "cache"))).toBe(0o555);
    expect(await fs.readFile(path.join(target, "cache", "sandbox-only"), "utf-8")).toBe("keep");
    await expect(fs.stat(path.join(target, "cache", "host-only"))).rejects.toThrow();
    expect(await modeOf(path.join(target, "local"))).toBe(0o551);
    expect(await modeOf(path.join(target, "local", "nested"))).toBe(0o500);
    expect(await modeOf(target)).toBe(0o555);
  });

  it("restores original modes when the extract fails", async () => {
    const remoteDir = await makeTmp("k8s-sandbox-");
    const host = await makeTmp("k8s-host-");
    const target = path.join(remoteDir, "skills", "new-secret");
    const skill = await makeSkill(host, "v1");
    await syncSkill(skill, target, remoteDir);

    // A non-empty sandbox directory where the archive now carries a file makes
    // tar fail after the read-only directories were widened.
    await fs.writeFile(path.join(skill, "blocker"), "file");
    await fs.mkdir(path.join(target, "blocker", "inner"), { recursive: true });
    await fs.writeFile(path.join(target, "blocker", "inner", "x"), "x");
    await fs.mkdir(path.join(target, "local"));
    await fs.chmod(path.join(target, "local"), 0o555);
    await fs.chmod(target, 0o555);

    await expect(syncSkill(skill, target, remoteDir)).rejects.toThrow(/exit 43.*extract failed/s);
    expect(await modeOf(path.join(target, "local"))).toBe(0o555);
    expect(await modeOf(path.join(target, "scripts"))).toBe(0o555);
    expect(await modeOf(target)).toBe(0o555);
  });

  it("does not follow directory-to-symlink replacements when extract fails", async () => {
    const remoteDir = await makeTmp("k8s-sandbox-");
    const outsideDir = await makeTmp("k8s-outside-");
    const host = await makeTmp("k8s-host-");
    const target = path.join(remoteDir, "skills", "new-secret");
    const skill = await makeSkill(host, "v1");
    await syncSkill(skill, target, remoteDir);

    await fs.chmod(outsideDir, 0o755);
    const insideSibling = path.join(target, "inside_sibling");
    await fs.mkdir(insideSibling);
    await fs.chmod(insideSibling, 0o755);

    // Pre-existing empty read-only dirs in the target that the archive replaces
    // with symlinks (pointing outside the target and to an inside sibling dir)
    // before hitting a file/non-empty-dir conflict on zzz_blocker.
    await fs.mkdir(path.join(target, "aaa_old"));
    await fs.chmod(path.join(target, "aaa_old"), 0o555);
    await fs.mkdir(path.join(target, "aaa_old_inside"));
    await fs.chmod(path.join(target, "aaa_old_inside"), 0o555);
    await fs.mkdir(path.join(target, "local"));
    await fs.chmod(path.join(target, "local"), 0o555);
    await fs.mkdir(path.join(target, "zzz_blocker", "inner"), { recursive: true });
    await fs.writeFile(path.join(target, "zzz_blocker", "inner", "x"), "x");
    await fs.chmod(target, 0o555);

    await fs.symlink(outsideDir, path.join(skill, "aaa_old"));
    await fs.symlink(insideSibling, path.join(skill, "aaa_old_inside"));
    await fs.writeFile(path.join(skill, "zzz_blocker"), "file");

    await expect(syncSkill(skill, target, remoteDir)).rejects.toThrow(/exit 43.*extract failed/s);
    expect((await fs.lstat(path.join(target, "aaa_old"))).isSymbolicLink()).toBe(true);
    expect((await fs.lstat(path.join(target, "aaa_old_inside"))).isSymbolicLink()).toBe(true);
    // Neither the outside directory nor the inside symlink target may be chmodded.
    expect(await modeOf(outsideDir)).toBe(0o755);
    expect(await modeOf(insideSibling)).toBe(0o755);
    // Still-confined real directories retain failure-restoration semantics.
    expect(await modeOf(path.join(target, "local"))).toBe(0o555);
    expect(await modeOf(path.join(target, "scripts"))).toBe(0o555);
    expect(await modeOf(target)).toBe(0o555);
  });

  it("does not follow an ancestor component replaced by a symlink on failure or success", async () => {
    for (const tarExitCode of [1, 0]) {
      const remoteDir = await makeTmp("k8s-sandbox-");
      const outsideDir = await makeTmp("k8s-outside-");
      const fakeBin = await makeTmp("k8s-fake-bin-");
      const target = path.join(remoteDir, "skills", "new-secret");

      await fs.mkdir(path.join(outsideDir, "child"), { recursive: true });
      await fs.chmod(outsideDir, 0o755);
      await fs.chmod(path.join(outsideDir, "child"), 0o755);

      // `parent` is writable (0o755, so NOT recorded in `_pc_ro`), while
      // `parent/child` is read-only (0o555, recorded). Replacing `parent` with
      // a symlink leaves `parent/child` itself a non-symlink real directory on
      // the outside, so a final-component-only `-L` check would still escape.
      await fs.mkdir(path.join(target, "parent", "child"), { recursive: true });
      await fs.chmod(path.join(target, "parent", "child"), 0o555);
      await fs.chmod(path.join(target, "parent"), 0o755);
      await fs.mkdir(path.join(target, "confined", "child"), { recursive: true });
      await fs.chmod(path.join(target, "confined", "child"), 0o555);
      await fs.chmod(path.join(target, "confined"), 0o555);

      // Deterministic tar shim: replaces widened `parent/` (ancestor of
      // `parent/child`) with a symlink to `outsideDir`, then exits with
      // `tarExitCode` so both failure cleanup and success restoration run.
      const fakeTar = path.join(fakeBin, "tar");
      await fs.writeFile(
        fakeTar,
        [
          "#!/bin/sh",
          `rm -rf ${JSON.stringify(path.join(target, "parent"))}`,
          `ln -s ${JSON.stringify(outsideDir)} ${JSON.stringify(path.join(target, "parent"))}`,
          `exit ${tarExitCode}`,
        ].join("\n") + "\n",
      );
      await fs.chmod(fakeTar, 0o755);

      const script = [
        `PATH=${JSON.stringify(`${fakeBin}:${process.env.PATH ?? ""}`)}; export PATH;`,
        `_pc_root=$(realpath -- ${JSON.stringify(remoteDir)});`,
        `exec 9<${JSON.stringify(target)};`,
        ...extractOverReadOnlyDirsScript(0),
        `exec 9>&-;`,
      ].join("\n");

      const result = await makeRealExec()(["/bin/sh", "-c", script], {});
      expect(result.exitCode).toBe(tarExitCode === 0 ? 0 : 43);
      expect((await fs.lstat(path.join(target, "parent"))).isSymbolicLink()).toBe(true);
      expect(await modeOf(outsideDir)).toBe(0o755);
      expect(await modeOf(path.join(outsideDir, "child"))).toBe(0o755);
      expect(await modeOf(path.join(target, "confined"))).toBe(0o555);
      expect(await modeOf(path.join(target, "confined", "child"))).toBe(0o555);
    }
  });

  it("does not widen a pre-existing symlink pointing to an outside read-only directory", async () => {
    const remoteDir = await makeTmp("k8s-sandbox-");
    const outsideRo = await makeTmp("k8s-outside-ro-");
    const host = await makeTmp("k8s-host-");
    const target = path.join(remoteDir, "skills", "new-secret");
    const skill = await makeSkill(host, "v1");
    await syncSkill(skill, target, remoteDir);

    await fs.chmod(outsideRo, 0o555);
    await fs.symlink(outsideRo, path.join(target, "outside_link"));

    await expect(syncSkill(await makeSkill(host, "v2"), target, remoteDir)).resolves.toBeDefined();
    expect(await modeOf(outsideRo)).toBe(0o555);
    expect(await modeOf(path.join(target, "scripts"))).toBe(0o555);
  });
});
