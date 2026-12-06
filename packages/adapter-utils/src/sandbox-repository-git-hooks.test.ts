import { promises as fsPromises } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import {
  prepareSandboxManagedRuntime,
  type SandboxManagedRuntimeClient,
  type SandboxSyncOperation,
  type SandboxSyncResult,
} from "./sandbox-managed-runtime.js";
import {
  buildEnableRepositoryGitHooksCommand,
  listRepositoryRelativeDirs,
  repositoryGitHooksPostUploadCommand,
} from "./sandbox-repository-git-hooks.js";

const execFile = promisify(execFileCallback);
const sh = (command: string) => execFile("sh", ["-c", command], { maxBuffer: 32 * 1024 * 1024 });
const COMMIT = ["-c", "user.name=Agent", "-c", "user.email=agent@paperclip.dev", "commit", "-q"];

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", ["-C", cwd, ...args], { maxBuffer: 32 * 1024 * 1024 });
  return stdout.trim();
}
const hooksPath = (dir: string) => git(dir, ["config", "--local", "--get", "core.hooksPath"]).catch(() => null);

// A local-filesystem sandbox whose native `syncIn` records each operation and
// runs its post-upload commands; `directRuns` proves nothing bypasses `syncIn`.
function recordingClient(captured: SandboxSyncOperation[], directRuns: string[]): SandboxManagedRuntimeClient {
  return {
    makeDir: async (remotePath) => { await mkdir(remotePath, { recursive: true }); },
    writeFile: async (remotePath, bytes) => {
      await mkdir(path.dirname(remotePath), { recursive: true });
      await writeFile(remotePath, Buffer.from(bytes));
    },
    readFile: async (remotePath) => await readFile(remotePath),
    listFiles: async (remotePath) => (await readdir(remotePath, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isFile()).map((entry) => entry.name).sort(),
    remove: async (remotePath) => { await rm(remotePath, { recursive: true, force: true }); },
    run: async (command) => { directRuns.push(command); await sh(command); },
    syncIn: async (operations: SandboxSyncOperation[]): Promise<SandboxSyncResult> => {
      const result: SandboxSyncResult["operations"] = [];
      for (const operation of operations) {
        captured.push(operation);
        let bytesTransferred = 0;
        for (const mapping of operation.files) {
          const bytes = await readFile(mapping.sourcePath);
          await mkdir(path.dirname(mapping.targetPath), { recursive: true });
          await writeFile(mapping.targetPath, bytes);
          if (mapping.mode != null) await fsPromises.chmod(mapping.targetPath, mapping.mode);
          bytesTransferred += bytes.byteLength;
        }
        for (const command of operation.postUploadCommands ?? []) await sh(command.command);
        result.push({ operationId: operation.operationId, filesTransferred: operation.files.length, bytesTransferred });
      }
      return { operations: result };
    },
  };
}

function spec(remoteCwd: string): Parameters<typeof prepareSandboxManagedRuntime>[0]["spec"] {
  return { transport: "sandbox", provider: "test", sandboxId: "sandbox-hooks", remoteCwd, timeoutMs: 30_000, apiKey: null };
}

const hookScript = (marker: string, target: string) => `#!/bin/sh\necho ${marker} > "${target}"\n`;

describe("sandbox repository git hooks", () => {
  const cleanupDirs: string[] = [];
  afterEach(async () => {
    await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });
  async function tempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    cleanupDirs.push(dir);
    return dir;
  }

  // A committed repository checked out as a worktree, the shape a Git-backed
  // Paperclip workspace has.
  async function gitWorkspace(files: Record<string, string>) {
    const rootDir = await tempDir("paperclip-githooks-ws-");
    const source = path.join(rootDir, "source-repo");
    const local = path.join(rootDir, "local-workspace");
    const remote = path.join(rootDir, "remote-workspace");
    await mkdir(source, { recursive: true });
    await git(source, ["init", "-q", "-b", "main"]);
    for (const [relative, contents] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(source, relative)), { recursive: true });
      await writeFile(path.join(source, relative), contents, { mode: 0o755 });
    }
    await git(source, ["add", "-A"]);
    await git(source, [...COMMIT, "-m", "base"]);
    await git(source, ["worktree", "add", "-q", "-b", "work", local, "HEAD"]);
    return { local, remote };
  }

  describe("buildEnableRepositoryGitHooksCommand", () => {
    it("points core.hooksPath at .githooks in each repository that has one", async () => {
      const root = await tempDir("paperclip-githooks-builder-");
      const [withHooks, withoutHooks] = [path.join(root, "a b'c"), path.join(root, "plain-repo")];
      for (const dir of [withHooks, withoutHooks]) {
        await mkdir(dir, { recursive: true });
        await git(dir, ["init", "-q"]);
      }
      await mkdir(path.join(withHooks, ".githooks"));
      await sh(buildEnableRepositoryGitHooksCommand([path.join(root, "missing"), withoutHooks, withHooks]));
      await expect(hooksPath(withHooks)).resolves.toBe(".githooks");
      await expect(hooksPath(withoutHooks)).resolves.toBeNull();
    });

    it("keeps an existing local core.hooksPath, ignores a symlinked .githooks and never fails outside a repository", async () => {
      const root = await tempDir("paperclip-githooks-builder-");
      const custom = path.join(root, "custom");
      await mkdir(path.join(custom, ".githooks"), { recursive: true });
      await git(custom, ["init", "-q"]);
      await git(custom, ["config", "core.hooksPath", "custom-hooks"]);
      const linked = path.join(root, "linked");
      await mkdir(path.join(linked, "real-hooks"), { recursive: true });
      await git(linked, ["init", "-q"]);
      await fsPromises.symlink("real-hooks", path.join(linked, ".githooks"));
      const plain = path.join(root, "plain");
      await mkdir(path.join(plain, ".githooks"), { recursive: true });

      await sh(buildEnableRepositoryGitHooksCommand([custom, linked, plain]));
      await expect(hooksPath(custom)).resolves.toBe("custom-hooks");
      await expect(hooksPath(linked)).resolves.toBeNull();
      await expect(lstat(path.join(plain, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  describe("repositoryGitHooksPostUploadCommand", () => {
    it("lists nested managed repositories and returns null when no staged repository has .githooks", async () => {
      const repositories = [{ path: "a", snapshot: { repositories: [{ path: "b", snapshot: {} }] } }, { path: "c", snapshot: { repositories: null } }];
      expect(listRepositoryRelativeDirs(repositories)).toEqual(["a", "a/b", "c"]);
      const local = await tempDir("paperclip-githooks-host-");
      await mkdir(path.join(local, "a/b"), { recursive: true });
      await expect(repositoryGitHooksPostUploadCommand({ workspaceLocalDir: local, workspaceRemoteDir: "/remote", rootIsRepository: true, repositories })).resolves.toBeNull();

      await mkdir(path.join(local, ".githooks"));
      await mkdir(path.join(local, "a/b/.githooks"));
      await expect(repositoryGitHooksPostUploadCommand({ workspaceLocalDir: local, workspaceRemoteDir: "/remote", rootIsRepository: true, repositories }))
        .resolves.toEqual({ command: buildEnableRepositoryGitHooksCommand(["/remote", "/remote/a/b"]) });
      await expect(repositoryGitHooksPostUploadCommand({ workspaceLocalDir: local, workspaceRemoteDir: "/remote", rootIsRepository: false, repositories }))
        .resolves.toEqual({ command: buildEnableRepositoryGitHooksCommand(["/remote/a/b"]) });
    });
  });

  describe("prepareSandboxManagedRuntime staging", () => {
    it("enables a committed .githooks in the sandbox workspace as the last syncIn post-upload command; the host stays unconfigured", async () => {
      const { local, remote } = await gitWorkspace({
        "tracked.txt": "tracked\n",
        ".githooks/pre-commit": hookScript("hooked", "$(git rev-parse --git-dir)/hook-ran"),
      });
      const captured: SandboxSyncOperation[] = [];
      const directRuns: string[] = [];
      const prepared = await prepareSandboxManagedRuntime({ spec: spec(remote), adapterKey: "test", client: recordingClient(captured, directRuns), workspaceLocalDir: local });

      expect(directRuns).toEqual([]);
      const workspaceOp = captured.find((op) => op.postUploadCommands?.some((c) => c.command.includes("core.hooksPath")));
      expect(workspaceOp?.postUploadCommands?.at(-1)?.command).toBe(buildEnableRepositoryGitHooksCommand([remote]));
      await expect(hooksPath(remote)).resolves.toBe(".githooks");

      await git(remote, [...COMMIT, "--allow-empty", "-m", "agent"]);
      await expect(readFile(path.join(remote, ".git", "hook-ran"), "utf8")).resolves.toBe("hooked\n");

      await prepared.restoreWorkspace();
      expect(await git(local, ["log", "-1", "--format=%s"])).toBe("agent");
      await expect(hooksPath(local)).resolves.toBeNull();
    }, 30_000);

    it("adds no command for a workspace without .githooks", async () => {
      const { local, remote } = await gitWorkspace({ "tracked.txt": "tracked\n" });
      const captured: SandboxSyncOperation[] = [];
      await prepareSandboxManagedRuntime({ spec: spec(remote), adapterKey: "test", client: recordingClient(captured, []), workspaceLocalDir: local });
      await expect(readFile(path.join(remote, "tracked.txt"), "utf8")).resolves.toBe("tracked\n");
      expect(captured.flatMap((op) => op.postUploadCommands ?? []).some((c) => c.command.includes("core.hooksPath"))).toBe(false);
      await expect(hooksPath(remote)).resolves.toBeNull();
    }, 30_000);

    it("enables .githooks in managed repositories when the workspace root is not a Git checkout", async () => {
      const root = await tempDir("paperclip-managed-repo-hooks-");
      const local = path.join(root, "local");
      const remote = path.join(root, "remote");
      const repos = { backend: true, frontend: false };
      for (const [name, withHooks] of Object.entries(repos)) {
        const cwd = path.join(local, ".paperclip-repositories", name);
        await mkdir(cwd, { recursive: true });
        await git(cwd, ["init", "-q", "-b", "main"]);
        await writeFile(path.join(cwd, "README.md"), name);
        if (withHooks) {
          await mkdir(path.join(cwd, ".githooks"));
          await writeFile(path.join(cwd, ".githooks/pre-commit"), hookScript(name, "$(git rev-parse --git-dir)/hook-ran"), { mode: 0o755 });
        }
        await git(cwd, ["add", "."]);
        await git(cwd, [...COMMIT, "-m", name]);
      }
      await writeFile(path.join(local, "notes.txt"), "plain root");
      const prepared = await prepareSandboxManagedRuntime({ spec: spec(remote), adapterKey: "test", client: recordingClient([], []), workspaceLocalDir: local });

      await expect(lstat(path.join(remote, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
      for (const [name, withHooks] of Object.entries(repos)) {
        const cwd = path.join(remote, ".paperclip-repositories", name);
        await expect(hooksPath(cwd)).resolves.toBe(withHooks ? ".githooks" : null);
        await writeFile(path.join(cwd, "README.md"), `updated ${name}`);
        await git(cwd, [...COMMIT, "-am", "remote change"]);
        if (withHooks) await expect(readFile(path.join(cwd, ".git/hook-ran"), "utf8")).resolves.toBe(`${name}\n`);
      }
      await prepared.restoreWorkspace();
      for (const name of Object.keys(repos)) {
        const cwd = path.join(local, ".paperclip-repositories", name);
        expect(await git(cwd, ["log", "-1", "--format=%s"])).toBe("remote change");
        await expect(hooksPath(cwd)).resolves.toBeNull();
        await expect(lstat(path.join(cwd, ".git/hook-ran"))).rejects.toMatchObject({ code: "ENOENT" });
      }
    }, 30_000);
  });
});
