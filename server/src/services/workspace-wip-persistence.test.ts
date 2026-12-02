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

// Each case drives real git processes against a local bare remote; leave headroom on loaded runners.
describe("persistWorkspaceWip", { timeout: 60_000 }, () => {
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

  it("refuses a clean tree whose unpublished commit adds a secret, on both destinations", async () => {
    const f = await fixture();
    await writeFile(path.join(f.cwd, ".env.local"), "API_KEY=hunter2\n");
    await git(f.cwd, "add", "-A");
    await git(f.cwd, "commit", "-q", "-m", "local secret");
    // A later, safe edit must not launder the earlier commit either.
    await writeFile(path.join(f.cwd, "safe.txt"), "fine\n");
    const result = await persistWorkspaceWip(f.input());
    expect(result).toMatchObject({ outcome: "skipped_secret", detail: expect.stringContaining(".env.local") });
    await expect(git(f.remote, "rev-parse", "--verify", "refs/heads/APP-1-feature")).rejects.toThrow();
    expect(await git(f.remote, "for-each-ref", "--format=%(refname)", "refs/heads/wip/")).toBe("");
  });

  it("refuses a token introduced and deleted again before HEAD", async () => {
    const f = await fixture();
    await writeFile(path.join(f.cwd, "config.ts"), `export const token = "ghp_${"a".repeat(36)}";\n`);
    await git(f.cwd, "add", "-A");
    await git(f.cwd, "commit", "-q", "-m", "add token");
    await writeFile(path.join(f.cwd, "config.ts"), "export const token = process.env.TOKEN;\n");
    await git(f.cwd, "commit", "-q", "-am", "remove token");
    // Make the issue branch push fail so the wip/ fallback would be tried too.
    const result = await persistWorkspaceWip(f.input({ branchName: "APP-1-feature" }));
    expect(result).toMatchObject({ outcome: "skipped_secret", detail: expect.stringContaining("credential pattern") });
    expect(await git(f.remote, "for-each-ref", "--format=%(refname)", "refs/heads/")).toBe("refs/heads/master");
  });

  it("does not trust a remote-tracking ref of another remote, on both destinations", async () => {
    const f = await fixture();
    await writeFile(path.join(f.cwd, ".env.local"), "API_KEY=hunter2\n");
    await git(f.cwd, "add", "-A");
    await git(f.cwd, "commit", "-q", "-m", "local secret");
    await git(f.cwd, "update-ref", "refs/remotes/other/private", "HEAD");
    // Issue branch absent on the destination: the issue push would succeed.
    expect(await persistWorkspaceWip(f.input())).toMatchObject({ outcome: "skipped_secret" });
    // Base branch as issue branch: only the wip/ fallback destination remains.
    expect(await persistWorkspaceWip(f.input({ branchName: "APP-1-feature", baseRef: "APP-1-feature" })))
      .toMatchObject({ outcome: "skipped_secret" });
    expect(await git(f.remote, "for-each-ref", "--format=%(refname)", "refs/heads/")).toBe("refs/heads/master");
  });

  it("does not trust a stale tracking ref after the destination branch was deleted, on both destinations", async () => {
    const f = await fixture();
    await git(f.cwd, "remote", "add", "origin", f.remote);
    await writeFile(path.join(f.cwd, ".env.local"), "API_KEY=hunter2\n");
    await git(f.cwd, "add", "-A");
    await git(f.cwd, "commit", "-q", "-m", "local secret");
    // Published once, then deleted on the destination; the local tracking ref survives.
    await git(f.cwd, "push", "-q", "origin", "APP-1-feature");
    await git(f.remote, "update-ref", "-d", "refs/heads/APP-1-feature");
    expect(await git(f.cwd, "rev-parse", "refs/remotes/origin/APP-1-feature")).toBe(await git(f.cwd, "rev-parse", "HEAD"));
    expect(await persistWorkspaceWip(f.input())).toMatchObject({ outcome: "skipped_secret" });
    expect(await persistWorkspaceWip(f.input({ baseRef: "APP-1-feature" }))).toMatchObject({ outcome: "skipped_secret" });
    expect(await git(f.remote, "for-each-ref", "--format=%(refname)", "refs/heads/")).toBe("refs/heads/master");
  });

  it("fetches a destination base tip this clone lacks instead of treating published history as outgoing", async () => {
    const f = await fixture();
    // A file the guard would refuse, already published on the base branch.
    await git(f.cwd, "checkout", "-q", "master");
    await writeFile(path.join(f.cwd, ".env.local"), "API_KEY=published-long-ago\n");
    await git(f.cwd, "add", "-A");
    await git(f.cwd, "commit", "-q", "-m", "published base");
    await git(f.cwd, "push", "-q", f.remote, "master");
    await git(f.cwd, "checkout", "-q", "-B", "APP-1-feature");
    // The base branch moves on the destination; this clone never fetches it.
    const other = path.join(f.root, "other");
    await execFile("git", ["clone", "-q", f.remote, other], { env: gitEnv });
    await writeFile(path.join(other, "later.txt"), "later\n");
    await git(other, "add", "-A");
    await git(other, "commit", "-q", "-m", "later on base");
    await git(other, "push", "-q", "origin", "master");
    const remoteBase = await git(f.remote, "rev-parse", "master");
    await expect(git(f.cwd, "cat-file", "-e", `${remoteBase}^{commit}`)).rejects.toThrow();
    await writeFile(path.join(f.cwd, "safe.txt"), "fine\n");
    expect((await persistWorkspaceWip(f.input())).outcome).toBe("pushed");
    // Objects only: no local ref was created or moved.
    expect(await git(f.cwd, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/APP-1-feature\nrefs/heads/master");
  });

  it("pushes nothing when the destination cannot be listed", async () => {
    const f = await fixture();
    await writeFile(path.join(f.cwd, "safe.txt"), "fine\n");
    const result = await persistWorkspaceWip(f.input({ repoUrl: path.join(f.root, "missing.git") }));
    expect(result).toMatchObject({ outcome: "committed_push_failed", detail: expect.stringContaining("cannot list destination refs") });
  });

  it("still pushes once the only unpublished commits are safe", async () => {
    const f = await fixture();
    await writeFile(path.join(f.cwd, ".env.example"), "API_KEY=\n");
    await git(f.cwd, "add", "-A");
    await git(f.cwd, "commit", "-q", "-m", "template");
    expect((await persistWorkspaceWip(f.input())).outcome).toBe("pushed");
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
