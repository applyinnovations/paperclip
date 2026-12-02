import { execFile as execFileCallback } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { findSecretLikeAddedLine, isSecretLikePath, persistWorkspaceWip, wipBranchName, type WorkspaceWipInput } from "./workspace-wip-persistence.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
async function git(cwd: string, ...args: string[]) {
  return (await execFile("git", ["-C", cwd, ...args], { env: gitEnv })).stdout.trim();
}

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "wip-persist-")); roots.push(root);
  const remote = path.join(root, "remote.git");
  const cwd = path.join(root, "work");
  await execFile("git", ["init", "--bare", "-b", "master", remote], { env: gitEnv });
  await execFile("git", ["init", "-b", "master", cwd], { env: gitEnv });
  await writeFile(path.join(cwd, "README.md"), "base\n");
  await git(cwd, "add", "-A");
  await git(cwd, "commit", "-q", "-m", "base");
  await git(cwd, "push", "-q", remote, "master");
  await git(cwd, "checkout", "-q", "-b", "APP-1-feature");
  const input = (overrides: Partial<WorkspaceWipInput> = {}): WorkspaceWipInput => ({
    cwd, repoUrl: remote, branchName: "APP-1-feature", baseRef: "master", issueIdentifier: "APP-1",
    tokenProfile: "write", reason: "blocked", resolveGitAuth: async () => null, ...overrides,
  });
  return { root, remote, cwd, input };
}

describe("persistWorkspaceWip", () => {
  it("commits a dirty tree and pushes it to the issue branch", async () => {
    const f = await fixture();
    await writeFile(path.join(f.cwd, "README.md"), "changed\n");
    await writeFile(path.join(f.cwd, "new.txt"), "untracked\n");
    const result = await persistWorkspaceWip(f.input());
    expect(result).toMatchObject({ outcome: "pushed", committed: true, remoteRef: "refs/heads/APP-1-feature" });
    expect(await git(f.cwd, "status", "--porcelain")).toBe("");
    expect(await git(f.remote, "rev-parse", "refs/heads/APP-1-feature")).toBe(result.headSha);
    expect(await git(f.remote, "log", "-1", "--format=%s", "refs/heads/APP-1-feature"))
      .toBe("wip(APP-1): persist uncommitted work (issue blocked)");
  });

  it("pushes unpushed commits and reports a tree that is already on the remote", async () => {
    const f = await fixture();
    await writeFile(path.join(f.cwd, "a.txt"), "a\n");
    await git(f.cwd, "add", "-A");
    await git(f.cwd, "commit", "-q", "-m", "local only");
    expect((await persistWorkspaceWip(f.input({ reason: "run_ended" }))).outcome).toBe("pushed");
    expect((await persistWorkspaceWip(f.input())).outcome).toBe("already_on_remote");
  });

  it("falls back to a wip/ branch when the issue branch push is rejected", async () => {
    const f = await fixture();
    // Someone else moved the remote issue branch.
    const other = path.join(f.root, "other");
    await execFile("git", ["clone", "-q", f.remote, other], { env: gitEnv });
    await git(other, "checkout", "-q", "-b", "APP-1-feature");
    await writeFile(path.join(other, "theirs.txt"), "theirs\n");
    await git(other, "add", "-A");
    await git(other, "commit", "-q", "-m", "theirs");
    await git(other, "push", "-q", "origin", "APP-1-feature");
    await writeFile(path.join(f.cwd, "mine.txt"), "mine\n");
    const result = await persistWorkspaceWip(f.input());
    expect(result.outcome).toBe("pushed_wip_branch");
    expect(result.remoteRef).toBe(`refs/heads/${wipBranchName("APP-1", result.headSha!)}`);
    expect(await git(f.remote, "rev-parse", result.remoteRef!)).toBe(result.headSha);
  });

  it.each(["review", "read-only"] as const)("never commits or pushes for a %s token profile", async profile => {
    const f = await fixture();
    await writeFile(path.join(f.cwd, "README.md"), "changed\n");
    const before = await git(f.cwd, "rev-parse", "HEAD");
    expect((await persistWorkspaceWip(f.input({ tokenProfile: profile }))).outcome).toBe("skipped_read_only");
    expect(await git(f.cwd, "rev-parse", "HEAD")).toBe(before);
    expect(await git(f.cwd, "status", "--porcelain")).toContain("README.md");
    await expect(git(f.remote, "rev-parse", "--verify", "refs/heads/APP-1-feature")).rejects.toThrow();
  });

  it("refuses secret-like files and leaves the index unstaged", async () => {
    const f = await fixture();
    await writeFile(path.join(f.cwd, ".env.local"), "TOKEN=1\n");
    const result = await persistWorkspaceWip(f.input());
    expect(result.outcome).toBe("skipped_secret");
    expect(await git(f.cwd, "diff", "--cached", "--name-only")).toBe("");
    await expect(git(f.remote, "rev-parse", "--verify", "refs/heads/APP-1-feature")).rejects.toThrow();
  });

  it("refuses added lines that look like credentials", async () => {
    const f = await fixture();
    await writeFile(path.join(f.cwd, "config.ts"), `export const token = "ghp_${"a".repeat(36)}";\n`);
    expect((await persistWorkspaceWip(f.input())).outcome).toBe("skipped_secret");
    expect(await git(f.cwd, "log", "-1", "--format=%s")).toBe("base");
  });

  it("respects a failing pre-commit hook", async () => {
    const f = await fixture();
    const hook = path.join(f.cwd, ".git", "hooks", "pre-commit");
    await writeFile(hook, "#!/bin/sh\necho blocked by hook >&2\nexit 1\n");
    await chmod(hook, 0o755);
    await writeFile(path.join(f.cwd, "README.md"), "changed\n");
    const result = await persistWorkspaceWip(f.input());
    expect(result.outcome).toBe("commit_rejected");
    expect(result.detail).toContain("blocked by hook");
    expect(await git(f.cwd, "diff", "--cached", "--name-only")).toBe("");
  });

  it("leaves a worktree mid-merge alone", async () => {
    const f = await fixture();
    await writeFile(path.join(f.cwd, ".git", "MERGE_HEAD"), `${await git(f.cwd, "rev-parse", "HEAD")}\n`);
    await writeFile(path.join(f.cwd, "README.md"), "conflict\n");
    expect((await persistWorkspaceWip(f.input())).outcome).toBe("skipped_git_operation");
  });

  it("never pushes to the base branch", async () => {
    const f = await fixture();
    await git(f.cwd, "checkout", "-q", "master");
    await writeFile(path.join(f.cwd, "README.md"), "on base\n");
    const result = await persistWorkspaceWip(f.input({ branchName: "master" }));
    expect(result.outcome).toBe("pushed_wip_branch");
    expect(await git(f.remote, "log", "-1", "--format=%s", "master")).toBe("base");
  });
});

describe("WIP guards", () => {
  it.each([[".env", true], [".env.example", false], ["deploy/id_rsa", true], ["certs/server.pem", true], ["src/env.ts", false], [".npmrc", true]])(
    "isSecretLikePath(%s) = %s", (file, expected) => expect(isSecretLikePath(file)).toBe(expected));
  it("only scans added lines", () => {
    expect(findSecretLikeAddedLine(`-old AKIA${"A".repeat(16)}\n+safe`)).toBe(false);
    expect(findSecretLikeAddedLine(`+key = AKIA${"A".repeat(16)}`)).toBe(true);
  });
});
