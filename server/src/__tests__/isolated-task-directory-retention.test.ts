import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  applyPendingMigrations,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  executionWorkspaceRestorePoints,
  executionWorkspaces,
  heartbeatRuns,
  issues,
  workspaceOperations,
  workspaceRuntimeServices,
} from "@paperclipai/db";
import {
  closeTestDatabase,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { materializeIsolatedTaskDirectory } from "../services/isolated-task-directory.js";
import {
  cleanupArchivedIsolatedTaskDirectory,
  isCriticalDiskPressure,
  ISOLATED_ATTEMPT_SUPERSEDED_REASON,
  ISOLATED_ATTEMPT_TERMINAL_REASON,
  readTaskDirectoryRetention,
  reclaimVolumeUnderPressure,
  resolvePressureHarnessBackupExpiration,
  restoreIsolatedTaskDirectory,
  sweepIsolatedTaskDirectoriesUnderPressure,
  sweepIsolatedWorkspaceAttempts,
  TASK_DIRECTORY_PRESSURE_REASON,
} from "../services/isolated-task-directory-retention.js";
import { createStorageServiceFromConfig } from "../storage/index.js";

const MINUTE_MS = 60 * 1000;

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_TASK_DIRECTORY_RETENTION_TEST_DATABASE_URL");
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

async function backdateTree(target: string, at: Date) {
  const entries = await fs.readdir(target, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) await backdateTree(full, at);
    else await fs.utimes(full, at, at);
  }
  await fs.utimes(target, at, at);
}

