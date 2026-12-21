import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { companies, projects, projectWorkspaces, issues, executionWorkspaces, agents, environments, environmentLeases, heartbeatRuns, issueRecoveryActions, nativeRunFinalizations, workspaceRuntimeServices, executionWorkspaceRestorePoints, createDb, applyPendingMigrations, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { markGitRestorePointExpired } from "../services/git-restore-point-storage.js";
import { GIT_RESTORE_POINT_EXPIRED_WARNING } from "../services/execution-workspaces.js";
import { getStorageService } from "../storage/index.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { resolveManagedProjectWorkspaceDir } from "../home-paths.js";
import { materializeManagedProjectWorkspace } from "../services/managed-repository-checkout.js";
import { materializeIsolatedRemoteWorkspaceSource } from "../services/isolated-remote-workspace-source.js";
import { realizeExecutionWorkspace, ensurePersistedExecutionWorkspaceAvailable } from "../services/workspace-runtime.js";
import { executionWorkspaceService } from "../services/execution-workspaces.js";
import { withExecutionWorkspaceLifecycleLock } from "../services/execution-workspace-lifecycle-lock.js";
import { IsolatedRepositorySourceBusy, withWorkspaceSweep, withWorkspaceSourceLocks, workspaceSourceLockWaiters } from "../services/workspace-source-lock.js";
import { prepareProjectRepositoryWorkspaces, mergeExecutionWorkspaceMetadataForPersistence } from "../services/heartbeat/workspaces.js";
import { describeGitExpirationFailure, expireReconstructableGitWorkspace } from "../services/git-workspace-expiration.js";
import { nestedWorktreeBranchPrefix, restoreNestedRepositoryWorktree, withNestedRepositoryBaseLock } from "../services/nested-repository-worktrees.js";
import * as activityLog from "../services/activity-log.js";
import { readGitCacheRestoration } from "../services/git-workspace-restoration.js";
import { assertReproducibleManagedCheckout, gitCacheExpirationLockLocations, readGitCacheExpiration } from "../services/git-workspace-restoration.js";

import {
  crashWithExpirationLocks,
  db,
  describeEmbeddedPostgres,
  exists,
  fixture,
  git,
  gitEnv,
  nestedFixture,
  root,
  useGitWorkspaceExpirationHarness,
} from "./helpers/git-workspace-expiration-harness.js";

describeEmbeddedPostgres("reconstructable Git expiration", () => {
  useGitWorkspaceExpirationHarness();

  it("expires through the lifecycle worker and restores the recorded commit after upstream advances", async () => {
    const f = await fixture();
    await fs.mkdir(path.join(f.cwd, "node_modules")); await fs.writeFile(path.join(f.cwd, "node_modules", "cache"), "regenerable");
    await fs.symlink("cache", path.join(f.cwd, "node_modules", "cache-link"));
    expect(await f.expire({ dryRun: true })).toMatchObject({ candidate: true, expired: false, reclaimedBytes: 0, skipReason: null });
    expect(await exists(f.cwd)).toBe(true); expect((await f.row()).metadata?.gitCacheRestoration).toBeUndefined();
    await f.advance();
    const outcome = await executionWorkspaceService(db, { gitCacheExpirationEnabled: true, gitBaseExpirationEnabled: true }).sweepTerminalWorkspaces();
    expect(outcome.archived).toBe(1);
    expect(await exists(f.cwd)).toBe(false); expect(await exists(f.baseCwd)).toBe(false);
    expect((await f.row()).metadata?.gitCacheRestoration).toMatchObject({ commit: f.commitA });
    expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
    expect(await fs.readFile(path.join(f.cwd, "marker.txt"), "utf8")).toBe("commit A\n");
    // The next heartbeat uses this runtime path before handing files to the agent.
    await ensurePersistedExecutionWorkspaceAvailable({ db, base: f.base,
      workspace: (await executionWorkspaceService(db).getStoredById(f.companyId, f.workspaceId))!,
      issue: { id: f.issueId, identifier: "GC-1", title: "Resumed task" },
      agent: { id: null, name: "Fixture", companyId: f.companyId }, skipHostProvision: true });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
    await fs.writeFile(path.join(f.cwd, "continued.txt"), "continued\n"); git(f.cwd, "add", "."); git(f.cwd, "commit", "-m", "Continued");
    const continued = git(f.cwd, "rev-parse", "HEAD");
    expect(await f.reopen()).toMatchObject({ ok: true, reopened: false });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(continued);
    expect((await f.row()).metadata?.gitCacheRestoration).toMatchObject({ commit: f.commitA, restoredAt: expect.any(String) });
    git(f.baseCwd, "worktree", "remove", f.cwd);
    await db.update(executionWorkspaces).set({ status: "archived" }).where(eq(executionWorkspaces.id, f.workspaceId));
    expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(continued);
  });

  it("expires a worktree after an ordinary fetch and restores its older recorded commit", async () => {
    const f = await fixture();
    await f.advance();
    git(f.cwd, "fetch", "origin", "main");
    expect(await f.expire()).toMatchObject({ expired: true, baseExpired: true });
    expect(await f.reopen()).toMatchObject({ ok: true });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
  });

  it("preserves the contents checkpoint through normal runtime metadata persistence", async () => {
    const f = await fixture();
    const settingsPath = path.join(f.cwd, ".claude/settings.local.json");
    await fs.mkdir(path.dirname(settingsPath));
    await fs.writeFile(settingsPath, "original settings\n");
    expect((await f.expire({ expireBase: false })).expired).toBe(true);
    const service = executionWorkspaceService(db);
    const stored = (await service.getStoredById(f.companyId, f.workspaceId))!;
    const input = { db, base: f.base, workspace: stored,
      issue: { id: f.issueId, identifier: "GC-1", title: "Resumed task" },
      agent: { id: null, name: "Fixture", companyId: f.companyId }, skipHostProvision: true };
    const restored = (await ensurePersistedExecutionWorkspaceAvailable(input))!;
    await service.update(f.workspaceId, { metadata: mergeExecutionWorkspaceMetadataForPersistence({
      existingMetadata: stored.metadata, source: restored.source, createdByRuntime: restored.branchCreatedByRuntime,
      strategyType: restored.strategy, configSnapshot: null, shouldReuseExisting: true,
      baseRef: restored.repoRef, baseRefSha: restored.baseRefSha,
    }) });
    expect((await f.row()).metadata?.gitCacheRestoration).toMatchObject({ contentsRestoredAt: expect.any(String) });
    await fs.writeFile(settingsPath, "later task settings\n");
    await ensurePersistedExecutionWorkspaceAvailable({ ...input, workspace: (await service.getStoredById(f.companyId, f.workspaceId))! });
    expect(await fs.readFile(settingsPath, "utf8")).toBe("later task settings\n");
  });

  it("remembers the exact contended project only until the end of a sweep", async () => {
    const f = await fixture(true);
    const project = { companyId: f.companyId, projectIds: [f.projectId!] };
    const acquired = async () => true;
    await withWorkspaceSweep(async () => {
      // Use an independent transaction to simulate a concurrent writer.
      await db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"managed_project_source:" + f.companyId + ":" + f.projectId}, 0))`);
        expect(await f.expire()).toMatchObject({ skipReason: "workspace_source_busy" });
      });
      await expect(withWorkspaceSourceLocks(db, project, acquired)).rejects.toThrow("workspace_source_busy");
      expect(await withWorkspaceSourceLocks(db, { companyId: f.companyId, issueIds: [f.issueId] }, acquired)).toBe(true);
    });
    expect(await withWorkspaceSourceLocks(db, project, acquired)).toBe(true);
  });

  it("blocks an active sibling owned by another issue but expires past a closed sibling", async () => {
    const f = await fixture();
    const [otherIssue] = await db.insert(issues).values({ companyId: f.companyId, title: "Other issue", status: "in_progress" }).returning();
    const id = randomUUID();
    await db.insert(executionWorkspaces).values({ ...await f.row(), id, sourceIssueId: otherIssue!.id });
    expect(await f.expire()).toMatchObject({ expired: false, consumerBlocker: "sibling_workspace" });
    await db.update(executionWorkspaces).set({ status: "archived", closedAt: new Date() }).where(eq(executionWorkspaces.id, id));
    expect(await f.expire()).toMatchObject({ expired: true });
  });

  it("archives an unbound idle or active duplicate of the terminal issue's current checkout", async () => {
    const f = await fixture();
    const idleId = randomUUID();
    const activeId = randomUUID();
    await db.insert(executionWorkspaces).values([
      { ...await f.row(), id: idleId, status: "idle" },
      { ...await f.row(), id: activeId, status: "active" },
    ]);
    expect(await f.expire()).toMatchObject({ expired: true });
    const rows = await db.select().from(executionWorkspaces).where(inArray(executionWorkspaces.id, [idleId, activeId]));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.status).toBe("archived");
      expect(row.cleanupReason).toBe("superseded_git_workspace_alias");
    }
  });

  it("retires an older unbound active duplicate when visited before the bound workspace and preserves disk until the bound row expires", async () => {
    const f = await fixture(true, true);
    const oldId = randomUUID();
    const olderAt = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await db.update(issues).set({ updatedAt: olderAt, completedAt: olderAt }).where(eq(issues.id, f.issueId));
    await db.update(executionWorkspaces).set({ updatedAt: olderAt, lastUsedAt: olderAt }).where(eq(executionWorkspaces.id, f.workspaceId));
    await db.insert(executionWorkspaces).values({
      ...await f.row(),
      id: oldId,
      status: "active",
      createdAt: olderAt,
      updatedAt: olderAt,
      lastUsedAt: olderAt,
    });
    const [oldRow] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, oldId));
    expect(await expireReconstructableGitWorkspace(db, oldRow!, {
      dryRun: false,
      expireBase: false,
      now: new Date(),
      idleCutoff: new Date(Date.now() - 10 * 60 * 1000),
    })).toMatchObject({ expired: false, skipReason: "superseded_alias_archived" });
    expect(await exists(f.cwd)).toBe(true);
    const [archivedOld] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, oldId));
    expect(archivedOld?.status).toBe("archived");
    expect(archivedOld?.cleanupReason).toBe("superseded_git_workspace_alias");
    expect(await f.expire({ expireBase: false, idleCutoff: new Date(Date.now() - 10 * 60 * 1000) })).toMatchObject({ expired: true });
    expect(await exists(f.cwd)).toBe(false);
  });

  it("retires an unbound active duplicate for an idle non-terminal issue when idleCutoff is satisfied", async () => {
    const f = await fixture(true, true);
    const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await db.update(issues).set({ status: "blocked", completedAt: null, updatedAt: staleAt }).where(eq(issues.id, f.issueId));
    await db.update(executionWorkspaces).set({ updatedAt: staleAt, lastUsedAt: staleAt }).where(eq(executionWorkspaces.id, f.workspaceId));
    const dupId = randomUUID();
    await db.insert(executionWorkspaces).values({ ...await f.row(), id: dupId, status: "active" });
    expect(await f.expire({ expireBase: false, idleCutoff: new Date(Date.now() - 10 * 60 * 1000) })).toMatchObject({ expired: true });
    const [dup] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, dupId));
    expect(dup?.status).toBe("archived");
    expect(dup?.cleanupReason).toBe("superseded_git_workspace_alias");
  });

  it("retires superseded unbound aliases with null providerRef, moved source issue, or unrelated open child issue", async () => {
    // 1. Same-issue duplicate with providerRef=null + unrelated open child issue in the terminal tree.
    const f = await fixture(true, true);
    await db.insert(issues).values({ companyId: f.companyId, parentId: f.issueId, title: "Unrelated open child", status: "in_progress" });
    const nullRefDupId = randomUUID();
    await db.insert(executionWorkspaces).values({ ...await f.row(), id: nullRefDupId, providerRef: null, branchName: "stale-branch", status: "active" });
    // 2. Cross-issue unbound alias whose own source issue already moved to a different bound workspace.
    const [otherIssue] = await db.insert(issues).values({ companyId: f.companyId, title: "Moved issue", status: "done", completedAt: new Date() }).returning();
    const otherBoundId = randomUUID();
    const crossAliasId = randomUUID();
    await db.insert(executionWorkspaces).values([
      { ...await f.row(), id: otherBoundId, sourceIssueId: otherIssue!.id, cwd: path.join(path.dirname(f.cwd), "moved-other"), providerRef: null, status: "active" },
      { ...await f.row(), id: crossAliasId, sourceIssueId: otherIssue!.id, status: "active" },
    ]);
    await db.update(issues).set({ executionWorkspaceId: otherBoundId }).where(eq(issues.id, otherIssue!.id));

    expect(await f.expire({ expireBase: false })).toMatchObject({ expired: true });
    const archived = await db.select().from(executionWorkspaces).where(inArray(executionWorkspaces.id, [nullRefDupId, crossAliasId]));
    expect(archived).toHaveLength(2);
    for (const row of archived) {
      expect(row.status).toBe("archived");
      expect(row.cleanupReason).toBe("superseded_git_workspace_alias");
    }
  });

  it("self-archives an unbound superseded alias even when its source issue's bound row moved to a different cwd, leaving the sibling to expire disk", async () => {
    const f = await fixture(true, true);
    const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await db.update(issues).set({ updatedAt: staleAt, completedAt: staleAt }).where(eq(issues.id, f.issueId));
    await db.update(executionWorkspaces).set({ updatedAt: staleAt, lastUsedAt: staleAt }).where(eq(executionWorkspaces.id, f.workspaceId));
    const [movedIssue] = await db.insert(issues).values({
      companyId: f.companyId, title: "Moved issue", status: "done", completedAt: staleAt, updatedAt: staleAt,
    }).returning();
    const movedBoundId = randomUUID();
    const orphanAliasId = randomUUID();
    await db.insert(executionWorkspaces).values([
      { ...await f.row(), id: movedBoundId, sourceIssueId: movedIssue!.id, cwd: path.join(path.dirname(f.cwd), "elsewhere"), providerRef: null, status: "archived", closedAt: staleAt },
      { ...await f.row(), id: orphanAliasId, sourceIssueId: movedIssue!.id, status: "active", updatedAt: staleAt, lastUsedAt: staleAt },
    ]);
    await db.update(issues).set({ executionWorkspaceId: movedBoundId }).where(eq(issues.id, movedIssue!.id));

    const [orphanRow] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, orphanAliasId));
    expect(await expireReconstructableGitWorkspace(db, orphanRow!, {
      dryRun: false, expireBase: false, now: new Date(), idleCutoff: new Date(Date.now() - 10 * 60 * 1000),
    })).toMatchObject({ expired: false, skipReason: "superseded_alias_archived" });
    expect(await exists(f.cwd)).toBe(true);
    expect(await f.expire({ expireBase: false, idleCutoff: new Date(Date.now() - 10 * 60 * 1000) })).toMatchObject({ expired: true });
    expect(await exists(f.cwd)).toBe(false);
  });

  it("expires and reopens a managed .paperclip/worktrees checkout with createdByRuntime=false without deleting its branch", async () => {
    const f = await fixture(true, true);
    const row = await f.row();
    await db.update(executionWorkspaces).set({
      metadata: { ...row.metadata, createdByRuntime: false, gitBranchOwnershipVersion: 1 },
    }).where(eq(executionWorkspaces.id, f.workspaceId));
    expect(await f.expire({ expireBase: false })).toMatchObject({ expired: true });
    expect(await exists(f.cwd)).toBe(false);
    expect(git(f.baseCwd, "rev-parse", "refs/heads/fixture-task")).toBe(f.commitA);
    expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
    expect((await f.row()).metadata?.createdByRuntime).toBe(false);
    // Even if the managed base checkout is absent and re-cloned fresh, reopening still restores the saved commit without claiming branch ownership.
    const reopenedRow = await f.row();
    const { reopenPendingConsumption: _consumed, ...consumedMetadata } = (reopenedRow.metadata ?? {}) as Record<string, unknown>;
    await db.update(executionWorkspaces).set({ metadata: consumedMetadata }).where(eq(executionWorkspaces.id, f.workspaceId));
    expect(await f.expire({ expireBase: false })).toMatchObject({ expired: true });
    await fs.rm(f.baseCwd, { recursive: true, force: true });
    expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
    expect((await f.row()).metadata?.createdByRuntime).toBe(false);
  });

  it("still rejects unproven ownership for external createdByRuntime=false worktrees, isolated_remote createdByRuntime=false, and unversioned rows", async () => {
    const managedOutside = await fixture(true, false);
    const managedRow = await managedOutside.row();
    await db.update(executionWorkspaces).set({
      metadata: { ...managedRow.metadata, createdByRuntime: false, gitBranchOwnershipVersion: 1 },
    }).where(eq(executionWorkspaces.id, managedOutside.workspaceId));
    expect(await managedOutside.expire({ expireBase: false })).toMatchObject({
      expired: false, skipReason: "unproven_workspace_ownership",
    });

    const isolatedPrivate = await fixture(false, true);
    const isolatedRow = await isolatedPrivate.row();
    await db.update(executionWorkspaces).set({
      metadata: { ...isolatedRow.metadata, createdByRuntime: false, gitBranchOwnershipVersion: 1 },
    }).where(eq(executionWorkspaces.id, isolatedPrivate.workspaceId));
    expect(await isolatedPrivate.expire({ expireBase: false })).toMatchObject({
      expired: false, skipReason: "unproven_workspace_ownership",
    });

    const unversioned = await fixture(true, true);
    const unversionedRow = await unversioned.row();
    const { gitBranchOwnershipVersion: _v, ...legacyMetadata } = (unversionedRow.metadata ?? {}) as Record<string, unknown>;
    await db.update(executionWorkspaces).set({ metadata: legacyMetadata }).where(eq(executionWorkspaces.id, unversioned.workspaceId));
    expect(await unversioned.expire({ expireBase: false })).toMatchObject({
      expired: false, skipReason: "unproven_workspace_ownership",
    });
  });

  it("classifies a managed worktree directory missing its .git file as not_linked_worktree instead of ENOENT inspection_failed", async () => {
    const f = await fixture(true, true);
    await fs.rm(path.join(f.cwd, ".git"));
    const result = await f.expire({ expireBase: false });
    expect(result).toMatchObject({ expired: false, skipReason: "not_linked_worktree" });
    expect(result.failure).toBeUndefined();
  });


  it("restores expired managed nested contents under the runtime-control source fence", async () => {
    const f = await nestedFixture(true, false);
    expect(await f.expire({ expireBase: false })).toMatchObject({ expired: true, baseExpired: false });
    const workspace = await f.row();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    const sourceOwner = withWorkspaceSourceLocks(db, { companyId: f.companyId, projectIds: [f.projectId!] }, async () => {
      entered(); await pending;
    });
    await started;
    const restore = withExecutionWorkspaceLifecycleLock(db, f.workspaceId, () =>
      ensurePersistedExecutionWorkspaceAvailable({ db, base: f.base, workspace,
        issue: { id: f.issueId, identifier: "GC-1", title: "Runtime restore" },
        agent: { id: null, name: "Fixture", companyId: f.companyId }, skipHostProvision: true,
        prepareRestoredLocalSource: async sourceCwd => {
          const identity = await fs.realpath(sourceCwd);
          return async () => { expect(await fs.realpath(sourceCwd)).toBe(identity); };
        } })).then(value => ({ value }), error => ({ error }));
    let restored: Awaited<typeof restore> | undefined;
    try {
      await vi.waitFor(async () => {
        const rows = await db.execute(sql`select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event='advisory'`);
        // Same-process waiters queue on the in-process gate (APP-1500).
        expect(Number(rows[0].n) + workspaceSourceLockWaiters(db)).toBeGreaterThan(0);
      });
      expect(await exists(f.cwd)).toBe(false);
    } finally { release(); await sourceOwner; restored = await restore; }
    expect(restored).not.toHaveProperty("error");
    expect(restored && "value" in restored ? restored.value?.cwd : null).toBe(f.cwd);
    expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
    expect(await fs.readFile(f.nestedSettingsPath)).toEqual(f.settings);
    expect((await fs.stat(f.nestedSettingsPath)).mode & 0o777).toBe(0o640);
  });

  it("retains a distinct private Git cache before the actual reopen lifecycle", async () => {
    const f = await fixture(), sourceIssueId = randomUUID();
    await db.insert(issues).values({ id: sourceIssueId, companyId: f.companyId, title: "Reopen consumer" });
    const metadata = { ...(await f.row()).metadata };
    delete metadata.isolatedRemoteSource;
    await db.update(executionWorkspaces).set({ sourceIssueId, metadata }).where(eq(executionWorkspaces.id, f.workspaceId));
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    const owner = withWorkspaceSourceLocks(db, { companyId: f.companyId, issueIds: [f.issueId] }, async () => {
      entered(); await pending;
    });
    await started;
    try {
      await expect(f.reopen()).rejects.toBeInstanceOf(IsolatedRepositorySourceBusy);
      const key = `execution_workspace_lifecycle:${f.workspaceId}`;
      const locks = await db.execute(sql`select count(*)::int n from pg_locks where locktype='advisory' and granted
        and classid=((hashtextextended(${key},0)>>32)&4294967295)::oid and objid=(hashtextextended(${key},0)&4294967295)::oid`);
      expect(locks[0].n).toBe(0);
    } finally { release(); await owner; }
    expect(await f.reopen()).toMatchObject({ ok: true, reopened: false });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
  });

  it("takes the project fence before the lifecycle lock during an actual nested reopen", async () => {
    const f = await nestedFixture(true, true);
    expect(await f.expire({ expireBase: false })).toMatchObject({ expired: true, baseExpired: false });
    await fs.rm(f.sharedBase, { recursive: true });
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    const owner = withWorkspaceSourceLocks(db, { companyId: f.companyId, projectIds: [f.projectId!] }, async () => {
      entered(); await pending;
    });
    await started;
    const reopen = f.reopen().then(value => ({ value }), error => ({ error }));
    let result: Awaited<typeof reopen> | undefined;
    try {
      await vi.waitFor(async () => {
        const waiting = await db.execute(sql`select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event='advisory'`);
        // Same-process waiters queue on the in-process gate (APP-1500).
        expect(Number(waiting[0].n) + workspaceSourceLockWaiters(db)).toBeGreaterThan(0);
      }, { timeout: 5000 });
      const key = `execution_workspace_lifecycle:${f.workspaceId}`;
      const granted = await db.execute(sql`select count(*)::int n from pg_locks where locktype='advisory' and granted
        and classid=((hashtextextended(${key},0)>>32)&4294967295)::oid and objid=(hashtextextended(${key},0)&4294967295)::oid`);
      expect(granted[0].n).toBe(0);
      expect(await exists(f.cwd)).toBe(false);
    } finally { release(); await owner; result = await reopen; }
    expect(result).toMatchObject({ value: { ok: true, reopened: true } });
    expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
    expect(await fs.readFile(f.nestedSettingsPath)).toEqual(f.settings);
    expect((await fs.stat(f.nestedSettingsPath)).mode & 0o777).toBe(0o640);
  });

  it("expires a nested workspace and its unused private base with the generated ignore entry", async () => {
    const f = await nestedFixture(false);
    await f.advance();
    await fs.writeFile(path.join(f.nestedSource, "nested.txt"), "nested B\n");
    git(f.nestedSource, "add", "."); git(f.nestedSource, "commit", "-m", "Nested B");
    git(f.nestedSource, "push", f.nestedRemote, "main");
    const result = await f.expire();
    expect(result).toMatchObject({ expired: true, baseExpired: true, skipReason: null });
    expect(result.reclaimedBytes).toBeGreaterThan(0);
    expect(await exists(f.cwd)).toBe(false);
    expect(await exists(f.baseCwd)).toBe(false);
    expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
    expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
    expect(await fs.readFile(f.settingsPath)).toEqual(f.settings);
    expect((await fs.stat(f.settingsPath)).mode & 0o777).toBe(0o600);
    expect(await fs.readFile(f.nestedSettingsPath)).toEqual(f.settings);
    expect((await fs.stat(f.nestedSettingsPath)).mode & 0o777).toBe(0o640);
    await fs.writeFile(path.join(f.nested.cwd, "continued.txt"), "continued after base restoration\n");
    git(f.nested.cwd, "add", "."); git(f.nested.cwd, "commit", "-m", "Continued after base restoration");
    expect(git(f.nested.cwd, "rev-parse", "HEAD")).not.toBe(f.nestedA);
  });

  describe("restore points for nested checkouts", () => {
    const restorePoint = () => ({ storage: getStorageService(), notBefore: new Date(Date.now() - 24 * 3_600_000), keyDurable: true });
    const ledger = (workspaceId: string) => db.select().from(executionWorkspaceRestorePoints)
      .where(eq(executionWorkspaceRestorePoints.executionWorkspaceId, workspaceId));
    async function unpushedNestedWork(nestedCwd: string) {
      await fs.writeFile(path.join(nestedCwd, "nested.txt"), "nested B (unpushed)\n");
      git(nestedCwd, "commit", "-am", "Nested B unpushed");
      const unpushed = git(nestedCwd, "rev-parse", "HEAD");
      await fs.writeFile(path.join(nestedCwd, "draft.md"), "nested untracked work\n");
      return unpushed;
    }

    it("expires a workspace whose nested checkout has unsaved work and restores the checkout exactly", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await nestedFixture(false);
      const unpushed = await unpushedNestedWork(f.nested.cwd);
      expect(await f.expire({ expireBase: false })).toMatchObject({ expired: false, skipReason: "dirty_or_untracked_files" });
      const result = await f.expire({ expireBase: false, restorePoint: restorePoint() });
      expect(result).toMatchObject({ expired: true, restorePoint: true, skipReason: null });
      const recipe = (await f.row()).metadata?.gitCacheRestoration as Record<string, any>;
      expect(recipe.schema).toBe("paperclip.git-cache-restoration.v2");
      expect(recipe.restorePoint).toBeUndefined();
      expect(recipe.contents.checkouts[0].restorePoint).toMatchObject({ head: unpushed, headOnRemote: false });
      expect(await ledger(f.workspaceId)).toMatchObject([{ status: "active", checkoutName: recipe.contents.checkouts[0].name }]);
      expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
      expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(unpushed);
      expect(await fs.readFile(path.join(f.nested.cwd, "draft.md"), "utf8")).toBe("nested untracked work\n");
      expect(await fs.readFile(f.nestedSettingsPath)).toEqual(f.settings);
      vi.unstubAllEnvs();
    });

    it("reopens with a fresh workspace and a warning when a nested checkout's restore point expired", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await nestedFixture(false);
      await unpushedNestedWork(f.nested.cwd);
      expect(await f.expire({ expireBase: false, restorePoint: restorePoint() })).toMatchObject({ expired: true, restorePoint: true });
      const [row] = await ledger(f.workspaceId);
      await markGitRestorePointExpired(db, row!);
      const recipe = (await f.row()).metadata?.gitCacheRestoration as Record<string, any>;
      expect(recipe.contents.checkouts[0].restorePoint.expiredAt).toEqual(expect.any(String));
      await fs.rm(f.nested.cwd, { recursive: true, force: true });
      expect(await f.reopen()).toMatchObject({ ok: true, reopened: true, warning: GIT_RESTORE_POINT_EXPIRED_WARNING });
      expect(await exists(f.cwd)).toBe(true);
      expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
      expect(await exists(path.join(f.nested.cwd, "draft.md"))).toBe(false);
      expect((await f.row()).metadata?.gitCacheRestoration).toBeUndefined();
      vi.unstubAllEnvs();
    });

    it("expires and restores a nested checkout that only has an unpushed commit", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await nestedFixture(false);
      await fs.writeFile(path.join(f.nested.cwd, "nested.txt"), "nested B (unpushed)\n");
      git(f.nested.cwd, "commit", "-am", "Nested B unpushed");
      const unpushed = git(f.nested.cwd, "rev-parse", "HEAD");
      expect(await exists(path.join(f.nested.cwd, ".git", "COMMIT_EDITMSG"))).toBe(true);
      expect(await f.expire({ expireBase: false })).toMatchObject({ expired: false, skipReason: "unpushed_managed_checkout" });
      expect(await f.expire({ expireBase: false, restorePoint: restorePoint() })).toMatchObject({ expired: true, restorePoint: true, skipReason: null });
      expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
      expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(unpushed);
      vi.unstubAllEnvs();
    });

    it("keeps a workspace whose nested checkout holds unpushed history only in another branch's reflog", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await nestedFixture(false);
      const tree = git(f.nested.cwd, "rev-parse", "HEAD^{tree}");
      const orphan = execFileSync("git", ["commit-tree", tree, "-p", "HEAD", "-m", "Only in a reflog"],
        { cwd: f.nested.cwd, env: gitEnv, encoding: "utf8" }).trim();
      git(f.nested.cwd, "update-ref", "--create-reflog", "refs/heads/side", orphan);
      git(f.nested.cwd, "update-ref", "refs/heads/side", f.nestedA);
      await fs.writeFile(path.join(f.nested.cwd, "draft.md"), "untracked\n");
      expect(await f.expire({ expireBase: false, restorePoint: restorePoint() }))
        .toMatchObject({ expired: false, skipReason: "unpushed_managed_checkout_branches" });
      expect(await exists(f.cwd)).toBe(true);
      vi.unstubAllEnvs();
    });

    it("rolls back when new history appears after capture without changing files", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await nestedFixture(false);
      await unpushedNestedWork(f.nested.cwd);
      const result = await f.expire({ expireBase: false, restorePoint: restorePoint(), beforeDelete: async () => {
        git(f.nested.cwd, "commit", "--allow-empty", "-q", "-m", "Made after capture");
        git(f.nested.cwd, "reset", "-q", "--soft", "HEAD~1");
      } });
      expect(result).toMatchObject({ expired: false, skipReason: "restore_point_contents_changed" });
      expect(await exists(f.cwd)).toBe(true);
      vi.unstubAllEnvs();
    });

    it("rolls back when the main worktree gains history after capture without changing files", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await nestedFixture(false);
      await fs.writeFile(path.join(f.cwd, "draft.md"), "untracked main work\n");
      const result = await f.expire({ expireBase: false, restorePoint: restorePoint(), beforeDelete: async () => {
        git(f.cwd, "commit", "--allow-empty", "-q", "-m", "Made after capture");
        git(f.cwd, "reset", "-q", "--soft", "HEAD~1");
      } });
      expect(result).toMatchObject({ expired: false, skipReason: "restore_point_contents_changed" });
      expect(await exists(f.cwd)).toBe(true);
      vi.unstubAllEnvs();
    });

    it.each([
      ["a named pipe", async (file: string) => { execFileSync("mkfifo", [file]); }],
      ["an oversized file", async (file: string) => { await fs.writeFile(file, "x".repeat(65 * 1024)); }],
      ["a symlink", async (file: string) => { await fs.symlink("/dev/zero", file); }],
    ])("keeps a workspace whose nested COMMIT_EDITMSG is %s without reading it unsafely", async (_name, plant) => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await nestedFixture(false);
      await unpushedNestedWork(f.nested.cwd);
      const file = path.join(f.nested.cwd, ".git", "COMMIT_EDITMSG");
      await fs.rm(file, { force: true });
      await plant(file);
      expect(await f.expire({ expireBase: false, restorePoint: restorePoint() }))
        .toMatchObject({ expired: false, skipReason: "unsupported_commit_message" });
      expect(await exists(f.cwd)).toBe(true);
      vi.unstubAllEnvs();
    });

    async function staleRemoteTrackingRef(f: Awaited<ReturnType<typeof nestedFixture>>) {
      git(f.nestedSource, "checkout", "-q", "-b", "squashed-away");
      await fs.writeFile(path.join(f.nestedSource, "feature.txt"), "merged by squash, then deleted\n");
      git(f.nestedSource, "add", "."); git(f.nestedSource, "commit", "-m", "Feature");
      const feature = git(f.nestedSource, "rev-parse", "HEAD");
      git(f.nestedSource, "push", "-q", f.nestedRemote, "squashed-away");
      git(f.nestedSource, "checkout", "-q", "main");
      git(f.nested.cwd, "fetch", "-q", "origin", "+refs/heads/squashed-away:refs/remotes/origin/squashed-away");
      git(f.nestedRemote, "branch", "-D", "squashed-away");
      git(f.nestedRemote, "reflog", "expire", "--expire=now", "--all");
      git(f.nestedRemote, "gc", "-q", "--prune=now");
      expect(() => git(f.nestedRemote, "cat-file", "-e", `${feature}^{commit}`)).toThrow();
      return feature;
    }

    it("saves a clean nested checkout's stale remote-tracking commits in its restore point", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await nestedFixture(false);
      const feature = await staleRemoteTrackingRef(f);
      expect(await f.expire({ expireBase: false })).toMatchObject({ expired: false, skipReason: "unpushed_managed_checkout" });
      expect(await f.expire({ expireBase: false, restorePoint: restorePoint() })).toMatchObject({ expired: true, restorePoint: true, skipReason: null });
      const recipe = (await f.row()).metadata?.gitCacheRestoration as Record<string, any>;
      expect(recipe.contents.checkouts[0].restorePoint).toMatchObject({ head: f.nestedA, headOnRemote: true, worktree: null });
      expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
      expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
      expect(git(f.nested.cwd, "cat-file", "-t", feature)).toBe("commit");
      vi.unstubAllEnvs();
    });

    it("rolls back when a nested checkout's remote-tracking refs change after capture", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await nestedFixture(false);
      await staleRemoteTrackingRef(f);
      const result = await f.expire({ expireBase: false, restorePoint: restorePoint(), beforeDelete: async () => {
        const later = execFileSync("git", ["commit-tree", git(f.nested.cwd, "rev-parse", "HEAD^{tree}"), "-p", "HEAD", "-m", "Fetched after capture"],
          { cwd: f.nested.cwd, env: gitEnv, encoding: "utf8" }).trim();
        git(f.nested.cwd, "update-ref", "refs/remotes/origin/fetched-later", later);
      } });
      expect(result).toMatchObject({ expired: false, skipReason: "restore_point_contents_changed" });
      expect(await exists(f.cwd)).toBe(true);
      vi.unstubAllEnvs();
    });

    it("rolls back when only a nested checkout's remote-tracking reflog changes after capture", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await nestedFixture(false);
      await staleRemoteTrackingRef(f);
      const result = await f.expire({ expireBase: false, restorePoint: restorePoint(), beforeDelete: async () => {
        const tip = git(f.nested.cwd, "rev-parse", "refs/remotes/origin/squashed-away");
        git(f.nested.cwd, "update-ref", "-m", "moved", "--create-reflog", "refs/remotes/origin/squashed-away", f.nestedA);
        git(f.nested.cwd, "update-ref", "-m", "moved back", "refs/remotes/origin/squashed-away", tip);
      } });
      expect(result).toMatchObject({ expired: false, skipReason: "restore_point_contents_changed" });
      vi.unstubAllEnvs();
    });

    it("counts distinct reflog commits, not repeated entries, against the tip budget", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await nestedFixture(false);
      await unpushedNestedWork(f.nested.cwd);
      const head = git(f.nested.cwd, "rev-parse", "HEAD");
      const log = path.join(f.nested.cwd, ".git", "logs", "refs", "heads", "main");
      const entry = `${head} ${head} Fixture <fixture@example.test> 1700000000 +0000\treset: moving to HEAD\n`;
      await fs.appendFile(log, entry.repeat(6_000));
      expect(await f.expire({ expireBase: false, restorePoint: restorePoint() })).toMatchObject({ expired: true, restorePoint: true, skipReason: null });
      vi.unstubAllEnvs();
    });

    it("expires despite a stale pending restore point left by an earlier attempt", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await nestedFixture(false);
      await unpushedNestedWork(f.nested.cwd);
      const generation = Number((await f.row()).metadata?.lifecycleGeneration ?? 0) + 1;
      const base = { companyId: f.companyId, executionWorkspaceId: f.workspaceId, sourceIssueId: f.issueId, generation,
        sha256: "0".repeat(64), byteSize: 1 };
      const [stale] = await db.insert(executionWorkspaceRestorePoints).values([
        { ...base, checkoutName: path.basename(f.nested.cwd), objectKey: `stale/${randomUUID()}.pcrp`, status: "pending" },
        { ...base, checkoutName: "", objectKey: `stale/${randomUUID()}.pcrp`, status: "superseded" },
      ]).returning();
      expect(await f.expire({ expireBase: false, restorePoint: restorePoint() })).toMatchObject({ expired: true, restorePoint: true, skipReason: null });
      const rows = await ledger(f.workspaceId);
      expect(rows.find(row => row.id === stale!.id)).toMatchObject({ status: "superseded" });
      expect(rows.filter(row => row.status === "active").map(row => row.checkoutName)).toEqual([path.basename(f.nested.cwd)]);
      vi.unstubAllEnvs();
    });

    it("keeps a workspace whose nested checkout has unpushed work on another branch", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await nestedFixture(false);
      git(f.nested.cwd, "checkout", "-q", "-b", "side");
      await fs.writeFile(path.join(f.nested.cwd, "side.txt"), "side branch work\n");
      git(f.nested.cwd, "add", "side.txt"); git(f.nested.cwd, "commit", "-q", "-m", "Side work");
      git(f.nested.cwd, "checkout", "-q", "main");
      await fs.writeFile(path.join(f.nested.cwd, "draft.md"), "untracked\n");
      expect(await f.expire({ expireBase: false, restorePoint: restorePoint() }))
        .toMatchObject({ expired: false, skipReason: "unpushed_managed_checkout_branches" });
      expect(await exists(f.cwd)).toBe(true);
      expect(await ledger(f.workspaceId)).toEqual([]);
      vi.unstubAllEnvs();
    });

    it("keeps the workspace and drops every restore point when a nested checkout changes after capture", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await nestedFixture(false);
      await unpushedNestedWork(f.nested.cwd);
      const result = await f.expire({ expireBase: false, restorePoint: restorePoint(),
        beforeDelete: async () => { await fs.writeFile(path.join(f.nested.cwd, "draft.md"), "changed after capture\n"); } });
      expect(result).toMatchObject({ expired: false, skipReason: "restore_point_contents_changed" });
      expect(await fs.readFile(path.join(f.nested.cwd, "draft.md"), "utf8")).toBe("changed after capture\n");
      const recipe = (await f.row()).metadata?.gitCacheRestoration as Record<string, any>;
      expect(recipe.schema).toBe("paperclip.git-cache-restoration.v1");
      expect(recipe.contents.checkouts[0].restorePoint).toBeUndefined();
      expect(await ledger(f.workspaceId)).toMatchObject([{ status: "superseded" }]);
      vi.unstubAllEnvs();
    });

    it("falls back to a reduced restore point without ignored files for terminal issues under pressure", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await fixture();
      await fs.writeFile(path.join(f.cwd, "marker.txt"), "dirty tracked edit\n");
      await fs.writeFile(path.join(f.cwd, "untracked-note.txt"), "keep untracked\n");
      await fs.mkdir(path.join(f.cwd, "private-notes"), { recursive: true });
      await fs.writeFile(path.join(f.cwd, "private-notes", "huge.bin"), "x".repeat(4096));

      const limits = { maxFileBytes: 512, maxTotalBytes: 1024 };
      // Without dropIgnoredOnTooLarge, expiration skips with restore_point_too_large.
      expect(await f.expire({ expireBase: false, restorePoint: { ...restorePoint(), limits } }))
        .toMatchObject({ expired: false, restorePoint: true, skipReason: "restore_point_too_large" });
      expect(await exists(f.cwd)).toBe(true);

      // With dropIgnoredOnTooLarge on a terminal (done) issue, ignored files are dropped and tracked/untracked work is preserved.
      const reduced = await f.expire({
        expireBase: false,
        restorePoint: { ...restorePoint(), limits, dropIgnoredOnTooLarge: true },
      });
      expect(reduced).toMatchObject({
        expired: true,
        restorePoint: true,
        restorePointReduced: true,
        droppedIgnoredBytes: 4096,
        skipReason: null,
      });
      expect(await exists(f.cwd)).toBe(false);

      expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
      expect(await fs.readFile(path.join(f.cwd, "marker.txt"), "utf8")).toBe("dirty tracked edit\n");
      expect(await fs.readFile(path.join(f.cwd, "untracked-note.txt"), "utf8")).toBe("keep untracked\n");
      expect(await exists(path.join(f.cwd, "private-notes", "huge.bin"))).toBe(false);
      vi.unstubAllEnvs();
    });

    it("evicts a clean terminal workspace with only oversized ignored files when dropIgnoredOnTooLarge is set", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const f = await fixture();
      await fs.mkdir(path.join(f.cwd, "private-notes"), { recursive: true });
      await fs.writeFile(path.join(f.cwd, "private-notes", "huge.bin"), "y".repeat(4096));

      const limits = { maxFileBytes: 512, maxTotalBytes: 1024 };
      const reduced = await f.expire({
        expireBase: false,
        restorePoint: { ...restorePoint(), limits, dropIgnoredOnTooLarge: true },
      });
      expect(reduced).toMatchObject({
        expired: true,
        restorePoint: true,
        restorePointReduced: true,
        droppedIgnoredBytes: 4096,
        skipReason: null,
      });
      expect(await exists(f.cwd)).toBe(false);
      expect(await ledger(f.workspaceId)).toEqual([]);

      expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
      expect(await fs.readFile(path.join(f.cwd, "marker.txt"), "utf8")).toBe("commit A\n");
      expect(await exists(path.join(f.cwd, "private-notes", "huge.bin"))).toBe(false);
      vi.unstubAllEnvs();
    });

    it("never drops ignored files for non-terminal issues or oversized tracked/untracked files", async () => {
      vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "31".repeat(32));
      const limits = { maxFileBytes: 512, maxTotalBytes: 1024 };

      // Non-terminal (blocked) issue with oversized ignored file must keep skipping even if dropIgnoredOnTooLarge is passed.
      const blocked = await fixture();
      const staleAt = new Date(Date.now() - 48 * 3_600_000);
      await db.update(issues).set({ status: "blocked", updatedAt: staleAt }).where(eq(issues.id, blocked.issueId));
      await db.update(executionWorkspaces).set({ updatedAt: staleAt, lastUsedAt: staleAt }).where(eq(executionWorkspaces.id, blocked.workspaceId));
      await fs.mkdir(path.join(blocked.cwd, "private-notes"), { recursive: true });
      await fs.writeFile(path.join(blocked.cwd, "private-notes", "huge.bin"), "z".repeat(4096));
      const blockedResult = await blocked.expire({
        expireBase: false,
        idleCutoff: new Date(Date.now() - 60_000),
        restorePoint: { ...restorePoint(), limits, dropIgnoredOnTooLarge: true },
      });
      expect(blockedResult).toMatchObject({ expired: false, restorePoint: true, skipReason: "restore_point_too_large" });
      expect(blockedResult.restorePointReduced).toBeUndefined();
      expect(await exists(blocked.cwd)).toBe(true);

      // Terminal (done) issue with oversized untracked file must keep skipping even when ignored files also exist.
      const terminal = await fixture();
      await fs.writeFile(path.join(terminal.cwd, "huge-untracked.bin"), "u".repeat(4096));
      await fs.mkdir(path.join(terminal.cwd, "private-notes"), { recursive: true });
      await fs.writeFile(path.join(terminal.cwd, "private-notes", "note.txt"), "small ignored\n");
      const terminalResult = await terminal.expire({
        expireBase: false,
        restorePoint: { ...restorePoint(), limits, dropIgnoredOnTooLarge: true },
      });
      expect(terminalResult).toMatchObject({ expired: false, restorePoint: true, skipReason: "restore_point_too_large" });
      expect(terminalResult.restorePointReduced).toBeUndefined();
      expect(await exists(terminal.cwd)).toBe(true);
      vi.unstubAllEnvs();
    });
  });

  it("retains custom base ignore patterns after expiring the nested workspace", async () => {
    const f = await nestedFixture(false);
    const exclude = path.join(f.baseCwd, ".git", "info", "exclude");
    await fs.appendFile(exclude, "private-output/\n");
    const original = await fs.readFile(exclude);
    expect(await f.expire()).toMatchObject({ expired: true, baseExpired: false, skipReason: "custom_git_metadata" });
    expect(await exists(f.cwd)).toBe(false);
    expect(await exists(f.baseCwd)).toBe(true);
    expect(await fs.readFile(exclude)).toEqual(original);
  });


  it("recovers expiration-owned main and nested locks after process exit before retrying cleanup", async () => {
    const f = await nestedFixture();
    const locations = await crashWithExpirationLocks(f);
    for (const location of locations) expect(await exists(path.join(location.root, location.relativePath))).toBe(true);
    expect(await f.expire()).toMatchObject({ expired: true });
    expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
    expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
    expect(await fs.readFile(f.nestedSettingsPath)).toEqual(f.settings);
  });

  it("ordinary reopening recovers process-abandoned main and nested locks", async () => {
    const f = await nestedFixture();
    const locations = await crashWithExpirationLocks(f);
    expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
    for (const location of locations) expect(await exists(path.join(location.root, location.relativePath))).toBe(false);
    await fs.writeFile(path.join(f.nested.cwd, "continued.txt"), "continued after crash\n");
    git(f.nested.cwd, "add", "."); git(f.nested.cwd, "commit", "-m", "Continued after crash");
    expect(git(f.nested.cwd, "rev-parse", "HEAD")).not.toBe(f.nestedA);
    expect(await fs.readFile(f.settingsPath)).toEqual(f.settings);
  });

  it("recovers an unpublished lock temporary file and a surviving branch lock after rename", async () => {
    const f = await nestedFixture();
    const locations = await crashWithExpirationLocks(f, true);
    for (const location of locations) expect(await exists(path.join(location.root, location.relativePath))).toBe(false);
    expect(await f.reopen()).toMatchObject({ ok: true });
    const firstAdmin = path.dirname(path.join(locations[0]!.root, locations[0]!.relativePath));
    expect((await fs.readdir(firstAdmin)).filter(name => name.startsWith(".paperclip-expiration-"))).toEqual([]);

    const g = await nestedFixture();
    const remaining = await crashWithExpirationLocks(g);
    const state = readGitCacheExpiration(await g.row())!;
    await fs.rename(g.cwd, state.worktreeTrash);
    expect(await g.reopen()).toMatchObject({ ok: true });
    for (const location of remaining) expect(await exists(path.join(location.root, location.relativePath))).toBe(false);
    expect(git(g.cwd, "rev-parse", "HEAD")).toBe(g.commitA);
    expect(git(g.nested.cwd, "rev-parse", "HEAD")).toBe(g.nestedA);
  });

  it("retains lock ownership when rollback is interrupted before releasing native locks", async () => {
    const f = await nestedFixture();
    const unlink = fs.unlink.bind(fs);
    const failure = vi.spyOn(fs, "unlink").mockImplementation(async target => {
      if (path.basename(String(target)) === "HEAD.lock") throw new Error("lock_release_failed");
      return unlink(target);
    });
    expect(await f.expire({ beforeDelete: async () => { await fs.writeFile(f.settingsPath, "changed during expiration\n"); } }))
      .toMatchObject({ expired: false, skipReason: "lock_release_failed" });
    expect((await f.row()).status).toBe("archived");
    expect(readGitCacheExpiration(await f.row())?.lockToken).toMatch(/^[a-f0-9]{64}$/);
    failure.mockRestore();
    expect(await f.expire()).toMatchObject({ expired: false, skipReason: "local_settings_changed" });
    expect((await f.row()).status).toBe("active");
    expect((await f.row()).metadata?.gitCacheExpiration).toBeUndefined();
    expect(await fs.readFile(f.settingsPath, "utf8")).toBe("changed during expiration\n");
    await fs.writeFile(path.join(f.nested.cwd, "continued.txt"), "continued after rollback\n");
    git(f.nested.cwd, "add", "."); git(f.nested.cwd, "commit", "-m", "Continued after rollback");
  });

  it("preserves a foreign Git lock when recovering an interrupted expiration", async () => {
    const f = await nestedFixture();
    const locations = await crashWithExpirationLocks(f);
    const target = path.join(locations[0]!.root, locations[0]!.relativePath);
    await fs.writeFile(target, "foreign Git lock\n");
    expect(await f.expire()).toMatchObject({ expired: false, skipReason: "git_expiration_lock_conflict" });
    expect(await f.reopen()).toMatchObject({ ok: false, code: "rebuild_failed" });
    expect(await fs.readFile(target, "utf8")).toBe("foreign Git lock\n");
    expect(await fs.readFile(f.settingsPath)).toEqual(f.settings);
    expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
  });

  it("restores nested checkout commits and local settings after upstream advances", async () => {
    const f = await nestedFixture();
    const { nestedSource, nestedRemote, nestedA, preparation, nested, settings, settingsPath } = f;
    await fs.writeFile(path.join(nestedSource, "nested.txt"), "nested B\n");
    git(nestedSource, "add", "."); git(nestedSource, "commit", "-m", "Nested B");
    git(nestedSource, "push", nestedRemote, "main");
    await f.advance();
    expect(await f.expire()).toMatchObject({ expired: true });
    expect(await exists(f.cwd)).toBe(false);
    expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
    await prepareProjectRepositoryWorkspaces(preparation);
    expect(git(f.cwd, "rev-parse", "HEAD")).toBe(f.commitA);
    expect(git(nested!.cwd, "rev-parse", "HEAD")).toBe(nestedA);
    expect(await fs.readFile(settingsPath)).toEqual(settings);
    expect((await fs.stat(settingsPath)).mode & 0o777).toBe(0o600);
    expect(await fs.readFile(f.nestedSettingsPath)).toEqual(settings);
    expect((await fs.stat(f.nestedSettingsPath)).mode & 0o777).toBe(0o640);
    expect(JSON.stringify((await f.row()).metadata)).not.toContain("preserve-me");
    await fs.writeFile(path.join(nested.cwd, "continued.txt"), "nested C\n");
    git(nested.cwd, "add", "."); git(nested.cwd, "commit", "-m", "Nested continued");
    const continued = git(nested.cwd, "rev-parse", "HEAD");
    await fs.writeFile(settingsPath, "user changes after reopening\n");
    await ensurePersistedExecutionWorkspaceAvailable({ db, base: f.base,
      workspace: (await executionWorkspaceService(db).getStoredById(f.companyId, f.workspaceId))!,
      issue: { id: f.issueId, identifier: "GC-1", title: "Resumed task" },
      agent: { id: null, name: "Fixture", companyId: f.companyId }, skipHostProvision: true });
    await prepareProjectRepositoryWorkspaces(preparation);
    expect(git(nested.cwd, "rev-parse", "HEAD")).toBe(continued);
    expect(await fs.readFile(settingsPath, "utf8")).toBe("user changes after reopening\n");
  });

  it("restores saved contents before the provision command observes the workspace", async () => {
    const f = await nestedFixture();
    const probe = path.join(path.dirname(f.source), "provision-probe.cjs");
    const observed = path.join(path.dirname(f.source), "provision-observed.txt");
    await fs.writeFile(probe, `const fs = require('node:fs'); const cp = require('node:child_process');
      if (cp.execFileSync('git', ['-C', ${JSON.stringify(f.nested.cwd)}, 'rev-parse', 'HEAD'], {encoding:'utf8'}).trim() !== ${JSON.stringify(f.nestedA)}) throw Error('wrong nested commit');
      if (fs.readFileSync(${JSON.stringify(f.settingsPath)}).toString('base64') !== ${JSON.stringify(f.settings.toString('base64'))}) throw Error('wrong settings');
      fs.writeFileSync(${JSON.stringify(observed)}, 'restored before provision');`);
    const [primary] = await db.insert(projectWorkspaces).values({ companyId: f.companyId, projectId: f.projectId!,
      name: "Primary repository", cwd: f.baseCwd, repoUrl: f.base.repoUrl, isPrimary: true }).returning();
    await db.update(issues).set({ projectId: f.projectId }).where(eq(issues.id, f.issueId));
    const row = await f.row();
    await db.update(executionWorkspaces).set({ projectWorkspaceId: primary!.id, metadata: { ...row.metadata,
      config: { provisionCommand: `node ${JSON.stringify(probe)}` } } }).where(eq(executionWorkspaces.id, f.workspaceId));
    expect((await f.expire()).expired).toBe(true);
    expect(await f.reopen()).toMatchObject({ ok: true });
    // Reopen restores files only; the consuming run provisions where it executes.
    expect(await exists(observed)).toBe(false);
    await ensurePersistedExecutionWorkspaceAvailable({ db, base: f.base,
      workspace: (await executionWorkspaceService(db).getStoredById(f.companyId, f.workspaceId))!,
      issue: { id: f.issueId, identifier: "GC-1", title: "Resumed task" },
      agent: { id: null, name: "Fixture", companyId: f.companyId } });
    expect(await fs.readFile(observed, "utf8")).toBe("restored before provision");
  });

  it("retries an interrupted reopen without discarding its restored workspace edits", async () => {
    const f = await nestedFixture();
    const changedSettings = "settings edited after restoration\n";
    const [primary] = await db.insert(projectWorkspaces).values({ companyId: f.companyId, projectId: f.projectId!,
      name: "Primary repository", cwd: f.baseCwd, repoUrl: f.base.repoUrl, isPrimary: true }).returning();
    await db.update(issues).set({ projectId: f.projectId }).where(eq(issues.id, f.issueId));
    await db.update(executionWorkspaces).set({ projectWorkspaceId: primary!.id }).where(eq(executionWorkspaces.id, f.workspaceId));
    expect((await f.expire()).expired).toBe(true);
    // The saved contents are restored and checkpointed; then the reopen
    // transaction fails before it publishes the row.
    const record = activityLog.logActivity;
    vi.spyOn(activityLog, "logActivity").mockImplementation(async (...args) => {
      if (args[1].action === "execution_workspace.reopened") {
        await fs.writeFile(f.settingsPath, changedSettings);
        throw new Error("interrupted_reopen_transaction");
      }
      return record(...args);
    });
    expect(await f.reopen()).toMatchObject({ ok: false, code: "rebuild_failed" });
    expect(await fs.readFile(f.settingsPath, "utf8")).toBe(changedSettings);
    expect((await f.row()).metadata?.gitCacheRestoration).toMatchObject({ contentsRestoredAt: expect.any(String) });
    expect((await f.row()).metadata?.gitCacheRestoration).not.toHaveProperty("restoredAt");
    vi.restoreAllMocks();
    expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
    expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
    expect(await fs.readFile(f.settingsPath, "utf8")).toBe(changedSettings);
  });

  it("resets the contents checkpoint before retrying a missing restored workspace", async () => {
    const f = await nestedFixture();
    expect((await f.expire()).expired).toBe(true);
    expect(await f.reopen()).toMatchObject({ ok: true });
    expect((await f.row()).metadata?.gitCacheRestoration).toMatchObject({ contentsRestoredAt: expect.any(String), restoredAt: expect.any(String) });
    await fs.rm(f.cwd, { recursive: true });
    await db.update(executionWorkspaces).set({ status: "archived" }).where(eq(executionWorkspaces.id, f.workspaceId));
    await fs.rename(f.nestedRemote, `${f.nestedRemote}.offline`);
    expect(await f.reopen()).toMatchObject({ ok: false, code: "rebuild_failed" });
    expect(await exists(f.cwd)).toBe(true);
    expect((await f.row()).metadata?.gitCacheRestoration).toMatchObject({ contentsRestoredAt: null, restoredAt: expect.any(String) });
    await fs.rename(`${f.nestedRemote}.offline`, f.nestedRemote);
    expect(await f.reopen()).toMatchObject({ ok: true, reopened: true });
    expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
    expect(await fs.readFile(f.settingsPath)).toEqual(f.settings);
  });

  it("resumes settings publication after linking but before temporary-file removal", async () => {
    const f = await nestedFixture();
    const settingsDirectory = await fs.realpath(path.dirname(f.settingsPath));
    expect((await f.expire()).expired).toBe(true);
    const originalRemove = fs.rm.bind(fs);
    const remove = vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (path.dirname(String(target)) === settingsDirectory && String(target).includes(".settings-restore-")) throw new Error("interrupted_settings_publication");
      return originalRemove(target, options);
    });
    expect(await f.reopen()).toMatchObject({ ok: false, code: "rebuild_failed" });
    expect((await fs.stat(f.settingsPath)).nlink).toBe(2);
    remove.mockRestore();
    expect(await f.reopen()).toMatchObject({ ok: true });
    expect((await fs.stat(f.settingsPath)).nlink).toBe(1);
    expect(await fs.readFile(f.settingsPath)).toEqual(f.settings);
  });

  it("retains tracked local settings whose permissions Git cannot reproduce", async () => {
    const f = await nestedFixture();
    git(f.cwd, "add", "-f", ".claude/settings.local.json");
    git(f.cwd, "commit", "-m", "Tracked settings");
    git(f.cwd, "push", "origin", "HEAD:refs/heads/fixture-task");
    expect(await f.expire()).toMatchObject({ expired: false, skipReason: "tracked_local_settings" });
    expect((await fs.stat(f.settingsPath)).mode & 0o777).toBe(0o600);
  });

  it.each(["repoRef", "cwd"])("keeps the restored checkout through preparation after project %s changes", async selection => {
    const f = await nestedFixture();
    await fs.writeFile(path.join(f.nestedSource, "nested.txt"), "nested B\n");
    git(f.nestedSource, "add", "."); git(f.nestedSource, "commit", "-m", "Nested B");
    git(f.nestedSource, "push", f.nestedRemote, "HEAD:refs/heads/release");
    expect((await f.expire()).expired).toBe(true);
    const updated = await db.update(projectWorkspaces).set(selection === "repoRef" ? { repoRef: "release" } : { cwd: f.nestedSource })
      .where(eq(projectWorkspaces.id, f.preparation.workspaces[0]!.id)).returning();
    expect(await f.reopen()).toMatchObject({ ok: true });
    const row = await f.row();
    const prepared = await prepareProjectRepositoryWorkspaces({ ...f.preparation, workspaces: updated,
      restoredContents: readGitCacheRestoration(row)?.contents });
    expect(prepared).toEqual([f.nested]);
    expect(git(f.nested.cwd, "rev-parse", "HEAD")).toBe(f.nestedA);
    expect(await fs.readFile(f.nestedSettingsPath)).toEqual(f.settings);
    expect(await exists(path.join(f.cwd, ".paperclip-runtime", "detached-repositories"))).toBe(false);
    await db.update(executionWorkspaces).set({ metadata: { ...row.metadata, reopenPendingConsumption: false } })
      .where(eq(executionWorkspaces.id, f.workspaceId));
    expect(await f.expire()).toMatchObject({ expired: true });
  });

});
