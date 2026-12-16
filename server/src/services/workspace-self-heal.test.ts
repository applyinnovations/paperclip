import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  inspectWorkspaceSelfHealSafety,
  isWorkspaceSourceBusyFailure,
  quarantineWorkspaceDirectory,
} from "./workspace-self-heal.js";
import { IsolatedRepositorySourceBusy, WorkspaceSourceQuarantined } from "./workspace-source-lock.js";

const roots: string[] = [];

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C" } }).trim();
}

/** A bare remote, a main checkout of it and one linked worktree on `feature`. */
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "workspace-self-heal-")));
  roots.push(root);
  const remote = path.join(root, "remote.git");
  const repo = path.join(root, "repo");
  execFileSync("git", ["init", "--bare", "-b", "main", remote]);
  execFileSync("git", ["init", "-b", "main", repo]);
  await fs.writeFile(path.join(repo, "README.md"), "hello\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-m", "initial");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-u", "origin", "main");
  const worktree = path.join(repo, ".paperclip", "worktrees", "APP-1");
  git(repo, "worktree", "add", "-b", "feature", worktree, "main");
  return { root, remote, repo, worktree };
}

beforeAll(() => {
  process.env.GIT_AUTHOR_NAME = "Test";
  process.env.GIT_AUTHOR_EMAIL = "test@example.invalid";
  process.env.GIT_COMMITTER_NAME = "Test";
  process.env.GIT_COMMITTER_EMAIL = "test@example.invalid";
});

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("workspace self-heal safety", () => {
  it("treats a missing directory or one without git state as safe", async () => {
    const { root } = await fixture();
    expect(await inspectWorkspaceSelfHealSafety(path.join(root, "gone"))).toMatchObject({ safe: true, verdict: "workspace_absent" });
    const plain = path.join(root, "plain");
    await fs.mkdir(plain);
    await fs.writeFile(path.join(plain, "notes.txt"), "kept\n");
    expect(await inspectWorkspaceSelfHealSafety(plain)).toMatchObject({ safe: true, verdict: "no_git_worktree" });
  });

  it("proves a clean worktree whose HEAD is on a remote ref safe", async () => {
    const { worktree } = await fixture();
    const safety = await inspectWorkspaceSelfHealSafety(worktree);
    expect(safety).toMatchObject({ safe: true, verdict: "clean_and_pushed", statusEntryCount: 0,
      remoteRef: "refs/remotes/origin/main" });
    expect(safety.headSha).toBe(git(worktree, "rev-parse", "HEAD"));
  });

  it("accepts a HEAD pushed by URL that no tracking ref records", async () => {
    const { worktree, remote } = await fixture();
    await fs.writeFile(path.join(worktree, "work.txt"), "done\n");
    git(worktree, "add", "work.txt");
    git(worktree, "commit", "-m", "work");
    git(worktree, "push", remote, "HEAD:refs/heads/wip/APP-1");
    expect(await inspectWorkspaceSelfHealSafety(worktree)).toMatchObject({ safe: true, verdict: "clean_and_pushed",
      remoteRef: "origin:refs/heads/wip/APP-1" });
  });

  it("fails closed on uncommitted, untracked or unpushed work", async () => {
    const { worktree } = await fixture();
    await fs.writeFile(path.join(worktree, "README.md"), "edited\n");
    expect(await inspectWorkspaceSelfHealSafety(worktree)).toMatchObject({ safe: false, verdict: "dirty", statusEntryCount: 1 });
    git(worktree, "checkout", "--", "README.md");
    await fs.writeFile(path.join(worktree, "new.txt"), "untracked\n");
    expect(await inspectWorkspaceSelfHealSafety(worktree)).toMatchObject({ safe: false, verdict: "dirty" });
    git(worktree, "add", "new.txt");
    git(worktree, "commit", "-m", "local only");
    expect(await inspectWorkspaceSelfHealSafety(worktree)).toMatchObject({ safe: false, verdict: "unpushed_commits" });
  });

  it("never treats the main checkout or an unreadable repository as replaceable", async () => {
    const { repo, root } = await fixture();
    expect(await inspectWorkspaceSelfHealSafety(repo)).toMatchObject({ safe: false, verdict: "not_linked_worktree" });
    const broken = path.join(root, "broken");
    await fs.mkdir(broken);
    await fs.writeFile(path.join(broken, ".git"), "gitdir: /nowhere\n");
    expect(await inspectWorkspaceSelfHealSafety(broken)).toMatchObject({ safe: false, verdict: "unverifiable" });
  });

  it("moves a safe worktree aside, detached, so its branch can be attached again", async () => {
    const { repo, worktree } = await fixture();
    const head = git(worktree, "rev-parse", "HEAD");
    const safety = await inspectWorkspaceSelfHealSafety(worktree);
    const moved = await quarantineWorkspaceDirectory({ safety, runId: "12345678-aaaa", now: new Date("2026-12-16T00:00:00Z") });
    expect(moved).toBe(path.join(repo, ".paperclip", "stale-worktrees", "APP-1-2026-12-16T00-00-00-000Z-12345678"));
    await expect(fs.access(worktree)).rejects.toThrow();
    expect(git(moved!, "rev-parse", "HEAD")).toBe(head);
    expect(git(moved!, "status", "--porcelain")).toBe("");
    // The issue branch is free: a fresh worktree attaches it at the old path.
    git(repo, "worktree", "add", worktree, "feature");
    expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");
  });

  it("refuses to move an unsafe workspace", async () => {
    const { worktree } = await fixture();
    await fs.writeFile(path.join(worktree, "README.md"), "edited\n");
    const safety = await inspectWorkspaceSelfHealSafety(worktree);
    await expect(quarantineWorkspaceDirectory({ safety, runId: "run" })).rejects.toThrow(/unsafe/);
    expect(await fs.readFile(path.join(worktree, "README.md"), "utf8")).toBe("edited\n");
  });

  it("recognizes only transient source-lock waits as busy", () => {
    const busy = new IsolatedRepositorySourceBusy("workspace_source_busy");
    expect(isWorkspaceSourceBusyFailure(busy)).toBe(true);
    expect(isWorkspaceSourceBusyFailure(new Error("setup failed", { cause: busy }))).toBe(true);
    expect(isWorkspaceSourceBusyFailure(new WorkspaceSourceQuarantined("key", "lost"))).toBe(false);
    expect(isWorkspaceSourceBusyFailure(new Error("workspace_source_busy"))).toBe(false);
  });
});