describeDb("isolated task directory pressure reclamation and archive cleanup", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let root!: string;

  beforeAll(async () => {
    if (externalUrl) await applyPendingMigrations(externalUrl);
    else tempDb = await startEmbeddedPostgresTestDatabase("paperclip-task-dir-pressure-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-task-dir-pressure-")));
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.delete(executionWorkspaceRestorePoints);
    await db.execute(sql`set client_min_messages = warning`);
    await db.execute(sql`truncate table companies restart identity cascade`);
  });

  afterAll(async () => {
    if (tempDb) await closeTestDatabase(db, tempDb);
    else await db?.$client.end({ timeout: 1 });
    await fs.rm(root, { recursive: true, force: true });
  }, 60_000);

  async function setupInstance() {
    const home = path.join(root, randomUUID());
    await fs.mkdir(home, { recursive: true });
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "default");
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "42".repeat(32));
    const storageDir = path.join(home, "storage");
    await fs.mkdir(storageDir, { recursive: true });
    const storage = createStorageServiceFromConfig({
      storageProvider: "local_disk",
      storageLocalDiskBaseDir: storageDir,
      storageS3Bucket: "",
      storageS3Region: "us-east-1",
      storageS3Endpoint: undefined,
      storageS3Prefix: "",
      storageS3ForcePathStyle: false,
    } as never);
    const companyId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "TaskDir", issuePrefix, status: "active" });
    return { home, storage, companyId, issuePrefix };
  }

  async function seedTaskDir(input: {
    companyId: string;
    issueId?: string;
    parentId?: string | null;
    issueStatus: string;
    closedAgoMs?: number;
    fileAgeMs?: number;
    workspaceStatus?: "active" | "archived" | "cleanup_failed" | null;
    mode?: "shared_workspace" | "isolated_workspace";
    bindIssue?: boolean;
    lifecycleGeneration?: number;
    fileContent?: string;
  }) {
    const now = Date.now();
    const issueId = input.issueId ?? randomUUID();
    const closedAt = input.issueStatus === "done" || input.issueStatus === "cancelled"
      ? new Date(now - (input.closedAgoMs ?? 30 * MINUTE_MS))
      : null;
    await db.insert(issues).values({
      id: issueId,
      companyId: input.companyId,
      parentId: input.parentId ?? null,
      title: `Issue ${issueId.slice(0, 6)}`,
      status: input.issueStatus,
      completedAt: input.issueStatus === "done" ? closedAt : null,
      cancelledAt: input.issueStatus === "cancelled" ? closedAt : null,
      updatedAt: closedAt ?? new Date(now - 30 * MINUTE_MS),
    });
    const cwd = await materializeIsolatedTaskDirectory({ companyId: input.companyId, issueId });
    await fs.writeFile(path.join(cwd, "output.txt"), input.fileContent ?? "x".repeat(4096));
    const fileAt = new Date(now - (input.fileAgeMs ?? 30 * MINUTE_MS));
    await backdateTree(cwd, fileAt);

    let workspaceId: string | null = null;
    if (input.workspaceStatus !== null) {
      workspaceId = randomUUID();
      const wsStatus = input.workspaceStatus ?? "active";
      const wsClosedAt = wsStatus === "active" ? null : (closedAt ?? new Date(now - 20 * MINUTE_MS));
      await db.insert(executionWorkspaces).values({
        id: workspaceId,
        companyId: input.companyId,
        sourceIssueId: issueId,
        mode: input.mode ?? "shared_workspace",
        strategyType: "project_primary",
        providerType: "local_fs",
        name: `Workspace ${issueId.slice(0, 6)}`,
        status: wsStatus,
        cwd,
        providerRef: null,
        closedAt: wsClosedAt,
        metadata: {
          createdByRuntime: false,
          ...(input.lifecycleGeneration !== undefined ? { lifecycleGeneration: input.lifecycleGeneration } : {}),
        },
      });
      if (input.bindIssue) {
        await db.update(issues).set({ executionWorkspaceId: workspaceId }).where(eq(issues.id, issueId));
      }
    }
    return { issueId, workspaceId, cwd };
  }

  it("reclaims settled unbound/archived terminal task directories under disk pressure while skipping open, recent, and in-use ones", async () => {
    const { companyId } = await setupInstance();
    // Advance `now` by 20m so real filesystem `ctime` on leftover `.expired-*` trash
    // ages past `orphanGraceMs` (10m) while `.restoring-*` stays within TRASH_GRACE_MS (60m).
    const now = new Date(Date.now() + 20 * MINUTE_MS);

    // Exact production leak shape: shared_workspace archived & unbound on done/cancelled issues.
    const doneArchived = await seedTaskDir({
      companyId,
      issueStatus: "done",
      workspaceStatus: "archived",
      bindIssue: false,
    });
    const cancelledOrphan = await seedTaskDir({
      companyId,
      issueStatus: "cancelled",
      workspaceStatus: null,
      bindIssue: false,
    });
    // Open issue must NEVER be touched.
    const openTask = await seedTaskDir({
      companyId,
      issueStatus: "in_progress",
      workspaceStatus: "archived",
      bindIssue: false,
    });
    // Done parent with an open child subtask must NEVER be touched.
    const parentWithOpenChild = await seedTaskDir({
      companyId,
      issueStatus: "done",
      workspaceStatus: "archived",
      bindIssue: false,
    });
    await db.insert(issues).values({
      id: randomUUID(),
      companyId,
      parentId: parentWithOpenChild.issueId,
      title: "Open child",
      status: "todo",
    });
    // Recently closed within grace window must be skipped.
    const recentClosed = await seedTaskDir({
      companyId,
      issueStatus: "done",
      closedAgoMs: -18 * MINUTE_MS, // 2m before `now`
      fileAgeMs: -18 * MINUTE_MS,
      workspaceStatus: "archived",
      bindIssue: false,
    });
    // Directory with a live runtime service must be skipped.
    const withLiveService = await seedTaskDir({
      companyId,
      issueStatus: "done",
      workspaceStatus: "archived",
      bindIssue: false,
    });
    await db.insert(workspaceRuntimeServices).values({
      id: randomUUID(),
      companyId,
      executionWorkspaceId: withLiveService.workspaceId!,
      serviceName: "dev",
      status: "running",
      cwd: withLiveService.cwd,
      lifecycle: "shared",
      scopeType: "execution_workspace",
      provider: "local",
    });
    // Directory with a running heartbeat run must be skipped.
    const withLiveRun = await seedTaskDir({
      companyId,
      issueStatus: "done",
      workspaceStatus: "archived",
      bindIssue: false,
    });
    const [agent] = await db.insert(agents).values({ companyId, name: "Worker", adapterType: "process" }).returning();
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId: agent!.id,
      issueId: withLiveRun.issueId,
      status: "running",
      startedAt: new Date(now.getTime() - MINUTE_MS),
    });

    // Leftover expired trash older than grace is removed; restoring trash within 60m TRASH_GRACE_MS is kept.
    const expiredTrash = path.join(path.dirname(doneArchived.cwd), ".expired-1234abcd");
    const restoringTrash = path.join(path.dirname(doneArchived.cwd), ".restoring-1234abcd");
    await fs.mkdir(expiredTrash, { recursive: true });
    await fs.writeFile(path.join(expiredTrash, "junk.bin"), "z".repeat(4096));
    await fs.mkdir(restoringTrash, { recursive: true });
    await fs.writeFile(path.join(restoringTrash, "staging.bin"), "keep");

    const result = await sweepIsolatedTaskDirectoriesUnderPressure(db, {
      dryRun: false,
      now,
      orphanGraceMs: 10 * MINUTE_MS,
    });

    expect(result.removed).toBe(3); // doneArchived + cancelledOrphan + expiredTrash
    expect(result.reclaimedBytes).toBeGreaterThan(0);
    await expect(fs.stat(doneArchived.cwd)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(cancelledOrphan.cwd)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(expiredTrash)).rejects.toMatchObject({ code: "ENOENT" });

    // Protected directories remain untouched on disk.
    await expect(fs.stat(openTask.cwd)).resolves.toBeTruthy();
    await expect(fs.stat(parentWithOpenChild.cwd)).resolves.toBeTruthy();
    await expect(fs.stat(recentClosed.cwd)).resolves.toBeTruthy();
    await expect(fs.stat(withLiveService.cwd)).resolves.toBeTruthy();
    await expect(fs.stat(withLiveRun.cwd)).resolves.toBeTruthy();
    await expect(fs.stat(restoringTrash)).resolves.toBeTruthy();
    expect(result.skipped.issue_open).toBe(2);
    expect(result.skipped.grace_pending).toBe(2);
    expect(result.skipped.live_runtime_service).toBe(1);
    expect(result.skipped.live_run).toBe(1);
  });

  it("preserves and archives active bound terminal task directories under pressure when restore points are enabled", async () => {
    const { companyId, storage } = await setupInstance();
    const now = new Date();
    const activeBound = await seedTaskDir({
      companyId,
      issueStatus: "done",
      closedAgoMs: 30 * MINUTE_MS, // well below normal 24h/3d delay
      workspaceStatus: "active",
      mode: "shared_workspace",
      bindIssue: true,
      fileContent: "important agent report\n",
    });

    // Without restore points and allowWithoutRestorePoint=false, bound active directory stays safe.
    const skipped = await sweepIsolatedTaskDirectoriesUnderPressure(db, {
      dryRun: false,
      now,
      orphanGraceMs: 10 * MINUTE_MS,
      allowWithoutRestorePoint: false,
    });
    expect(skipped.removed).toBe(0);
    expect(skipped.preservedAndRemoved).toBe(0);
    expect(skipped.skipped.restore_points_disabled).toBe(1);
    await expect(fs.stat(activeBound.cwd)).resolves.toBeTruthy();

    // With durable restore points, pressure sweep archives, saves restore point, and removes immediately.
    const reclaimed = await sweepIsolatedTaskDirectoriesUnderPressure(db, {
      dryRun: false,
      now,
      orphanGraceMs: 10 * MINUTE_MS,
      restorePoint: { storage, keyDurable: true },
    });
    expect(reclaimed.preservedAndRemoved).toBe(1);
    expect(reclaimed.archived).toBe(1);
    expect(reclaimed.reclaimedBytes).toBeGreaterThan(0);
    await expect(fs.stat(activeBound.cwd)).rejects.toMatchObject({ code: "ENOENT" });

    const [updatedWs] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, activeBound.workspaceId!));
    expect(updatedWs?.status).toBe("archived");
    expect(readTaskDirectoryRetention(updatedWs!)?.removed).toBe(true);

    // Restore point round-trips the exact file contents.
    const restored = await restoreIsolatedTaskDirectory({ storage, workspace: updatedWs! });
    expect(restored).toEqual({ restored: true, expired: false });
    expect(await fs.readFile(path.join(activeBound.cwd, "output.txt"), "utf8")).toBe("important agent report\n");
  });

  it("archives, unbinds, and removes active bound terminal task directories under critical pressure when allowWithoutRestorePoint is true", async () => {
    const { companyId } = await setupInstance();
    const now = new Date();
    const activeBound = await seedTaskDir({
      companyId,
      issueStatus: "done",
      closedAgoMs: 30 * MINUTE_MS,
      workspaceStatus: "active",
      mode: "shared_workspace",
      bindIssue: true,
    });

    const result = await sweepIsolatedTaskDirectoriesUnderPressure(db, {
      dryRun: false,
      now,
      orphanGraceMs: 10 * MINUTE_MS,
      allowWithoutRestorePoint: true,
    });
    expect(result.removed).toBe(1);
    expect(result.archived).toBe(1);
    expect(result.reclaimedBytes).toBeGreaterThan(0);
    await expect(fs.stat(activeBound.cwd)).rejects.toMatchObject({ code: "ENOENT" });

    const [updatedWs] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, activeBound.workspaceId!));
    expect(updatedWs?.status).toBe("archived");
    expect(updatedWs?.cleanupReason).toBe(TASK_DIRECTORY_PRESSURE_REASON);
    const [updatedIssue] = await db.select().from(issues).where(eq(issues.id, activeBound.issueId));
    expect(updatedIssue?.executionWorkspaceId).toBeNull();
  });

  it("paginates via cursor past open task directories so terminal ones are never starved", async () => {
    const { companyId } = await setupInstance();
    const now = new Date();
    const openFirst = await seedTaskDir({
      companyId,
      issueId: "00000000-0000-4000-8000-000000000001",
      issueStatus: "in_progress",
      workspaceStatus: "active",
      bindIssue: true,
    });
    const doneSecond = await seedTaskDir({
      companyId,
      issueId: "00000000-0000-4000-8000-000000000002",
      issueStatus: "done",
      workspaceStatus: "archived",
      bindIssue: false,
    });
    const doneThird = await seedTaskDir({
      companyId,
      issueId: "00000000-0000-4000-8000-000000000003",
      issueStatus: "done",
      workspaceStatus: "archived",
      bindIssue: false,
    });

    const first = await sweepIsolatedTaskDirectoriesUnderPressure(db, {
      dryRun: false,
      now,
      orphanGraceMs: 10 * MINUTE_MS,
      limit: 1,
      maxScanned: 2,
    });
    expect(first.removed).toBe(1);
    expect(first.next).toBe(`${companyId}/${doneSecond.issueId}`);
    await expect(fs.stat(doneSecond.cwd)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(doneThird.cwd)).resolves.toBeTruthy();

    const second = await sweepIsolatedTaskDirectoriesUnderPressure(db, {
      dryRun: false,
      now,
      orphanGraceMs: 10 * MINUTE_MS,
      after: first.next,
      limit: 1,
      maxScanned: 2,
    });
    expect(second.removed).toBe(1);
    expect(second.next).toBeNull();
    await expect(fs.stat(doneThird.cwd)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(openFirst.cwd)).resolves.toBeTruthy();
  });

  describe("cleanupArchivedIsolatedTaskDirectory", () => {
    it("immediately removes an archived unbound shared_workspace task directory for a terminal issue", async () => {
      const { companyId } = await setupInstance();
      const now = new Date();
      const archived = await seedTaskDir({
        companyId,
        issueStatus: "done",
        closedAgoMs: 5_000, // just closed, explicit archive should not wait multi-day cooldown
        fileAgeMs: 5_000,
        workspaceStatus: "archived",
        mode: "shared_workspace",
        bindIssue: false,
        lifecycleGeneration: 2,
      });
      const [ws] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, archived.workspaceId!));

      const cleanup = await cleanupArchivedIsolatedTaskDirectory(db, ws!, {
        now,
        capturedGeneration: 2,
      });
      expect(cleanup.outcome).toBe("removed");
      expect(cleanup.reason).toBeNull();
      expect(cleanup.reclaimedBytes).toBeGreaterThan(0);
      await expect(fs.stat(archived.cwd)).rejects.toMatchObject({ code: "ENOENT" });

      const logs = await db.select().from(activityLog).where(eq(activityLog.entityId, archived.workspaceId!));
      expect(logs.some(log => log.action === "execution_workspace.task_directory_removed")).toBe(true);
    });

    it("skips cleanup when the issue is still open or when lifecycleGeneration advanced (reopen race)", async () => {
      const { companyId } = await setupInstance();
      const now = new Date();

      const openIssue = await seedTaskDir({
        companyId,
        issueStatus: "in_progress",
        workspaceStatus: "archived",
        mode: "shared_workspace",
        bindIssue: false,
        lifecycleGeneration: 2,
      });
      const [openWs] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, openIssue.workspaceId!));
      expect(await cleanupArchivedIsolatedTaskDirectory(db, openWs!, { now, capturedGeneration: 2 }))
        .toEqual({ outcome: "skipped", reason: "issue_open", reclaimedBytes: 0 });
      await expect(fs.stat(openIssue.cwd)).resolves.toBeTruthy();

      const raced = await seedTaskDir({
        companyId,
        issueStatus: "done",
        workspaceStatus: "archived",
        mode: "shared_workspace",
        bindIssue: false,
        lifecycleGeneration: 4,
      });
      const [racedWs] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, raced.workspaceId!));
      expect(await cleanupArchivedIsolatedTaskDirectory(db, racedWs!, { now, capturedGeneration: 3 }))
        .toEqual({ outcome: "skipped", reason: "workspace_changed", reclaimedBytes: 0 });
      await expect(fs.stat(raced.cwd)).resolves.toBeTruthy();
    });

    it("preserves a bound archived isolated_workspace task directory via restore point when configured and keeps it when restore points are off", async () => {
      const { companyId, storage } = await setupInstance();
      const now = new Date();
      const bound = await seedTaskDir({
        companyId,
        issueStatus: "done",
        closedAgoMs: 5_000,
        fileAgeMs: 5_000,
        workspaceStatus: "archived",
        mode: "isolated_workspace",
        bindIssue: true,
        lifecycleGeneration: 2,
        fileContent: "bound report\n",
      });
      const [ws] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, bound.workspaceId!));

      expect(await cleanupArchivedIsolatedTaskDirectory(db, ws!, { now, capturedGeneration: 2 }))
        .toEqual({ outcome: "skipped", reason: "restore_points_disabled", reclaimedBytes: 0 });
      await expect(fs.stat(bound.cwd)).resolves.toBeTruthy();

      const preserved = await cleanupArchivedIsolatedTaskDirectory(db, ws!, {
        now,
        capturedGeneration: 2,
        restorePoint: { storage, keyDurable: true },
      });
      expect(preserved.outcome).toBe("preserved_and_removed");
      expect(preserved.reclaimedBytes).toBeGreaterThan(0);
      await expect(fs.stat(bound.cwd)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("skips direct deletion when a terminal issue stays bound to a sibling archived workspace pointing at the same folder", async () => {
      const { companyId } = await setupInstance();
      const now = new Date();
      const sibling = await seedTaskDir({
        companyId,
        issueStatus: "done",
        closedAgoMs: 5_000,
        fileAgeMs: 5_000,
        workspaceStatus: "archived",
        mode: "isolated_workspace",
        bindIssue: true,
        lifecycleGeneration: 2,
        fileContent: "keep for sibling reopen\n",
      });

      // Add a second archived shared_workspace row pointing at the exact same task directory
      // (unbound from the issue, which remains bound to `sibling.workspaceId`).
      const extraWorkspaceId = randomUUID();
      await db.insert(executionWorkspaces).values({
        id: extraWorkspaceId,
        companyId,
        sourceIssueId: sibling.issueId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name: "archived-shared-dup",
        status: "archived",
        cwd: sibling.cwd,
        providerType: "local_fs",
        closedAt: new Date(now.getTime() - 2_000),
        metadata: { lifecycleGeneration: 3 },
      });
      const [extraWs] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, extraWorkspaceId));

      const result = await cleanupArchivedIsolatedTaskDirectory(db, extraWs!, {
        now,
        capturedGeneration: 3,
      });
      expect(result).toEqual({ outcome: "skipped", reason: "bound_workspace", reclaimedBytes: 0 });
      await expect(fs.stat(sibling.cwd)).resolves.toBeTruthy();
      await expect(fs.readFile(path.join(sibling.cwd, "output.txt"), "utf8")).resolves.toBe("keep for sibling reopen\n");
    });

    it("reclaims disposable artifacts first and skips unrecoverable bound deletion when critical pressure clears", async () => {
      const { companyId } = await setupInstance();
      const now = new Date();
      const bound = await seedTaskDir({
        companyId,
        issueStatus: "done",
        closedAgoMs: 20 * MINUTE_MS,
        fileAgeMs: 20 * MINUTE_MS,
        workspaceStatus: "active",
        mode: "isolated_workspace",
        bindIssue: true,
        fileContent: "must not be permanently deleted after recovery\n",
      });

      const order: string[] = [];
      let currentUsage = { usedPercent: 93, availableBytes: 512 * 1024 * 1024 };
      let observedCriticalInTaskSweep: boolean | null = null;

      const summary = await reclaimVolumeUnderPressure({
        initialUsage: currentUsage,
        readUsage: async () => currentUsage,
        sweepAttempts: async () => {
          order.push("attempts");
          // Disposable attempts reclaim enough space to exit critical pressure (<90% and >=1 GiB free).
          currentUsage = { usedPercent: 84, availableBytes: 16 * 1024 * 1024 * 1024 };
          return { removedEntries: 3, reclaimedBytes: 4 * 1024 * 1024 * 1024 };
        },
        sweepSync: async (critical) => {
          order.push(`sync:${critical}`);
          return { removedEntries: 1, reclaimedBytes: 512 * 1024 * 1024 };
        },
        purgeSeedCache: async () => {
          order.push("seedCache");
          return { removedEntries: 1, reclaimedBytes: 1024 };
        },
        sweepTaskDirectories: async (isCriticalNow) => {
          order.push("taskDirs");
          observedCriticalInTaskSweep = await isCriticalNow();
          const res = await sweepIsolatedTaskDirectoriesUnderPressure(db, {
            dryRun: false,
            now,
            orphanGraceMs: 10 * MINUTE_MS,
            allowWithoutRestorePoint: isCriticalNow,
          });
          return { removedEntries: res.removed + res.preservedAndRemoved, reclaimedBytes: res.reclaimedBytes };
        },
      });

      expect(isCriticalDiskPressure({ usedPercent: 93, availableBytes: 512 * 1024 * 1024 })).toBe(true);
      expect(isCriticalDiskPressure({ usedPercent: 84, availableBytes: 16 * 1024 * 1024 * 1024 })).toBe(false);
      // Disposable sweeps run first; seedCache is skipped because post-disposable usage left critical pressure.
      expect(order).toEqual(["attempts", "sync:true", "taskDirs"]);
      expect(observedCriticalInTaskSweep).toBe(false);
      expect(summary.removedEntries).toBe(4);
      // Bound directory was NOT deleted without a restore point once critical pressure cleared.
      await expect(fs.stat(bound.cwd)).resolves.toBeTruthy();
      await expect(fs.readFile(path.join(bound.cwd, "output.txt"), "utf8"))
        .resolves.toBe("must not be permanently deleted after recovery\n");
    });

    it("runs expireHarnessBackups during disposable pressure reclamation before critical fallback", async () => {
      const order: string[] = [];
      let currentUsage = { usedPercent: 92, availableBytes: 512 * 1024 * 1024 };
      const summary = await reclaimVolumeUnderPressure({
        initialUsage: currentUsage,
        readUsage: async () => currentUsage,
        sweepAttempts: async () => {
          order.push("attempts");
          return { removedEntries: 1, reclaimedBytes: 100 };
        },
        sweepSync: async () => {
          order.push("sync");
          return { removedEntries: 0, reclaimedBytes: 0 };
        },
        expireHarnessBackups: async (critical) => {
          order.push(`backups:${critical}`);
          currentUsage = { usedPercent: 78, availableBytes: 20 * 1024 * 1024 * 1024 };
          return { removedEntries: 2, reclaimedBytes: 2048 };
        },
        purgeSeedCache: async () => {
          order.push("seedCache");
          return { removedEntries: 1, reclaimedBytes: 512 };
        },
        sweepTaskDirectories: async (isCriticalNow) => {
          order.push(`taskDirs:${await isCriticalNow()}`);
          return { removedEntries: 0, reclaimedBytes: 0 };
        },
      });
      expect(order).toEqual(["attempts", "sync", "backups:true", "taskDirs:false"]);
      expect(summary).toEqual({ removedEntries: 3, reclaimedBytes: 2148 });
    });

    it("reclaims superseded open-issue attempts and active terminal attempts while preserving bound and live runs", async () => {
      const { companyId } = await setupInstance();
      const now = new Date();
      const oldTime = new Date(now.getTime() - 30 * MINUTE_MS);

      const [agent] = await db.insert(agents).values({
        companyId,
        name: "Attempt Test Agent",
        role: "engineer",
      }).returning();

      const [openIssue] = await db.insert(issues).values({
        companyId,
        title: "Open blocked issue with retries",
        status: "blocked",
      }).returning();

      const [doneIssue] = await db.insert(issues).values({
        companyId,
        title: "Done issue with unarchived attempt workspace",
        status: "done",
        completedAt: oldTime,
      }).returning();

      const supersededRunId = randomUUID();
      const liveRunId = randomUUID();
      const boundRunId = randomUUID();
      const doneRunId = randomUUID();

      await db.insert(heartbeatRuns).values([
        {
          id: supersededRunId,
          companyId,
          agentId: agent.id,
          invocationSource: "assignment",
          status: "failed",
          finishedAt: oldTime,
        },
        {
          id: liveRunId,
          companyId,
          agentId: agent.id,
          invocationSource: "assignment",
          status: "running",
          finishedAt: null,
        },
        {
          id: boundRunId,
          companyId,
          agentId: agent.id,
          invocationSource: "assignment",
          status: "failed",
          finishedAt: oldTime,
        },
        {
          id: doneRunId,
          companyId,
          agentId: agent.id,
          invocationSource: "assignment",
          status: "succeeded",
          finishedAt: oldTime,
        },
      ]);

      const seedAttempt = async (issueId: string, attemptId: string) => {
        const dir = await materializeIsolatedTaskDirectory({ companyId, issueId, attemptId });
        const wsDir = path.join(dir, "workspace");
        await fs.mkdir(wsDir, { recursive: true });
        await fs.writeFile(path.join(wsDir, "data.bin"), "x".repeat(4096));
        await backdateTree(dir, oldTime);
        const [ws] = await db.insert(executionWorkspaces).values({
          companyId,
          sourceIssueId: issueId,
          mode: "isolated_workspace",
          strategyType: "project_primary",
          name: `attempt-${attemptId.slice(0, 8)}`,
          status: "active",
          cwd: wsDir,
          providerType: "local_fs",
        }).returning();
        return { dir, wsDir, ws };
      };

      const superseded = await seedAttempt(openIssue.id, supersededRunId);
      const live = await seedAttempt(openIssue.id, liveRunId);
      const bound = await seedAttempt(openIssue.id, boundRunId);
      const terminal = await seedAttempt(doneIssue.id, doneRunId);

      // Bind the open issue to `bound` and the done issue to `terminal`.
      await db.update(issues).set({ executionWorkspaceId: bound.ws.id }).where(eq(issues.id, openIssue.id));
      await db.update(issues).set({ executionWorkspaceId: terminal.ws.id }).where(eq(issues.id, doneIssue.id));

      // Test cursor pagination with limit=1 across all attempts.
      let cursor: string | null = null;
      let totalRemoved = 0;
      let totalArchived = 0;
      for (let pass = 0; pass < 10; pass += 1) {
        const res = await sweepIsolatedWorkspaceAttempts(db, {
          dryRun: false,
          now,
          orphanGraceMs: 10 * MINUTE_MS,
          after: cursor,
          limit: 1,
          maxScanned: 10,
        });
        totalRemoved += res.removed;
        totalArchived += res.archived;
        cursor = res.next;
        if (!cursor) break;
      }

      expect(totalRemoved).toBe(2);
      expect(totalArchived).toBe(2);
      expect(cursor).toBeNull();

      // Superseded open-issue attempt and active terminal-issue attempt are removed & archived.
      await expect(fs.stat(superseded.dir)).rejects.toThrow();
      await expect(fs.stat(terminal.dir)).rejects.toThrow();
      const [supersededWs] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, superseded.ws.id));
      expect(supersededWs?.status).toBe("archived");
      expect(supersededWs?.cleanupReason).toBe(ISOLATED_ATTEMPT_SUPERSEDED_REASON);

      const [terminalWs] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, terminal.ws.id));
      expect(terminalWs?.status).toBe("archived");
      expect(terminalWs?.cleanupReason).toBe(ISOLATED_ATTEMPT_TERMINAL_REASON);
      const [refreshedDoneIssue] = await db.select().from(issues).where(eq(issues.id, doneIssue.id));
      expect(refreshedDoneIssue?.executionWorkspaceId).toBeNull();

      // Bound open-issue attempt and live-run attempt MUST remain intact and active.
      await expect(fs.stat(bound.dir)).resolves.toBeTruthy();
      await expect(fs.stat(live.dir)).resolves.toBeTruthy();
      const [boundWs] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, bound.ws.id));
      expect(boundWs?.status).toBe("active");
      const [liveWs] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, live.ws.id));
      expect(liveWs?.status).toBe("active");
    });

    it("preserves an attempt directory with no workspace rows while a running workspace operation uses its cwd", async () => {
      const { companyId } = await setupInstance();
      const now = new Date();
      const oldTime = new Date(now.getTime() - 30 * MINUTE_MS);

      const [openIssue] = await db.insert(issues).values({
        companyId,
        title: "Open issue with in-flight provisioning operation",
        status: "in_progress",
      }).returning();

      const attemptId = randomUUID();
      const attemptDir = await materializeIsolatedTaskDirectory({ companyId, issueId: openIssue.id, attemptId });
      const wsDir = path.join(attemptDir, "workspace");
      await fs.mkdir(wsDir, { recursive: true });
      await fs.writeFile(path.join(wsDir, "seed.txt"), "provisioning");
      await backdateTree(attemptDir, oldTime);

      // No execution_workspaces row exists yet; operation holds executionWorkspaceId = null and cwd inside attemptDir.
      await db.insert(workspaceOperations).values({
        companyId,
        executionWorkspaceId: null,
        heartbeatRunId: null,
        issueId: openIssue.id,
        phase: "worktree_prepare",
        cwd: wsDir,
        status: "running",
      });

      const res = await sweepIsolatedWorkspaceAttempts(db, {
        dryRun: false,
        now,
        orphanGraceMs: 10 * MINUTE_MS,
      });

      expect(res.removed).toBe(0);
      expect(res.skipped.workspace_operation).toBe(1);
      await expect(fs.stat(attemptDir)).resolves.toBeTruthy();
    });

    it("honors backup expiration enable and dry-run operator controls under disk pressure", () => {
      expect(resolvePressureHarnessBackupExpiration({
        backupExpirationEnabled: false,
        backupExpirationDryRun: false,
        watermarkDryRun: false,
        pressureMinIdleMs: 10 * MINUTE_MS,
        criticalPressure: true,
      })).toEqual({ enabled: false });

      expect(resolvePressureHarnessBackupExpiration({
        backupExpirationEnabled: true,
        backupExpirationDryRun: true,
        watermarkDryRun: false,
        pressureMinIdleMs: 10 * MINUTE_MS,
        criticalPressure: true,
      })).toEqual({ enabled: true, dryRun: true, closedForMs: 60_000 });

      expect(resolvePressureHarnessBackupExpiration({
        backupExpirationEnabled: true,
        backupExpirationDryRun: false,
        watermarkDryRun: true,
        pressureMinIdleMs: 10 * MINUTE_MS,
        criticalPressure: false,
      })).toEqual({ enabled: true, dryRun: true, closedForMs: 10 * MINUTE_MS });

      expect(resolvePressureHarnessBackupExpiration({
        backupExpirationEnabled: true,
        backupExpirationDryRun: false,
        watermarkDryRun: false,
        pressureMinIdleMs: 10 * MINUTE_MS,
        criticalPressure: false,
      })).toEqual({ enabled: true, dryRun: false, closedForMs: 10 * MINUTE_MS });
    });
  });
});
