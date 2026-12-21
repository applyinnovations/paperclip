import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { agents, applyPendingMigrations, companies, createDb, environmentLeases, environments, executionWorkspaces, heartbeatRuns, issues, projects } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { compactIdleWorktreesUnderPressure, DEFAULT_WORKTREE_DISK_WATERMARK, readWorktreeDiskWatermarkConfig, registerWorktreeDiskWatermarkWork,
  worktreeDiskWatermarkService, type VolumeUsage, type WorktreeDiskWatermarkConfig } from "../services/worktree-disk-watermark.js";
import { withWorkspaceSourceLocks } from "../services/workspace-source-lock.js";
import { executionWorkspaceService } from "../services/execution-workspaces.js";
import type { GitExpirationResult } from "../services/git-workspace-expiration.js";
import { purgeNativeWorkspaceSeedCache } from "../services/native-runtime/native-workspace-sync-retention.js";
import { materializeIsolatedTaskDirectory } from "../services/isolated-task-directory.js";
import { reclaimVolumeUnderPressure, sweepIsolatedTaskDirectoriesUnderPressure } from "../services/isolated-task-directory-retention.js";

const execFile = promisify(execFileCallback);
const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_WORKTREE_DISK_WATERMARK_TEST_DATABASE_URL");
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = async (cwd: string, ...args: string[]) => (await execFile("git", ["-C", cwd, ...args], { env: gitEnv })).stdout.trim();
const HOUR = 60 * 60 * 1000;

function usage(percent: number): VolumeUsage {
  return { totalBytes: 100, usedBytes: percent, availableBytes: 100 - percent, usedPercent: percent };
}
function expired(): GitExpirationResult {
  return { candidate: true, expired: true, reclaimedBytes: 300, candidateBytes: 300, baseExpired: false, skipReason: null, restorePoint: false };
}

describeDb("worktree disk watermark", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const dirs: string[] = [];

  beforeAll(async () => {
    if (externalUrl) await applyPendingMigrations(externalUrl);
    else tempDb = await startEmbeddedPostgresTestDatabase("paperclip-worktree-disk-watermark-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await db.execute(sql`set client_min_messages = warning`);
    await db.execute(sql`truncate table companies restart identity cascade`);
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function company() {
    const [row] = await db.insert(companies).values({ name: "Disk", issuePrefix: `D${randomUUID().slice(0, 4).toUpperCase()}` }).returning();
    return row!;
  }

  async function repo() {
    const root = await mkdtemp(path.join(tmpdir(), "watermark-")); dirs.push(root);
    const remote = path.join(root, "remote.git"), cwd = path.join(root, "work");
    await execFile("git", ["init", "--bare", "-b", "master", remote], { env: gitEnv });
    await execFile("git", ["init", "-b", "master", cwd], { env: gitEnv });
    await writeFile(path.join(cwd, "README.md"), "base\n");
    await git(cwd, "add", "-A"); await git(cwd, "commit", "-q", "-m", "base"); await git(cwd, "push", "-q", remote, "master");
    await git(cwd, "checkout", "-q", "-b", "feature");
    return { cwd, remote };
  }

  async function workspace(companyId: string, input: { status: string; idleHours: number; agentId?: string | null;
    projectId?: string | null; cwd?: string; repoUrl?: string; runStatus?: string; workspaceStatus?: string; id?: string }) {
    const at = new Date(Date.now() - input.idleHours * HOUR);
    const [issue] = await db.insert(issues).values({ companyId, projectId: input.projectId ?? null, title: `${input.status} work`, status: input.status,
      assigneeAgentId: input.agentId ?? null, updatedAt: at, createdAt: at }).returning();
    if (input.runStatus) {
      const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: input.agentId!, issueId: issue!.id,
        status: input.runStatus, createdAt: at }).returning();
      await db.update(issues).set({ executionRunId: run!.id, updatedAt: at }).where(eq(issues.id, issue!.id));
    }
    const cwd = input.cwd ?? path.join(tmpdir(), `missing-${randomUUID()}`);
    const [row] = await db.insert(executionWorkspaces).values({ ...(input.id ? { id: input.id } : {}), companyId, projectId: input.projectId ?? null,
      sourceIssueId: issue!.id, name: issue!.title,
      mode: "isolated_workspace", strategyType: "git_worktree", providerType: "git_worktree", status: input.workspaceStatus ?? "active",
      cwd, providerRef: cwd, repoUrl: input.repoUrl ?? "https://github.com/example/repo", branchName: "feature", baseRef: "master",
      createdAt: at, updatedAt: at, lastUsedAt: at, openedAt: at }).returning();
    return { issue: issue!, workspace: row! };
  }

  function service(config: Partial<WorktreeDiskWatermarkConfig>, deps: { usage: number[]; expire?: ReturnType<typeof vi.fn>;
    retryCleanupFailed?: ReturnType<typeof vi.fn> }) {
    const readings = [...deps.usage];
    const expire = deps.expire ?? vi.fn(async () => expired());
    const svc = worktreeDiskWatermarkService(db, {
      config: { ...DEFAULT_WORKTREE_DISK_WATERMARK, path: "/", wipGraceMs: 0, ...config },
      readUsage: async () => usage(readings.length > 1 ? readings.shift()! : readings[0]!),
      expire: expire as never,
      resolveGitAuth: () => async () => null,
      retryCleanupFailed: deps.retryCleanupFailed as never,
    });
    return { svc, expire };
  }

  it("reclaims pressure artifacts and skips a held source without inheriting the caller's company", async () => {
    const c = await company();
    const r = await repo();
    const busy = await workspace(c.id, { status: "done", idleHours: 6, cwd: r.cwd, repoUrl: r.remote });
    const other = await company();
    const free = await workspace(other.id, { status: "done", idleHours: 5 });
    const events: string[] = [];
    const svc = worktreeDiskWatermarkService(db, {
      config: { ...DEFAULT_WORKTREE_DISK_WATERMARK, path: "/", maxWipPerSweep: 0 },
      readUsage: async () => usage(98),
      reclaimUnderPressure: async () => { events.push("pressure"); return { removedEntries: 1, reclaimedBytes: 50 }; },
      expire: async (_, row) => { events.push(row.id); return expired(); },
    });
    await withWorkspaceSourceLocks(db, { companyId: c.id, issueIds: [busy.issue.id] }, async () => {
      const result = await svc.sweep();
      expect(result.pressureReclaimed?.removedEntries).toBe(1);
      expect(events).toEqual(["pressure", free.workspace.id]);
      expect(result.skipped.workspace_source_busy).toBe(1);
    });
  });

  it("skips a mismatched source and continues with the next workspace", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "watermark-owner-"));
    dirs.push(home);
    vi.stubEnv("PAPERCLIP_HOME", home);
    const c = await company();
    const r = await repo();
    const foreign = await materializeIsolatedTaskDirectory({ companyId: randomUUID(), issueId: randomUUID() });
    await git(foreign, "init", "-b", "main");
    await writeFile(path.join(foreign, "file"), "foreign");
    await git(foreign, "add", ".");
    await git(foreign, "commit", "-m", "base");
    await workspace(c.id, { status: "done", idleHours: 7, cwd: foreign, repoUrl: r.remote });
    const free = await workspace(c.id, { status: "done", idleHours: 6 });
    const { svc, expire } = service({ maxWipPerSweep: 0 }, { usage: [98] });
    expect((await svc.sweep()).skipped.workspace_source_company_mismatch).toBe(1);
    expect(expire.mock.calls.map(call => call[1].id)).toEqual([free.workspace.id]);
  });

  it("evicts idle worktrees above the high-water mark in status then LRU order and stops at the low-water mark", async () => {
    const c = await company();
    const [agent] = await db.insert(agents).values({ companyId: c.id, name: "Engineer", adapterType: "process" }).returning();
    const blocked = await workspace(c.id, { status: "blocked", idleHours: 50 });
    const backlog = await workspace(c.id, { status: "backlog", idleHours: 2 });
    const doneRecent = await workspace(c.id, { status: "done", idleHours: 1 });
    const doneOld = await workspace(c.id, { status: "done", idleHours: 30 });
    await workspace(c.id, { status: "in_progress", idleHours: 90 });
    await workspace(c.id, { status: "todo", idleHours: 90 });
    await workspace(c.id, { status: "cancelled", idleHours: 40, agentId: agent!.id, runStatus: "running" });
    await workspace(c.id, { status: "done", idleHours: 0 }); // touched within the pressure minimum idle window
    // Idle eviction is off so only the watermark acts here.
    const { svc, expire } = service({ idleEvictionMs: 0 }, { usage: [82, 75, 66, 49, 49] });

    const result = await svc.sweep();

    expect(result.pressure).toBe(true);
    const order = expire.mock.calls.map(call => (call[1] as { id: string }).id);
    expect(order).toEqual([doneOld.workspace.id, doneRecent.workspace.id, backlog.workspace.id]);
    expect(order).not.toContain(blocked.workspace.id);
    expect(result.evicted).toBe(3);
    // Under pressure the idle cutoff bypasses the normal multi-day cooldowns.
    const cutoff = (expire.mock.calls[0]![2] as { idleCutoff: Date }).idleCutoff;
    expect(Date.now() - cutoff.getTime()).toBeLessThan(DEFAULT_WORKTREE_DISK_WATERMARK.pressureMinIdleMs + 60_000);
  });

  it("backs off unevictable worktrees so later sweeps reach the rest of the table", async () => {
    const c = await company();
    const stuck = await workspace(c.id, { status: "done", idleHours: 90 });
    const next = await workspace(c.id, { status: "done", idleHours: 80 });
    const expire = vi.fn(async (_db: unknown, row: { id: string }) => row.id === stuck.workspace.id
      ? { ...expired(), expired: false, skipReason: "unique_ignored_files" } : expired());
    const { svc } = service({ maxEvictionsPerSweep: 1, idleEvictionMs: 0 }, { usage: [90], expire });
    await svc.sweep();
    await svc.sweep();
    expect(expire.mock.calls.map(call => (call[1] as { id: string }).id)).toEqual([stuck.workspace.id, next.workspace.id]);
  });

  it("evicts only long-idle worktrees below the watermark", async () => {
    const c = await company();
    const stale = await workspace(c.id, { status: "blocked", idleHours: 6 });
    await workspace(c.id, { status: "blocked", idleHours: 1 });
    const { svc, expire } = service({ idleEvictionMs: 4 * HOUR }, { usage: [30] });
    const result = await svc.sweep();
    expect(result.pressure).toBe(false);
    expect(expire.mock.calls.map(call => (call[1] as { id: string }).id)).toEqual([stale.workspace.id]);
  });

  it("does nothing when disabled", async () => {
    const c = await company();
    await workspace(c.id, { status: "done", idleHours: 90 });
    const { svc, expire } = service({ enabled: false }, { usage: [99] });
    await svc.sweep();
    expect(expire).not.toHaveBeenCalled();
  });

  it("pushes WIP to GitHub before eviction for write roles and never for read-only roles", async () => {
    const c = await company();
    const [writer] = await db.insert(agents).values({ companyId: c.id, name: "Engineer", adapterType: "process" }).returning();
    const [reader] = await db.insert(agents).values({ companyId: c.id, name: "Reviewer", adapterType: "process",
      permissions: { githubTokenProfile: "read-only" } }).returning();
    const writable = await repo();
    const readOnly = await repo();
    await writeFile(path.join(writable.cwd, "wip.txt"), "half done\n");
    await writeFile(path.join(readOnly.cwd, "wip.txt"), "half done\n");
    const w = await workspace(c.id, { status: "blocked", idleHours: 3, agentId: writer!.id, cwd: writable.cwd, repoUrl: writable.remote });
    await workspace(c.id, { status: "blocked", idleHours: 3, agentId: reader!.id, cwd: readOnly.cwd, repoUrl: readOnly.remote });
    const expire = vi.fn(async (_db: unknown, row: { id: string }) => row.id === w.workspace.id ? expired()
      : { ...expired(), expired: false, skipReason: "dirty_or_untracked_files" });
    const { svc } = service({}, { usage: [90], expire });

    const result = await svc.sweep();

    expect(await git(writable.remote, "log", "-1", "--format=%s", "feature")).toMatch(/^wip\(.+\): persist uncommitted work \(disk watermark eviction\)$/);
    expect(await git(writable.cwd, "status", "--porcelain")).toBe("");
    await expect(git(readOnly.remote, "rev-parse", "--verify", "refs/heads/feature")).rejects.toThrow();
    expect(await git(readOnly.cwd, "status", "--porcelain")).toContain("wip.txt");
    expect(result).toMatchObject({ evicted: 1, wipPersisted: 1, wipSkipped: 1, skipped: { dirty_or_untracked_files: 1 } });
  }, 60_000);

  it("persists WIP for idle blocked issues even without disk pressure", async () => {
    const c = await company();
    const [writer] = await db.insert(agents).values({ companyId: c.id, name: "Engineer", adapterType: "process" }).returning();
    const r = await repo();
    await writeFile(path.join(r.cwd, "wip.txt"), "blocked mid-way\n");
    const live = await workspace(c.id, { status: "blocked", idleHours: 1, agentId: writer!.id, cwd: r.cwd, repoUrl: r.remote });
    await db.insert(executionWorkspaces).values({ ...live.workspace, id: randomUUID(), status: "archived", closedAt: new Date() });
    const { svc, expire } = service({ idleEvictionMs: 0, wipGraceMs: 15 * 60 * 1000 }, { usage: [10] });
    const result = await svc.sweep();
    expect(expire).not.toHaveBeenCalled();
    expect(result.wipPersisted).toBe(1);
    expect(await git(r.remote, "log", "-1", "--format=%s", "feature")).toContain("(issue blocked)");
    // A second sweep sees the same settled tree and does no remote work.
    expect((await svc.sweep()).wipPersisted).toBe(0);
  }, 60_000);

  it("reaches an eleventh dirty blocked workspace behind ten settled ones over successive sweeps", async () => {
    const c = await company();
    const [writer] = await db.insert(agents).values({ companyId: c.id, name: "Engineer", adapterType: "process" }).returning();
    const [reader] = await db.insert(agents).values({ companyId: c.id, name: "Reviewer", adapterType: "process",
      permissions: { githubTokenProfile: "read-only" } }).returning();
    // Ten older dirty workspaces that are never evicted (in_progress/todo) or whose WIP is refused
    // (read-only role), all ordered before the blocked one.
    for (let index = 0; index < 10; index += 1) {
      const r = await repo();
      await writeFile(path.join(r.cwd, "wip.txt"), `stuck ${index}\n`);
      await workspace(c.id, { status: index % 2 ? "in_progress" : "todo", idleHours: 90 - index, agentId: index < 5 ? reader!.id : writer!.id,
        cwd: r.cwd, repoUrl: r.remote, id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}` });
    }
    const late = await repo();
    await writeFile(path.join(late.cwd, "wip.txt"), "blocked work\n");
    await workspace(c.id, { status: "blocked", idleHours: 1, agentId: writer!.id, cwd: late.cwd, repoUrl: late.remote,
      id: "ffffffff-ffff-4fff-8fff-ffffffffffff" });
    const { svc } = service({ idleEvictionMs: 0, wipGraceMs: 15 * 60 * 1000, maxWipPerSweep: 10 }, { usage: [10] });

    const first = await svc.sweep();
    expect(first).toMatchObject({ passProcessed: 10, passComplete: false });
    await expect(git(late.remote, "rev-parse", "--verify", "refs/heads/feature")).rejects.toThrow();
    expect(svc.nextDeadline()).toBeLessThanOrEqual(Date.now());

    const second = await svc.sweep();
    expect(second).toMatchObject({ passProcessed: 1, passComplete: true });
    expect(await git(late.remote, "log", "-1", "--format=%s", "feature")).toContain("(issue blocked)");

    // A producer wake starts a new fair pass; settled and refused rows no longer use the budget.
    svc.workChanged();
    expect(await svc.sweep()).toMatchObject({ passProcessed: 0, passComplete: true });
  }, 120_000);

  it("stays quiet with empty or settled history and reactivates on the first producer", async () => {
    const retryCleanupFailed = vi.fn(async () => ({ retried: 0, recovered: 0 }));
    const { svc: empty } = service({}, { usage: [10], retryCleanupFailed });
    expect((await empty.sweep()).passComplete).toBe(true);
    expect(empty.nextDeadline()).toBeNull();
    const executeSpy = vi.spyOn(db, "execute");
    const selectSpy = vi.spyOn(db, "select");
    await empty.sweep();
    expect(executeSpy).not.toHaveBeenCalled();
    expect(selectSpy).not.toHaveBeenCalled();
    expect(retryCleanupFailed).toHaveBeenCalledTimes(1);

    // Retained, settled history: a done workspace already evicted-or-skipped, and a recent one with a real deadline.
    const c = await company();
    await workspace(c.id, { status: "done", idleHours: 90 });
    empty.workChanged();
    expect(empty.nextDeadline()).toBeLessThanOrEqual(Date.now());
    await empty.sweep();
    expect(executeSpy).toHaveBeenCalled();
    executeSpy.mockClear(); selectSpy.mockClear();
    expect(empty.nextDeadline()).toBeNull();
    await empty.sweep();
    expect(executeSpy).not.toHaveBeenCalled();
    expect(selectSpy).not.toHaveBeenCalled();
    expect(retryCleanupFailed).toHaveBeenCalledTimes(2);

    const recent = await workspace(c.id, { status: "done", idleHours: 1 });
    empty.workChanged();
    await empty.sweep();
    // The recent worktree is owed an idle eviction when its window ends; nothing earlier.
    const due = recent.workspace.updatedAt.getTime() + DEFAULT_WORKTREE_DISK_WATERMARK.idleEvictionMs;
    expect(empty.nextDeadline()).toBe(due);
  });

  it("schedules the next cleanup_failed retry from the oldest remaining row instead of dropping it", async () => {
    const nextDueAt = Date.now() + 25 * 60 * 1000;
    const retryCleanupFailed = vi.fn(async () => ({ retried: 0, recovered: 0, nextDueAt }));
    const { svc } = service({}, { usage: [10], retryCleanupFailed });
    await svc.sweep();
    expect(svc.nextDeadline()).toBe(nextDueAt);
    retryCleanupFailed.mockResolvedValueOnce({ retried: 0, recovered: 0, nextDueAt: null as never });
    svc.workChanged();
    await svc.sweep();
    expect(svc.nextDeadline()).toBeNull();
  });

  it("registers on the shared coordinator and only probes statfs while there is local activity", async () => {
    let task!: { run: (signal: AbortSignal) => Promise<unknown>; hasPending: () => Promise<boolean>; nextRunAt?: () => number | null };
    const coordinator = { register: vi.fn((_queue: string, registered: typeof task) => { task = registered; return {} as never; }) };
    let deadline: number | null = null;
    let active = false;
    registerWorktreeDiskWatermarkWork(coordinator as never, { sweep: vi.fn(async () => ({}) as never), nextDeadline: () => deadline },
      { probeIntervalMs: 60_000, hasLocalActivity: () => active });
    expect(coordinator.register.mock.calls[0]![0]).toBe("worktree-disk-watermark");
    await task.hasPending();
    expect(task.nextRunAt!()).toBeNull();
    active = true;
    await task.hasPending();
    expect(task.nextRunAt!()).toBeGreaterThan(Date.now() + 50_000);
    deadline = Date.now() + 1_000;
    await task.hasPending();
    expect(task.nextRunAt!()).toBe(deadline);
  });

  it("reads watermark settings from the environment", () => {
    expect(readWorktreeDiskWatermarkConfig("/data", {})).toMatchObject({
      enabled: true, highWaterPercent: 70, lowWaterPercent: 50, path: "/data", dropIgnoredOnTerminalTooLarge: true,
    });
    expect(readWorktreeDiskWatermarkConfig("/data", {
      PAPERCLIP_DISK_WATERMARK_HIGH_PERCENT: "60",
      PAPERCLIP_DISK_WATERMARK_LOW_PERCENT: "80",
      PAPERCLIP_DISK_WATERMARK_EVICTION_ENABLED: "false",
      PAPERCLIP_DISK_WATERMARK_DROP_IGNORED_ON_TERMINAL_TOO_LARGE: "false",
    })).toMatchObject({ enabled: false, highWaterPercent: 60, lowWaterPercent: 50, dropIgnoredOnTerminalTooLarge: false });
  });

  it("enables dropIgnoredOnTooLarge only under pressure for terminal issues when configured", async () => {
    const c = await company();
    const done = await workspace(c.id, { status: "done", idleHours: 10 });
    const cancelled = await workspace(c.id, { status: "cancelled", idleHours: 9 });
    const blocked = await workspace(c.id, { status: "blocked", idleHours: 8 });
    const inReview = await workspace(c.id, { status: "in_review", idleHours: 7 });

    const expire = vi.fn(async (
      _db: unknown,
      ws: { id: string },
      opts: { restorePoint?: { dropIgnoredOnTooLarge?: boolean } },
    ) => ({ ...expired(), restorePoint: true, restorePointReduced: true, droppedIgnoredBytes: 12_345, _ws: ws, _opts: opts }));
    const storage = {} as never;
    const svc = worktreeDiskWatermarkService(db, {
      config: { ...DEFAULT_WORKTREE_DISK_WATERMARK, path: "/", wipGraceMs: 0, idleEvictionMs: 0 },
      restorePoints: { storage, keyDurable: true },
      readUsage: async () => usage(85),
      expire: expire as never,
      resolveGitAuth: () => async () => null,
    });
    await svc.sweep();

    const byId = new Map(expire.mock.calls.map(call => [
      call[1].id,
      call[2].restorePoint?.dropIgnoredOnTooLarge,
    ]));
    expect(byId.get(done.workspace.id)).toBe(true);
    expect(byId.get(cancelled.workspace.id)).toBe(true);
    expect(byId.get(blocked.workspace.id)).toBeUndefined();
    expect(byId.get(inReview.workspace.id)).toBeUndefined();

    // Idle eviction (not under volume pressure) must NOT drop ignored files even on terminal issues.
    const idleExpire = vi.fn(async (
      _db: unknown,
      _ws: { id: string },
      _opts: { restorePoint?: { dropIgnoredOnTooLarge?: boolean } },
    ) => expired());
    const idleSvc = worktreeDiskWatermarkService(db, {
      config: { ...DEFAULT_WORKTREE_DISK_WATERMARK, path: "/", wipGraceMs: 0, idleEvictionMs: 4 * HOUR },
      restorePoints: { storage, keyDurable: true },
      readUsage: async () => usage(30),
      expire: idleExpire as never,
      resolveGitAuth: () => async () => null,
    });
    await idleSvc.sweep();
    for (const call of idleExpire.mock.calls) {
      expect(call[2].restorePoint?.dropIgnoredOnTooLarge).toBeUndefined();
    }

    // Disabling the env flag turns off dropIgnoredOnTooLarge under pressure too.
    const disabledExpire = vi.fn(async (
      _db: unknown,
      _ws: { id: string },
      _opts: { restorePoint?: { dropIgnoredOnTooLarge?: boolean } },
    ) => expired());
    const disabledSvc = worktreeDiskWatermarkService(db, {
      config: { ...DEFAULT_WORKTREE_DISK_WATERMARK, path: "/", wipGraceMs: 0, idleEvictionMs: 0, dropIgnoredOnTerminalTooLarge: false },
      restorePoints: { storage, keyDurable: true },
      readUsage: async () => usage(85),
      expire: disabledExpire as never,
      resolveGitAuth: () => async () => null,
    });
    await disabledSvc.sweep();
    expect(disabledExpire).toHaveBeenCalled();
    for (const call of disabledExpire.mock.calls) {
      expect(call[2].restorePoint?.dropIgnoredOnTooLarge).toBeUndefined();
    }
  });

  describe("cleanup_failed recovery", () => {
    it("archives a cleanup_failed workspace whose files are already gone and defers a dirty one", async () => {
      const c = await company();
      const gone = await workspace(c.id, { status: "done", idleHours: 5, workspaceStatus: "cleanup_failed" });
      const dirtyRepo = await repo();
      const dirty = await workspace(c.id, { status: "done", idleHours: 5, workspaceStatus: "cleanup_failed", cwd: dirtyRepo.cwd });
      const svc = executionWorkspaceService(db, {
        inspectGitCloseReadiness: vi.fn(async () => ({ statusInspectionSucceeded: true, warnings: [], git: {
          repoRoot: dirtyRepo.cwd, workspacePath: dirtyRepo.cwd, branchName: "feature", baseRef: "master",
          hasDirtyTrackedFiles: true, hasUntrackedFiles: false, dirtyEntryCount: 1, untrackedEntryCount: 0,
          aheadCount: 0, behindCount: 0, isMergedIntoBase: true, createdByRuntime: true, headSha: "a".repeat(40) } })) as never,
      });
      const outcome = await svc.retryCleanupFailedWorkspaces(10, undefined, { minAgeMs: 0 });
      expect(outcome).toMatchObject({ retried: 2, recovered: 1 });
      // The deferred row is still owed a retry; its deadline is reported, not polled for.
      expect(outcome.nextDueAt).toEqual(expect.any(Number));
      const rows = new Map((await db.select().from(executionWorkspaces)).map(row => [row.id, row]));
      expect(rows.get(gone.workspace.id)!.status).toBe("archived");
      expect(rows.get(dirty.workspace.id)).toMatchObject({ status: "cleanup_failed",
        cleanupReason: "cleanup retry deferred: worktree has uncommitted changes" });
    });

    it("lets PATCH-style archive retry a cleanup_failed workspace under the lifecycle lock", async () => {
      const c = await company();
      const closedAt = new Date(Date.now() - HOUR);
      const failed = await workspace(c.id, { status: "done", idleHours: 5, workspaceStatus: "cleanup_failed" });
      await db.update(executionWorkspaces).set({ closedAt, metadata: { lifecycleGeneration: 3 } })
        .where(eq(executionWorkspaces.id, failed.workspace.id));
      const result = await executionWorkspaceService(db).archiveWorkspaceUnderLifecycleLock({ id: failed.workspace.id, patch: {}, closedAt: new Date() });
      expect(result?.outcome).toBe("archived");
      if (result?.outcome !== "archived") return;
      expect(result.workspace.status).toBe("archived");
      expect(result.capturedGeneration).toBe(4);
      expect(result.workspace.closedAt?.getTime()).toBe(closedAt.getTime());
      // An already archived row is still refused.
      expect(await executionWorkspaceService(db).archiveWorkspaceUnderLifecycleLock({ id: failed.workspace.id, patch: {}, closedAt: new Date() })).toBeNull();
    });
  });

  it("pages the terminal reaper past 50 skipped workspaces instead of re-reading them", async () => {
    const c = await company();
    for (let index = 0; index < 60; index += 1) await workspace(c.id, { status: "in_progress", idleHours: 1 + index / 100 });
    const svc = executionWorkspaceService(db, { workspaceReaperCooldownDays: 0 });
    const first = await svc.sweepTerminalWorkspaces(50);
    expect(first).toMatchObject({ checked: 50, skippedNonTerminalTree: 50 });
    expect(svc.hasTerminalWorkspaceSweepContinuation()).toBe(true);
    const second = await svc.sweepTerminalWorkspaces(50);
    expect(second).toMatchObject({ checked: 10, skippedNonTerminalTree: 10 });
    expect(svc.hasTerminalWorkspaceSweepContinuation()).toBe(false);
  });

  it("reclaims disposable pressure artifacts first and skips 1-hour backoff on ENOSPC", async () => {
    const c = await company();
    await workspace(c.id, { status: "done", idleHours: 10 });
    const callOrder: string[] = [];
    let attempt = 0;
    const expire = vi.fn(async (): Promise<GitExpirationResult> => {
      callOrder.push(`expire:${++attempt}`);
      if (attempt === 1) {
        return {
          candidate: true, expired: false, reclaimedBytes: 0, candidateBytes: 100, baseExpired: false,
          skipReason: "inspection_failed", restorePoint: false,
          failure: { name: "Error", code: "ENOSPC", at: "at async Object.open", stderr: null },
        };
      }
      return expired();
    });
    const reclaimUnderPressure = vi.fn(async () => {
      callOrder.push("reclaim");
      return { removedEntries: 2, reclaimedBytes: 2048 };
    });
    const readings = [100, 95, 95, 95, 95, 80, 45, 45];
    const svc = worktreeDiskWatermarkService(db, {
      config: { ...DEFAULT_WORKTREE_DISK_WATERMARK, path: "/", wipGraceMs: 0, idleEvictionMs: 0 },
      readUsage: async () => usage(readings.length > 1 ? readings.shift()! : readings[0]!),
      expire: expire as never,
      reclaimUnderPressure,
      resolveGitAuth: () => async () => null,
    });

    const first = await svc.sweep();
    expect(first.pressureReclaimed).toEqual({ removedEntries: 2, reclaimedBytes: 2048 });
    expect(first.evicted).toBe(0);
    expect(first.skipped.inspection_failed).toBe(1);
    expect(callOrder.slice(0, 2)).toEqual(["reclaim", "expire:1"]);

    // Because ENOSPC is not backed off for an hour, the very next sweep retries immediately.
    const second = await svc.sweep();
    expect(second.evicted).toBe(1);
    expect(expire).toHaveBeenCalledTimes(2);
  });

  it("purgeNativeWorkspaceSeedCache removes only 64-hex seed generation directories", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "seed-purge-"));
    dirs.push(root);
    const scopeDir = path.join(root, "generations", randomUUID(), "shared-v1");
    const genDir = path.join(scopeDir, "a".repeat(64));
    const pendingDir = path.join(scopeDir, ".pending-keep");
    await mkdir(genDir, { recursive: true });
    await mkdir(pendingDir, { recursive: true });
    await writeFile(path.join(genDir, "workspace.tar"), "x".repeat(4096));
    await writeFile(path.join(pendingDir, "workspace.tar"), "keep");

    const purged = await purgeNativeWorkspaceSeedCache({ stateRoot: root });
    expect(purged.removedDirectories).toBe(1);
    await expect(stat(genDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(pendingDir)).resolves.toBeTruthy();
  });

  it("reclaims settled terminal isolated task directories via reclaimUnderPressure while keeping open ones", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "watermark-task-dirs-"));
    dirs.push(home);
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");

    const c = await company();
    const past = new Date(Date.now() - 2 * HOUR);
    const [doneIssue] = await db.insert(issues).values({
      companyId: c.id,
      title: "Finished task",
      status: "done",
      completedAt: past,
      updatedAt: past,
    }).returning();
    const [openIssue] = await db.insert(issues).values({
      companyId: c.id,
      title: "Active task",
      status: "in_progress",
      updatedAt: past,
    }).returning();

    const doneDir = await materializeIsolatedTaskDirectory({ companyId: c.id, issueId: doneIssue!.id });
    const openDir = await materializeIsolatedTaskDirectory({ companyId: c.id, issueId: openIssue!.id });
    await writeFile(path.join(doneDir, "artifact.bin"), "x".repeat(4096));
    await writeFile(path.join(openDir, "artifact.bin"), "y".repeat(4096));
    await utimes(path.join(doneDir, "artifact.bin"), past, past);
    await utimes(doneDir, past, past);
    await utimes(path.join(openDir, "artifact.bin"), past, past);
    await utimes(openDir, past, past);

    await db.insert(executionWorkspaces).values({
      companyId: c.id,
      sourceIssueId: doneIssue!.id,
      name: "Finished task",
      mode: "shared_workspace",
      strategyType: "project_primary",
      providerType: "local_fs",
      status: "archived",
      closedAt: past,
      cwd: doneDir,
      metadata: { createdByRuntime: false },
    });

    const svc = worktreeDiskWatermarkService(db, {
      config: { ...DEFAULT_WORKTREE_DISK_WATERMARK, path: "/", wipGraceMs: 0, idleEvictionMs: 0 },
      readUsage: async () => usage(80),
      reclaimUnderPressure: async ({ signal }) => {
        const res = await sweepIsolatedTaskDirectoriesUnderPressure(db, {
          dryRun: false,
          now: new Date(),
          orphanGraceMs: DEFAULT_WORKTREE_DISK_WATERMARK.pressureMinIdleMs,
          signal,
        });
        return { removedEntries: res.removed + res.preservedAndRemoved, reclaimedBytes: res.reclaimedBytes };
      },
      resolveGitAuth: () => async () => null,
    });

    const swept = await svc.sweep();
    expect(swept.pressure).toBe(true);
    expect(swept.pressureReclaimed?.removedEntries).toBe(1);
    expect(swept.pressureReclaimed?.reclaimedBytes).toBeGreaterThan(0);
    await expect(stat(doneDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(openDir)).resolves.toBeTruthy();
  });

  it("compacts gitignored provider-assets from idle retained worktrees under pressure while skipping active runs", async () => {
    const c = await company();
    const [agent] = await db.insert(agents).values({
      companyId: c.id,
      name: "Builder",
      role: "engineer",
      adapterType: "process",
    }).returning();
    const root = await mkdtemp(path.join(tmpdir(), "watermark-compact-"));
    dirs.push(root);
    const baseRepo = path.join(root, "base");
    await execFile("git", ["init", "-b", "master", baseRepo], { env: gitEnv });
    await writeFile(path.join(baseRepo, ".gitignore"), "packages/paperclip-runner/provider-assets/\n**/__pycache__/\n");
    await writeFile(path.join(baseRepo, "README.md"), "base\n");
    await git(baseRepo, "add", "-A");
    await git(baseRepo, "commit", "-q", "-m", "init");

    const makeWorktree = async (branch: string) => {
      const wt = path.join(root, branch);
      await git(baseRepo, "worktree", "add", "-q", "-b", branch, wt);
      await mkdir(path.join(wt, "packages/paperclip-runner/provider-assets/pi"), { recursive: true });
      await writeFile(path.join(wt, "packages/paperclip-runner/provider-assets/pi/bin"), "x".repeat(8192));
      await writeFile(path.join(wt, "local-wip.txt"), "preserve me\n");
      return wt;
    };

    const blockedWt = await makeWorktree("wt-blocked");
    const doneWt = await makeWorktree("wt-done");
    const busyWt = await makeWorktree("wt-busy");

    const blocked = await workspace(c.id, { status: "blocked", idleHours: 2, cwd: blockedWt });
    const done = await workspace(c.id, { status: "done", idleHours: 2, cwd: doneWt });
    const busy = await workspace(c.id, { status: "blocked", idleHours: 2, agentId: agent!.id, runStatus: "running", cwd: busyWt });

    // Even when a pending_cleanup / nativeWorkspaceExportResume lease prevents full eviction,
    // pressure compaction still safely removes regenerable gitignored provider-assets.
    const [env] = await db.insert(environments).values({
      name: `K8s-${randomUUID().slice(0, 8)}`,
      driver: "sandbox",
      config: {},
    }).returning();
    await db.insert(environmentLeases).values({
      companyId: c.id,
      environmentId: env!.id,
      executionWorkspaceId: blocked.workspace.id,
      provider: "kubernetes",
      providerLeaseId: "lease-1",
      status: "pending_cleanup",
      cleanupStatus: "failed",
      releasedAt: new Date(Date.now() - 2 * HOUR),
      metadata: { nativeWorkspaceExportResume: { requestId: "req-1" } },
    });

    const idleCutoff = new Date(Date.now() - 10 * 60 * 1000);
    const page1 = await compactIdleWorktreesUnderPressure(db, { dryRun: false, idleCutoff, limit: 1 });
    expect(page1.inspected).toBe(1);
    expect(page1.compacted).toBe(1);
    expect(page1.removedDirs).toBe(1);
    expect(page1.reclaimedBytes).toBeGreaterThan(0);
    expect(page1.next).toBeTruthy();

    const page2 = await compactIdleWorktreesUnderPressure(db, { dryRun: false, idleCutoff, after: page1.next, limit: 10 });
    expect(page2.compacted).toBe(1);
    expect(page2.next).toBeNull();

    // Both idle worktrees lost their gitignored provider-assets but kept local-wip.txt.
    await expect(stat(path.join(blockedWt, "packages/paperclip-runner/provider-assets"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(path.join(blockedWt, "local-wip.txt"))).resolves.toBeTruthy();
    await expect(stat(path.join(doneWt, "packages/paperclip-runner/provider-assets"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(path.join(doneWt, "local-wip.txt"))).resolves.toBeTruthy();
    // Active running worktree was untouched.
    await expect(stat(path.join(busyWt, "packages/paperclip-runner/provider-assets/pi/bin"))).resolves.toBeTruthy();
    expect(busy.workspace.id).toBeTruthy();
  });

  it("runs compactIdleWorktrees inside reclaimVolumeUnderPressure before critical task-directory deletion", async () => {
    const order: string[] = [];
    let currentPercent = 95;
    const summary = await reclaimVolumeUnderPressure({
      initialUsage: { usedPercent: 95, availableBytes: 100 },
      readUsage: async () => ({ usedPercent: currentPercent, availableBytes: currentPercent >= 90 ? 100 : 10 * 1024 * 1024 * 1024 }),
      sweepAttempts: async () => { order.push("attempts"); return { removedEntries: 0, reclaimedBytes: 0 }; },
      sweepSync: async () => { order.push("sync"); return { removedEntries: 0, reclaimedBytes: 0 }; },
      compactIdleWorktrees: async () => {
        order.push("compact");
        currentPercent = 75;
        return { removedEntries: 3, reclaimedBytes: 900_000_000 };
      },
      purgeSeedCache: async () => { order.push("seed"); return { removedEntries: 1, reclaimedBytes: 100 }; },
      sweepTaskDirectories: async (isCriticalNow) => {
        order.push(`tasks:${await isCriticalNow()}`);
        return { removedEntries: 0, reclaimedBytes: 0 };
      },
    });
    expect(order).toEqual(["attempts", "sync", "compact", "tasks:false"]);
    expect(summary).toEqual({ removedEntries: 3, reclaimedBytes: 900_000_000 });
  });

  it("enables allowCleanSubmodules only for terminal issues during watermark eviction", async () => {
    const c = await company();
    const done = await workspace(c.id, { status: "done", idleHours: 2 });
    const blocked = await workspace(c.id, { status: "blocked", idleHours: 2 });
    const calls: Array<{ workspaceId: string; allowCleanSubmodules?: boolean }> = [];
    const expire = vi.fn(async (_db: unknown, ws: { id: string }, opts: { allowCleanSubmodules?: boolean }) => {
      calls.push({ workspaceId: ws.id, allowCleanSubmodules: opts.allowCleanSubmodules });
      return expired();
    });
    const { svc } = service({ idleEvictionMs: 0 }, { usage: [80, 80, 40], expire });
    await svc.sweep();
    expect(calls).toEqual([
      { workspaceId: done.workspace.id, allowCleanSubmodules: true },
      { workspaceId: blocked.workspace.id, allowCleanSubmodules: false },
    ]);
  });

  it("retries workspace_source_busy after PRESSURE_RETRY_MS instead of 1-hour backoff", async () => {
    const c = await company();
    await workspace(c.id, { status: "done", idleHours: 10 });
    let nowMs = Date.now();
    let attempt = 0;
    const expire = vi.fn(async (): Promise<GitExpirationResult> => {
      attempt += 1;
      if (attempt === 1) {
        return {
          candidate: false, expired: false, reclaimedBytes: 0, candidateBytes: 0, baseExpired: false,
          skipReason: "workspace_source_busy", restorePoint: false,
        };
      }
      return expired();
    });
    const svc = worktreeDiskWatermarkService(db, {
      config: { ...DEFAULT_WORKTREE_DISK_WATERMARK, path: "/", wipGraceMs: 0, idleEvictionMs: 0 },
      readUsage: async () => usage(85),
      expire: expire as never,
      resolveGitAuth: () => async () => null,
      now: () => new Date(nowMs),
    });

    const first = await svc.sweep();
    expect(first.evicted).toBe(0);
    expect(first.skipped.workspace_source_busy).toBe(1);

    // After PRESSURE_RETRY_MS (60s), the transient contention backoff has expired (not held for 1h).
    nowMs += 60_000;
    const second = await svc.sweep();
    expect(second.evicted).toBe(1);
    expect(expire).toHaveBeenCalledTimes(2);
  });

  it("skips WIP persistence without walking up into a parent git repo when worktree .git is missing", async () => {
    const c = await company();
    const r = await repo();
    const brokenDir = path.join(r.cwd, ".paperclip", "worktrees", "broken-branch");
    await mkdir(brokenDir, { recursive: true });
    await workspace(c.id, { status: "blocked", idleHours: 2, cwd: brokenDir, repoUrl: r.remote });
    const persistWip = vi.fn();
    const expire = vi.fn(async (): Promise<GitExpirationResult> => ({
      candidate: false, expired: false, reclaimedBytes: 0, candidateBytes: 0, baseExpired: false,
      skipReason: "not_linked_worktree", restorePoint: false,
    }));
    const svc = worktreeDiskWatermarkService(db, {
      config: { ...DEFAULT_WORKTREE_DISK_WATERMARK, path: "/", wipGraceMs: 0, idleEvictionMs: 0 },
      readUsage: async () => usage(85),
      persistWip: persistWip as never,
      expire: expire as never,
      resolveGitAuth: () => async () => null,
    });
    const swept = await svc.sweep();
    expect(persistWip).not.toHaveBeenCalled();
    expect(swept.skipped.not_linked_worktree).toBe(1);
  });

  it("pages past a busy project under disk pressure and evicts free projects in the same sweep without burning budget on busy rows", async () => {
    const c = await company();
    const [busyProject] = await db.insert(projects).values({ companyId: c.id, name: "Busy Project" }).returning();
    const [freeProject] = await db.insert(projects).values({ companyId: c.id, name: "Free Project" }).returning();
    // 5 older worktrees in the busy project, followed by 3 newer worktrees in the free project.
    // With maxEvictionsPerSweep=3, a single-page LIMIT 3 would only see the busy project and evict 0.
    const r = await repo();
    for (let i = 0; i < 5; i += 1) {
      await workspace(c.id, { status: "done", idleHours: 30 - i, projectId: busyProject!.id, cwd: r.cwd, repoUrl: r.remote });
    }
    const freeIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const w = await workspace(c.id, { status: "done", idleHours: 10 - i, projectId: freeProject!.id });
      freeIds.push(w.workspace.id);
    }
    const evictedIds: string[] = [];
    const expire = vi.fn(async (_db: unknown, row: { id: string }) => {
      evictedIds.push(row.id);
      return expired();
    });
    const svc = worktreeDiskWatermarkService(db, {
      config: { ...DEFAULT_WORKTREE_DISK_WATERMARK, path: "/", maxEvictionsPerSweep: 3, maxWipPerSweep: 0, idleEvictionMs: 0, wipGraceMs: 0 },
      readUsage: async () => usage(85),
      expire: expire as never,
      resolveGitAuth: () => async () => null,
    });

    await withWorkspaceSourceLocks(db, { companyId: c.id, projectIds: [busyProject!.id] }, async () => {
      const result = await svc.sweep();
      expect(evictedIds).toEqual(freeIds);
      expect(result.evicted).toBe(3);
      // Only 1 probe hit workspace_source_busy for the busy project; the other 4 were skipped via busyProjects.
      expect(result.skipped.workspace_source_busy).toBe(1);
    });
  });

  it("retries a previously busy project in the same pressure sweep once its in-process gate releases during other evictions", async () => {
    const c = await company();
    const [busyProject] = await db.insert(projects).values({ companyId: c.id, name: "Transiently Busy" }).returning();
    const [freeProject] = await db.insert(projects).values({ companyId: c.id, name: "Free Project" }).returning();
    const r = await repo();
    const busyA = await workspace(c.id, { status: "done", idleHours: 30, projectId: busyProject!.id, cwd: r.cwd, repoUrl: r.remote });
    const busyB = await workspace(c.id, { status: "done", idleHours: 29, projectId: busyProject!.id, cwd: r.cwd, repoUrl: r.remote });
    const free = await workspace(c.id, { status: "done", idleHours: 10, projectId: freeProject!.id });

    let releaseLock!: () => void;
    let enteredLock!: () => void;
    const lockEntered = new Promise<void>(resolve => { enteredLock = resolve; });
    const lockDone = new Promise<void>(resolve => { releaseLock = resolve; });
    const holder = withWorkspaceSourceLocks(db, { companyId: c.id, projectIds: [busyProject!.id] }, async () => {
      enteredLock();
      await lockDone;
    });
    await lockEntered;

    const evictedIds: string[] = [];
    const expire = vi.fn(async (_db: unknown, row: { id: string }) => {
      evictedIds.push(row.id);
      if (row.id === free.workspace.id) {
        releaseLock();
        await holder;
      }
      return expired();
    });
    const svc = worktreeDiskWatermarkService(db, {
      config: { ...DEFAULT_WORKTREE_DISK_WATERMARK, path: "/", maxEvictionsPerSweep: 5, maxWipPerSweep: 0, idleEvictionMs: 0, wipGraceMs: 0 },
      readUsage: async () => usage(85),
      expire: expire as never,
      resolveGitAuth: () => async () => null,
    });

    const result = await svc.sweep();
    expect(evictedIds).toEqual([free.workspace.id, busyA.workspace.id, busyB.workspace.id]);
    expect(result.evicted).toBe(3);
  });

  it("completes the fair pass past busy-project worktrees and isolates contention across sweep phases", async () => {
    const c = await company();
    const [busyProject] = await db.insert(projects).values({ companyId: c.id, name: "Busy Pass Project" }).returning();
    const [freeProject] = await db.insert(projects).values({ companyId: c.id, name: "Free Pass Project" }).returning();
    const r = await repo();
    // 3 busy-project rows with lower UUIDs before 1 free-project row, with maxWipPerSweep=2.
    for (let i = 0; i < 3; i += 1) {
      await workspace(c.id, {
        status: "done", idleHours: 10, projectId: busyProject!.id, cwd: r.cwd, repoUrl: r.remote,
        id: `00000000-0000-4000-8000-00000000000${i}`,
      });
    }
    const free = await workspace(c.id, {
      status: "done", idleHours: 10, projectId: freeProject!.id,
      id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
    });
    const evictedIds: string[] = [];
    const expire = vi.fn(async (_db: unknown, row: { id: string }) => {
      evictedIds.push(row.id);
      return expired();
    });
    const svc = worktreeDiskWatermarkService(db, {
      config: { ...DEFAULT_WORKTREE_DISK_WATERMARK, path: "/", maxWipPerSweep: 2, idleEvictionMs: 1 * HOUR, wipGraceMs: 0 },
      readUsage: async () => usage(20),
      expire: expire as never,
      resolveGitAuth: () => async () => null,
    });

    await withWorkspaceSourceLocks(db, { companyId: c.id, projectIds: [busyProject!.id] }, async () => {
      const result = await svc.sweep();
      // Busy skips must not exhaust maxWipPerSweep=2 before reaching the free row and completing the pass.
      expect(result.passComplete).toBe(true);
      expect(evictedIds).toEqual([free.workspace.id]);
    });
  });

  it("does not let workspace_source_busy in retryCleanupFailed poison watermark eviction in the same sweep", async () => {
    const c = await company();
    const [project] = await db.insert(projects).values({ companyId: c.id, name: "Recovered Project" }).returning();
    const r = await repo();
    const w = await workspace(c.id, { status: "done", idleHours: 10, projectId: project!.id, cwd: r.cwd, repoUrl: r.remote });
    const expire = vi.fn(async (_db: unknown, _row: { id: string }) => expired());
    const svc = worktreeDiskWatermarkService(db, {
      config: { ...DEFAULT_WORKTREE_DISK_WATERMARK, path: "/", maxWipPerSweep: 0, idleEvictionMs: 0, wipGraceMs: 0 },
      readUsage: async () => usage(85),
      retryCleanupFailed: async () => {
        // Simulate a brief contention on `project` during cleanup retry that resolves before watermark eviction.
        await db.transaction(async tx => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"managed_project_source:" + c.id + ":" + project!.id}, 0))`);
          await withWorkspaceSourceLocks(db, { companyId: c.id, projectIds: [project!.id] }, async () => undefined).catch(() => undefined);
        });
        return { retried: 1, recovered: 0 };
      },
      expire: expire as never,
      resolveGitAuth: () => async () => null,
    });

    const result = await svc.sweep();
    expect(result.evicted).toBe(1);
    expect(expire).toHaveBeenCalledTimes(1);
    expect((expire.mock.calls[0]![1] as { id: string }).id).toBe(w.workspace.id);
  });
});
