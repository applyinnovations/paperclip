import { promises as fs } from "node:fs";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { executionWorkspaces, type Db } from "@paperclipai/db";
import type { GitHubTokenProfile } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import type { StorageService } from "../storage/types.js";
import { agentGitHubTokenProfile, createIssueGitRemoteAuthProvider, type GitRemoteAuthProvider } from "./git-credentials.js";
import { archiveSupersededAliases, expireReconstructableGitWorkspace, gitWorkspaceExpirationBlocker, isGitWorktreeCompactionSafe, type GitExpirationResult } from "./git-workspace-expiration.js";
import { inWorkspaceSweep, isWorkspaceSourceBusy, isWorkspaceSourceGateHeld, outsideWorkspaceSourceScope, withWorkspaceSweep, workspaceSweepSkip } from "./workspace-source-lock.js";
import { withExecutionWorkspaceLifecycleLock } from "./execution-workspace-lifecycle-lock.js";
import { findRegenerableWorkspaceDirs, isLinkedGitWorktree, removeWorkspaceDirsUnderPressure } from "./workspace-compaction.js";
import { persistWorkspaceWip, type WorkspaceWipReason, type WorkspaceWipResult } from "./workspace-wip-persistence.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";

/**
 * Disk-pressure guard for materialized worktrees.
 *
 * Every isolated git worktree is a full checkout (~300 MB for this repository)
 * on the same volume as the database, run logs and every other worktree. Time
 * based reaping alone let a few hundred idle checkouts fill that volume. This
 * service keeps the volume below a hard watermark no matter how small it is:
 *
 * 1. It reads volume usage with `statfs`. When usage reaches the high-water mark
 *    it ignores the normal cooldowns and evicts the least recently used idle
 *    worktrees, by issue status (`done`/`cancelled`, then `backlog`, then
 *    `blocked`, then `in_review`), until usage falls below the low-water mark.
 * 2. Below the watermark it still evicts worktrees idle for longer than the idle
 *    window (hours, not days).
 * 3. Before an eviction, and for any idle worktree of a `blocked` issue or a
 *    finished run, it persists work in progress to GitHub (see
 *    `workspace-wip-persistence.ts`), so the eviction does not need a local
 *    copy. Read-only roles never push; their dirty trees fall back to a compact
 *    restore point when restore points are configured, or stay on disk.
 *
 * Eviction goes through `expireReconstructableGitWorkspace`, which only removes a
 * worktree whose exact contents it can rebuild (from the shared `.git` store,
 * the GitHub branch or a restore point) and records the recipe the run
 * preparation path uses to re-materialize it on resume. A workspace with a
 * queued or running run, a live lease, runtime service or unfinished
 * finalization is never touched.
 */
export type WorktreeDiskWatermarkConfig = {
  enabled: boolean;
  dryRun: boolean;
  /** Path whose filesystem is measured (the instance root holding the worktrees). */
  path: string;
  highWaterPercent: number;
  lowWaterPercent: number;
  /** Below the watermark, evict worktrees idle at least this long. 0 disables idle eviction. */
  idleEvictionMs: number;
  /** Even under pressure, keep worktrees touched within this window. */
  pressureMinIdleMs: number;
  /** Persist WIP for worktrees idle at least this long. 0 disables the standalone WIP pass. */
  wipGraceMs: number;
  maxEvictionsPerSweep: number;
  maxIdleEvictionsPerSweep: number;
  maxWipPerSweep: number;
  /** Under volume pressure on terminal (`done`/`cancelled`) issues, retry `restore_point_too_large` without ignored files. */
  dropIgnoredOnTerminalTooLarge: boolean;
};

export const DEFAULT_WORKTREE_DISK_WATERMARK: Omit<WorktreeDiskWatermarkConfig, "path"> = {
  enabled: true,
  dryRun: false,
  highWaterPercent: 70,
  lowWaterPercent: 50,
  idleEvictionMs: 4 * 60 * 60 * 1000,
  pressureMinIdleMs: 10 * 60 * 1000,
  wipGraceMs: 15 * 60 * 1000,
  maxEvictionsPerSweep: 50,
  maxIdleEvictionsPerSweep: 10,
  maxWipPerSweep: 10,
  dropIgnoredOnTerminalTooLarge: true,
};

/** Eviction order: lower rank goes first. Statuses not listed are never evicted. */
export const WATERMARK_EVICTION_STATUS_RANK: Record<string, number> = {
  done: 0, cancelled: 0, backlog: 1, blocked: 2, in_review: 3,
};
const TERMINAL_ISSUE_STATUSES = new Set(["done", "cancelled"]);
const WIP_STATUSES = ["blocked", "backlog", "in_review", "todo", "in_progress", "done", "cancelled"];

export type VolumeUsage = { totalBytes: number; usedBytes: number; availableBytes: number; usedPercent: number };

/** `df`-style usage: used / (used + available to unprivileged writers). */
export async function readVolumeUsage(target: string): Promise<VolumeUsage> {
  const stat = await fs.statfs(target, { bigint: true });
  const blockSize = Number(stat.bsize);
  const used = Number(stat.blocks - stat.bfree) * blockSize;
  const available = Number(stat.bavail) * blockSize;
  const capacity = used + available;
  return { totalBytes: Number(stat.blocks) * blockSize, usedBytes: used, availableBytes: available,
    usedPercent: capacity > 0 ? (used / capacity) * 100 : 0 };
}

export type WatermarkCandidate = {
  id: string;
  companyId: string;
  projectId: string | null;
  sourceIssueId: string;
  issueStatus: string;
  issueIdentifier: string | null;
  assigneeAgentId: string | null;
  lastActivityAt: Date;
  /** A queued or running run owns the workspace (only listed by the fair pass). */
  busy?: boolean;
};

export type WorktreeDiskWatermarkSweepResult = {
  usageBefore: VolumeUsage | null;
  usageAfter: VolumeUsage | null;
  pressure: boolean;
  inspected: number;
  evicted: number;
  reclaimedBytes: number;
  wipPersisted: number;
  wipSkipped: number;
  skipped: Record<string, number>;
  cleanupFailedRetried: number;
  cleanupFailedRecovered: number;
  logBudget: { removedFiles: number; removedBytes: number } | null;
  pressureReclaimed: { removedEntries: number; reclaimedBytes: number } | null;
  /** Workspaces the fair WIP/idle pass acted on in this run. */
  passProcessed: number;
  /** The pass reached the end of the table in this run. */
  passComplete: boolean;
};

type WorkspaceRow = typeof executionWorkspaces.$inferSelect;

export type WorktreeDiskWatermarkDeps = {
  config: WorktreeDiskWatermarkConfig;
  restorePoints?: { storage: StorageService; keyDurable: boolean };
  readUsage?: (target: string) => Promise<VolumeUsage>;
  persistWip?: typeof persistWorkspaceWip;
  expire?: typeof expireReconstructableGitWorkspace;
  resolveGitAuth?: (workspace: WorkspaceRow) => GitRemoteAuthProvider;
  resolveTokenProfile?: (companyId: string, agentId: string | null) => Promise<GitHubTokenProfile>;
  /** Retries local `cleanup_failed` workspaces (execution workspace service). */
  retryCleanupFailed?: (limit: number, signal?: AbortSignal) => Promise<{ retried: number; recovered: number; nextDueAt?: number | null }>;
  /** Enforces the log directory byte budgets. */
  enforceLogBudgets?: () => Promise<{ removedFiles: number; removedBytes: number }>;
  /**
   * Reclaims disposable/settled non-worktree artifacts (e.g. terminal isolated-workspace-attempts,
   * settled native-workspace-sync folders, and pure-cache seed generations) without requiring new
   * disk allocations, breaking ENOSPC eviction deadlocks before git worktree eviction runs.
   */
  reclaimUnderPressure?: (input: { usage: VolumeUsage; signal?: AbortSignal }) => Promise<{ removedEntries: number; reclaimedBytes: number }>;
  now?: () => Date;
};

const WIP_CACHE_LIMIT = 4096;
/** While the volume stays above the high-water mark, measure and evict again after this long. */
export const PRESSURE_RETRY_MS = 60 * 1000;
const EVICTION_RETRY_MS = 60 * 60 * 1000;
/** Transient contention skips should retry on the next pressure window rather than waiting an hour. */
const TRANSIENT_EVICTION_SKIPS = new Set(["workspace_source_busy", "lifecycle_busy", "workspace_changed"]);
/** Retry for refused/failed WIP pushes and cleanup_failed rows that are not yet safe. */
export const WATERMARK_RETRY_MS = 60 * 60 * 1000;
/** Rows read per page of the fair WIP/idle pass. */
const PASS_PAGE_SIZE = 50;
const SETTLED_LIMIT = 8192;
const SETTLED_WIP_OUTCOMES = new Set(["already_on_remote", "pushed", "pushed_wip_branch",
  // Refusals that only a change to the worktree (and so its activity) can lift.
  "skipped_read_only", "skipped_secret", "skipped_large_file", "skipped_unverified_history", "commit_rejected",
  "skipped_branch_mismatch", "skipped_git_operation"]);

/** Per-workspace progress, valid while the workspace's activity timestamp is unchanged. */
type SettledEntry = { activityMs: number; wipDone: boolean; evictDone: boolean; retryAt: number | null };

export function worktreeDiskWatermarkService(db: Db, deps: WorktreeDiskWatermarkDeps) {
  const config = deps.config;
  const now = deps.now ?? (() => new Date());
  const readUsage = deps.readUsage ?? readVolumeUsage;
  const persistWip = deps.persistWip ?? persistWorkspaceWip;
  const expire = deps.expire ?? expireReconstructableGitWorkspace;
  const resolveGitAuth = deps.resolveGitAuth
    ?? ((workspace: WorkspaceRow) => createIssueGitRemoteAuthProvider(db, workspace.companyId, workspace.sourceIssueId!));
  const resolveTokenProfile = deps.resolveTokenProfile
    ?? (async (companyId: string, agentId: string | null) => agentId ? agentGitHubTokenProfile(db, companyId, agentId) : "write");
  // Worktree state (HEAD + dirty listing) last proven persisted, so an unchanged
  // idle tree costs one `git status` per sweep instead of a remote round trip.
  const wipSettled = new Map<string, string>();
  // Fair pass over every candidate, in id order. `settled` remembers rows whose
  // work is done (or refused) until their activity changes, so they never
  // occupy the per-run budget again; `cursor` continues the pass across runs.
  const settled = new Map<string, SettledEntry>();
  let cursor: string | null = null;
  let passActive = true; // Startup reconstructs from the database once.
  let rescanRequested = false;
  let passDeadline: number | null = null;
  let nextPassAt: number | null = null;
  let cleanupDueAt: number | null = deps.retryCleanupFailed ? 0 : null;
  let pressureRetryAt: number | null = null;
  // Workspaces that could not be evicted, kept out of the next sweeps until the
  // retry time. Without it, the same unevictable oldest rows would fill every
  // page and starve the rest of the table.
  const evictionBackoff = new Map<string, number>();
  let running = false;

  async function listEvictionCandidates(input: {
    idleBefore: Date;
    limit: number;
    exclude?: string[];
    excludeProjects?: string[];
    onlyProjects?: string[];
  }) {
    const nowMs = now().getTime();
    for (const [id, until] of evictionBackoff) if (until <= nowMs) evictionBackoff.delete(id);
    const exclude = [...new Set([...evictionBackoff.keys(), ...(input.exclude ?? [])])];
    const rows = await listCandidates({
      statuses: Object.keys(WATERMARK_EVICTION_STATUS_RANK),
      idleBefore: input.idleBefore,
      limit: input.limit,
      ranked: true,
      exclude,
      excludeProjects: input.excludeProjects,
      onlyProjects: input.onlyProjects,
    });
    return rows;
  }

  async function listCandidates(input: { statuses: string[]; idleBefore: Date | null; limit: number; ranked: boolean; exclude?: string[];
    excludeProjects?: string[]; onlyProjects?: string[];
    /** Keyset cursor (id order, exclusive). Used by the fair pass, which also lists busy rows. */
    afterId?: string | null; includeBusy?: boolean }) {
    if (input.statuses.length === 0 || input.limit <= 0) return [];
    const exclude = input.exclude?.length
      ? sql`AND NOT (ew.id = ANY(${`{${input.exclude.join(",")}}`}::uuid[]))` : sql``;
    const excludeProjects = input.excludeProjects?.length
      ? sql`AND NOT (ew.project_id IS NOT NULL AND (ew.company_id::text || ':' || ew.project_id::text) IN (${sql.join(input.excludeProjects.map(p => sql`${p}`), sql`, `)}))`
      : sql``;
    const onlyProjects = input.onlyProjects?.length
      ? sql`AND ew.project_id IS NOT NULL AND (ew.company_id::text || ':' || ew.project_id::text) IN (${sql.join(input.onlyProjects.map(p => sql`${p}`), sql`, `)})`
      : sql``;
    const statusList = sql.join(input.statuses.map(status => sql`${status}`), sql`, `);
    const rank = sql.raw(`CASE i.status ${Object.entries(WATERMARK_EVICTION_STATUS_RANK)
      .map(([status, value]) => `WHEN '${status}' THEN ${value}`).join(" ")} ELSE 9 END`);
    const rows = await db.execute<{ id: string; company_id: string; project_id: string | null; source_issue_id: string; issue_status: string;
      identifier: string | null; assignee_agent_id: string | null; busy: boolean; last_activity_at: string | Date }>(sql`
      SELECT ew.id, ew.company_id, ew.project_id, ew.source_issue_id, i.status AS issue_status, i.identifier, i.assignee_agent_id,
        EXISTS (SELECT 1 FROM heartbeat_runs r WHERE r.company_id = ew.company_id
          AND r.id IN (i.checkout_run_id, i.execution_run_id) AND r.status IN ('queued', 'running')) AS busy,
        greatest(ew.updated_at, ew.last_used_at, i.updated_at,
          coalesce((SELECT max(greatest(r.created_at, r.started_at, r.finished_at)) FROM heartbeat_runs r
            WHERE r.id IN (i.checkout_run_id, i.execution_run_id)), ew.updated_at)) AS last_activity_at
      FROM execution_workspaces ew
      JOIN issues i ON i.id = ew.source_issue_id AND i.company_id = ew.company_id
      WHERE ew.status IN ('active', 'idle', 'in_review')
        AND ew.closed_at IS NULL
        AND ew.mode = 'isolated_workspace'
        AND ew.strategy_type = 'git_worktree'
        AND ew.provider_type = 'git_worktree'
        AND ew.cwd IS NOT NULL
        AND (ew.metadata->'remoteWorkspace') IS NULL
        AND (ew.metadata->>'reopenPendingConsumption') IS DISTINCT FROM 'true'
        AND i.status IN (${statusList})
        ${input.includeBusy ? sql`` : sql`AND NOT EXISTS (SELECT 1 FROM heartbeat_runs r WHERE r.company_id = ew.company_id
          AND r.id IN (i.checkout_run_id, i.execution_run_id) AND r.status IN ('queued', 'running'))`}
        ${input.idleBefore ? sql`AND greatest(ew.updated_at, ew.last_used_at, i.updated_at) <= ${input.idleBefore.toISOString()}::timestamptz` : sql``}
        ${input.afterId ? sql`AND ew.id > ${input.afterId}::uuid` : sql``}
        ${exclude}
        ${excludeProjects}
        ${onlyProjects}
      ORDER BY ${input.afterId !== undefined ? sql`ew.id ASC` : sql`${input.ranked ? sql`${rank}, ` : sql``}last_activity_at ASC, ew.id ASC`}
      LIMIT ${input.limit}`);
    return rows.map((row): WatermarkCandidate => ({
      id: row.id, companyId: row.company_id, projectId: row.project_id, sourceIssueId: row.source_issue_id, issueStatus: row.issue_status,
      issueIdentifier: row.identifier, assigneeAgentId: row.assignee_agent_id, lastActivityAt: new Date(row.last_activity_at),
      busy: row.busy === true,
    }));
  }

  async function loadWorkspace(id: string) {
    const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, id));
    return row ?? null;
  }

  async function worktreeFingerprint(cwd: string) {
    const { execFile } = await import("node:child_process");
    const run = (args: string[]) => new Promise<string>((resolve, reject) => execFile("git", ["-c", "core.fsmonitor=false", "-C", cwd, ...args],
      { timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } },
      (error, stdout) => error ? reject(error) : resolve(stdout)));
    const [head, status] = await Promise.all([run(["rev-parse", "HEAD"]), run(["status", "--porcelain=v1", "--untracked-files=all", "-z"])]);
    return `${head.trim()}\0${status}`;
  }

  /**
   * Persist WIP for one workspace under its lifecycle lock, and only while no
   * run, lease, runtime service or finalization uses it and the tree has been
   * idle since `idleCutoff`.
   */
  async function persistCandidateWip(candidate: WatermarkCandidate, reason: WorkspaceWipReason, idleCutoff: Date,
    signal?: AbortSignal, onSkip?: (reason: string) => void): Promise<WorkspaceWipResult | null> {
    const snapshot = await loadWorkspace(candidate.id);
    if (!snapshot?.cwd || !snapshot.repoUrl || !snapshot.branchName) return null;
    // Fast-path before spawning git status across large worktrees when the
    // workspace's project or issue source lock is already contended.
    if (inWorkspaceSweep() && isWorkspaceSourceBusy(db, {
      companyId: snapshot.companyId,
      projectIds: snapshot.projectId ? [snapshot.projectId] : [],
      issueIds: snapshot.sourceIssueId ? [snapshot.sourceIssueId] : [],
    })) {
      onSkip?.("workspace_source_busy");
      return null;
    }
    if (!await fs.lstat(snapshot.cwd).then(stat => stat.isDirectory(), () => false)) return null;
    // Never let git walk up into a parent managed checkout when the worktree's own .git entry is missing.
    if (!await fs.lstat(path.join(snapshot.cwd, ".git")).then(stat => stat.isFile() || stat.isDirectory(), () => false)) return null;
    const fingerprint = await worktreeFingerprint(snapshot.cwd).catch(() => null);
    if (!fingerprint) return null;
    if (wipSettled.get(snapshot.id) === fingerprint) return { outcome: "already_on_remote", committed: false, headSha: null, remoteRef: null, detail: "cached" };
    const tokenProfile = await resolveTokenProfile(snapshot.companyId, candidate.assigneeAgentId);
    if (config.dryRun) return { outcome: tokenProfile === "write" ? "already_on_remote" : "skipped_read_only", committed: false, headSha: null, remoteRef: null, detail: "dry_run" };
    const wip = await withExecutionWorkspaceLifecycleLock(db, snapshot.id, async tx => {
      const [fresh] = await tx.select().from(executionWorkspaces).where(and(eq(executionWorkspaces.id, snapshot.id),
        eq(executionWorkspaces.companyId, snapshot.companyId)));
      if (!fresh || fresh.updatedAt.getTime() !== snapshot.updatedAt.getTime()
        || !["active", "idle", "in_review"].includes(fresh.status)) return null;
      let blocker = await gitWorkspaceExpirationBlocker(tx, fresh, now(), idleCutoff, { closedSiblingsAllowed: true });
      if (blocker === "sibling_workspace") {
        const aliasOutcome = await archiveSupersededAliases(tx, fresh, now(), idleCutoff);
        if (aliasOutcome === "self_archived") return null;
        blocker = await gitWorkspaceExpirationBlocker(tx, fresh, now(), idleCutoff, { closedSiblingsAllowed: true });
      }
      if (blocker !== null) return null;
      return persistWip({
        cwd: fresh.cwd!, repoUrl: fresh.repoUrl!, branchName: fresh.branchName!, baseRef: fresh.baseRef,
        issueIdentifier: candidate.issueIdentifier, tokenProfile, reason, resolveGitAuth: resolveGitAuth(fresh), signal,
      });
    }).catch((error: unknown) => {
      signal?.throwIfAborted();
      const skip = workspaceSweepSkip(error);
      if (skip) {
        onSkip?.(skip);
        return null;
      }
      logger.warn({ err: error, executionWorkspaceId: candidate.id }, "worktree WIP persistence failed; a later sweep retries");
      return null;
    });
    if (wip && ["already_on_remote", "pushed", "pushed_wip_branch"].includes(wip.outcome)) {
      const settled = await worktreeFingerprint(snapshot.cwd).catch(() => null);
      if (settled) {
        if (wipSettled.size >= WIP_CACHE_LIMIT) wipSettled.delete(wipSettled.keys().next().value!);
        wipSettled.set(snapshot.id, settled);
      }
    }
    if (wip && wip.outcome !== "already_on_remote") {
      logger.info({ event: "execution_workspace.wip_persistence", executionWorkspaceId: candidate.id, companyId: candidate.companyId,
        issueId: candidate.sourceIssueId, issueStatus: candidate.issueStatus, reason, ...wip }, "Worktree work in progress inspected");
    }
    return wip;
  }

  async function evict(candidate: WatermarkCandidate, reason: "watermark_eviction" | "idle_eviction", idleCutoff: Date,
    result: WorktreeDiskWatermarkSweepResult, signal?: AbortSignal): Promise<{ expired: boolean; skipReason: string | null; wip: WorkspaceWipResult | null }> {
    result.inspected += 1;
    let skipped: string | undefined;
    const wip = await persistCandidateWip(candidate, reason, idleCutoff, signal, reason => { skipped = reason; });
    if (skipped) {
      const retryMs = TRANSIENT_EVICTION_SKIPS.has(skipped) ? PRESSURE_RETRY_MS : EVICTION_RETRY_MS;
      if (evictionBackoff.size >= WIP_CACHE_LIMIT) evictionBackoff.delete(evictionBackoff.keys().next().value!);
      evictionBackoff.set(candidate.id, now().getTime() + retryMs);
      result.skipped[skipped] = (result.skipped[skipped] ?? 0) + 1;
      logger.info({ event: "execution_workspace.disk_watermark_eviction", executionWorkspaceId: candidate.id,
        companyId: candidate.companyId, issueId: candidate.sourceIssueId, issueStatus: candidate.issueStatus, reason,
        dryRun: config.dryRun, wipOutcome: wip?.outcome ?? null, candidate: false, expired: false, reclaimedBytes: 0,
        candidateBytes: 0, baseExpired: false, skipReason: skipped, restorePoint: false }, "Worktree eviction inspected");
      return { expired: false, skipReason: skipped, wip };
    }
    if (wip && !["already_on_remote", "pushed", "pushed_wip_branch"].includes(wip.outcome)) result.wipSkipped += 1;
    else if (wip && wip.outcome !== "already_on_remote") result.wipPersisted += 1;
    const workspace = await loadWorkspace(candidate.id);
    if (!workspace || !["active", "idle", "in_review"].includes(workspace.status)) return { expired: true, skipReason: null, wip };
    let expiration: GitExpirationResult;
    const dropIgnoredOnTooLarge = reason === "watermark_eviction"
      && config.dropIgnoredOnTerminalTooLarge
      && TERMINAL_ISSUE_STATUSES.has(candidate.issueStatus);
    const allowCleanSubmodules = TERMINAL_ISSUE_STATUSES.has(candidate.issueStatus);
    try {
      expiration = await expire(db, workspace, {
        dryRun: config.dryRun, expireBase: false, now: now(), signal, idleCutoff, allowCleanSubmodules,
        restorePoint: deps.restorePoints ? { storage: deps.restorePoints.storage, notBefore: new Date(0),
          keyDurable: deps.restorePoints.keyDurable, ...(dropIgnoredOnTooLarge ? { dropIgnoredOnTooLarge: true } : {}) } : undefined,
      });
    } catch (error) {
      signal?.throwIfAborted();
      expiration = { candidate: false, expired: false, reclaimedBytes: 0, candidateBytes: 0, baseExpired: false,
        skipReason: error instanceof Error ? error.message : String(error), restorePoint: false };
    }
    if (expiration.expired) {
      result.evicted += 1;
      result.reclaimedBytes += expiration.reclaimedBytes;
      wipSettled.delete(candidate.id);
    } else if (expiration.skipReason === "superseded_alias_archived") {
      wipSettled.delete(candidate.id);
      result.skipped.superseded_alias_archived = (result.skipped.superseded_alias_archived ?? 0) + 1;
    } else {
      // Never 1-hour-backoff an ENOSPC failure; transient lock contention backs off for PRESSURE_RETRY_MS.
      if (expiration.failure?.code !== "ENOSPC") {
        const retryMs = TRANSIENT_EVICTION_SKIPS.has(expiration.skipReason ?? "")
          ? PRESSURE_RETRY_MS
          : EVICTION_RETRY_MS;
        if (evictionBackoff.size >= WIP_CACHE_LIMIT) evictionBackoff.delete(evictionBackoff.keys().next().value!);
        evictionBackoff.set(candidate.id, now().getTime() + retryMs);
      }
      const key = expiration.skipReason ?? (config.dryRun ? "dry_run" : "not_expired");
      result.skipped[key] = (result.skipped[key] ?? 0) + 1;
    }
    logger.info({ event: "execution_workspace.disk_watermark_eviction", executionWorkspaceId: candidate.id,
      companyId: candidate.companyId, issueId: candidate.sourceIssueId, issueStatus: candidate.issueStatus, reason,
      dryRun: config.dryRun, wipOutcome: wip?.outcome ?? null, ...expiration }, "Worktree eviction inspected");
    return { expired: expiration.expired, skipReason: expiration.skipReason, wip };
  }

  function noteDeadline(at: number) {
    passDeadline = passDeadline === null ? at : Math.min(passDeadline, at);
  }

  function remember(id: string, entry: SettledEntry) {
    settled.delete(id);
    if (settled.size >= SETTLED_LIMIT) settled.delete(settled.keys().next().value!);
    settled.set(id, entry);
  }

  /**
   * One bounded slice of the fair WIP/idle pass. Returns true when the pass
   * reached the end of the table.
   */
  async function runPass(result: WorktreeDiskWatermarkSweepResult, signal?: AbortSignal) {
    let budget = config.maxWipPerSweep;
    let busySkips = 0;
    const maxBusySkips = Math.max(config.maxWipPerSweep * 10, 100);
    const busyProjects = new Set<string>();
    for (;;) {
      const page = await listCandidates({ statuses: WIP_STATUSES, idleBefore: null, limit: PASS_PAGE_SIZE, ranked: false,
        afterId: cursor, includeBusy: true });
      for (const candidate of page) {
        signal?.throwIfAborted();
        const nowMs = now().getTime();
        const activityMs = candidate.lastActivityAt.getTime();
        const evictable = config.idleEvictionMs > 0 && candidate.issueStatus in WATERMARK_EVICTION_STATUS_RANK;
        let entry = settled.get(candidate.id);
        if (!entry || entry.activityMs !== activityMs) {
          entry = { activityMs, wipDone: !(config.wipGraceMs > 0), evictDone: !evictable, retryAt: null };
        }
        if (candidate.busy) {
          // A queued or running run owns the tree. Look again once the grace after it could have passed.
          noteDeadline(nowMs + Math.max(config.wipGraceMs, 60_000));
          cursor = candidate.id;
          continue;
        }
        if (entry.retryAt !== null && entry.retryAt > nowMs) {
          noteDeadline(entry.retryAt);
          cursor = candidate.id;
          continue;
        }
        const wipAt = activityMs + config.wipGraceMs;
        const evictAt = activityMs + config.idleEvictionMs;
        const evictDue = !entry.evictDone && evictAt <= nowMs;
        const wipDue = !entry.wipDone && wipAt <= nowMs;
        if (evictDue || wipDue) {
          if (budget <= 0 || busySkips >= maxBusySkips) {
            // Continue from this row on the next run.
            remember(candidate.id, entry);
            return false;
          }
          const projectKey = candidate.projectId ? `${candidate.companyId}:${candidate.projectId}` : null;
          if (projectKey && busyProjects.has(projectKey)) {
            busySkips += 1;
            entry.retryAt = nowMs + PRESSURE_RETRY_MS;
            noteDeadline(entry.retryAt);
            remember(candidate.id, entry);
            cursor = candidate.id;
            continue;
          }
          entry.retryAt = null;
          let transientBusy = false;
          if (evictDue) {
            const outcome = await evict(candidate, "idle_eviction", new Date(nowMs - config.idleEvictionMs), result, signal);
            if (outcome.wip) entry.wipDone ||= SETTLED_WIP_OUTCOMES.has(outcome.wip.outcome);
            if (outcome.expired || outcome.skipReason === "superseded_alias_archived") { entry.evictDone = true; entry.wipDone = true; }
            else {
              transientBusy = outcome.skipReason === "workspace_source_busy";
              entry.retryAt = nowMs + (TRANSIENT_EVICTION_SKIPS.has(outcome.skipReason ?? "") ? PRESSURE_RETRY_MS : EVICTION_RETRY_MS);
            }
          } else {
            let wipSkipped: string | undefined;
            const wip = await persistCandidateWip(candidate, candidate.issueStatus === "blocked" ? "blocked" : "run_ended",
              new Date(nowMs - config.wipGraceMs), signal, reason => { wipSkipped = reason; });
            if (wipSkipped) {
              transientBusy = wipSkipped === "workspace_source_busy";
              result.skipped[wipSkipped] = (result.skipped[wipSkipped] ?? 0) + 1;
              entry.retryAt = nowMs + (TRANSIENT_EVICTION_SKIPS.has(wipSkipped) ? PRESSURE_RETRY_MS : WATERMARK_RETRY_MS);
            } else {
              if (wip && ["pushed", "pushed_wip_branch"].includes(wip.outcome)) result.wipPersisted += 1;
              else if (wip && wip.outcome !== "already_on_remote") result.wipSkipped += 1;
              if (wip && SETTLED_WIP_OUTCOMES.has(wip.outcome)) entry.wipDone = true;
              // No result: not inspectable now (lease, finalization, missing tree) or failed.
              else entry.retryAt = nowMs + WATERMARK_RETRY_MS;
            }
          }
          if (transientBusy) {
            busySkips += 1;
            if (projectKey && isWorkspaceSourceBusy(db, { companyId: candidate.companyId, projectIds: [candidate.projectId!] })) {
              busyProjects.add(projectKey);
            }
          } else {
            budget -= 1;
            result.passProcessed += 1;
          }
        }
        if (entry.retryAt !== null) noteDeadline(entry.retryAt);
        if (!entry.wipDone) noteDeadline(wipAt);
        if (!entry.evictDone) noteDeadline(evictAt);
        remember(candidate.id, entry);
        cursor = candidate.id;
      }
      if (page.length < PASS_PAGE_SIZE) {
        cursor = null;
        return true;
      }
    }
  }

  /** True when a reconcile run has database work to do now. */
  function databaseWorkDue(nowMs: number) {
    return passActive || rescanRequested || (nextPassAt !== null && nextPassAt <= nowMs)
      || (cleanupDueAt !== null && cleanupDueAt <= nowMs);
  }

  async function sweep(signal?: AbortSignal): Promise<WorktreeDiskWatermarkSweepResult> {
    const result: WorktreeDiskWatermarkSweepResult = { usageBefore: null, usageAfter: null, pressure: false, inspected: 0,
      evicted: 0, reclaimedBytes: 0, wipPersisted: 0, wipSkipped: 0, skipped: {}, cleanupFailedRetried: 0,
      cleanupFailedRecovered: 0, logBudget: null, pressureReclaimed: null, passProcessed: 0, passComplete: false };
    if (!config.enabled || running) return result;
    running = true;
    try {
      const measure = () => readUsage(config.path).catch((error: unknown) => {
        logger.warn({ err: error, path: config.path }, "disk watermark could not read volume usage");
        return null;
      });
      result.usageBefore = await measure();
      result.pressure = (result.usageBefore?.usedPercent ?? 0) >= config.highWaterPercent;
      pressureRetryAt = null;
      const startMs = now().getTime();

      if (result.pressure) {
        // Logs first: they are the cheapest bytes to free and never need a restore.
        if (deps.enforceLogBudgets) {
          result.logBudget = await deps.enforceLogBudgets().catch((error: unknown) => {
            logger.warn({ err: error }, "log byte budget enforcement failed");
            return null;
          });
        }
        // Reclaim disposable/settled non-worktree artifacts before git worktree eviction,
        // freeing space/inodes without creating lockfiles so ENOSPC cannot deadlock eviction.
        if (deps.reclaimUnderPressure && result.usageBefore) {
          result.pressureReclaimed = await withWorkspaceSweep(() =>
            deps.reclaimUnderPressure!({ usage: result.usageBefore!, signal }),
          ).catch((error: unknown) => {
            signal?.throwIfAborted();
            logger.warn({ err: error }, "disk pressure disposable artifact reclamation failed");
            return null;
          });
        }
        if (deps.retryCleanupFailed) cleanupDueAt = startMs;
      }
      if (deps.retryCleanupFailed && cleanupDueAt !== null && cleanupDueAt <= startMs) {
        const retried = await withWorkspaceSweep(() => deps.retryCleanupFailed!(10, signal)).catch((error: unknown) => {
          signal?.throwIfAborted();
          logger.warn({ err: error }, "cleanup_failed workspace retry failed");
          return null;
        });
        result.cleanupFailedRetried = retried?.retried ?? 0;
        result.cleanupFailedRecovered = retried?.recovered ?? 0;
        // A full page may hide more rows; otherwise wait until the oldest
        // remaining row becomes retryable (never sooner than a minute).
        cleanupDueAt = !retried ? startMs + WATERMARK_RETRY_MS
          : retried.retried >= 10 ? startMs
          : retried.nextDueAt === undefined ? (retried.retried > retried.recovered ? startMs + WATERMARK_RETRY_MS : null)
          : retried.nextDueAt === null ? null : Math.max(retried.nextDueAt, startMs + 60_000);
      }

      if (result.pressure) {
        const idleCutoff = new Date(startMs - config.pressureMinIdleMs);
        let usage = (result.pressureReclaimed?.reclaimedBytes ?? 0) > 0
          ? ((await measure()) ?? result.usageBefore)
          : result.usageBefore;
        let nonBusyInspected = 0;
        let busySkips = 0;
        const maxBusySkips = Math.max(config.maxEvictionsPerSweep * 4, 200);
        const seenIds = new Set<string>();
        const busyProjects = new Set<string>();
        const busyProjectProbeIds = new Map<string, string[]>();
        const busyProjectsWithInProcessGate = new Set<string>();

        const runPressurePass = async (onlyProjects?: Set<string>) => withWorkspaceSweep(async () => {
          while (
            nonBusyInspected < config.maxEvictionsPerSweep
            && busySkips < maxBusySkips
            && !(usage && usage.usedPercent < config.lowWaterPercent)
          ) {
            const activeOnlyProjects = onlyProjects ? [...onlyProjects].filter(p => !busyProjects.has(p)) : undefined;
            if (onlyProjects && activeOnlyProjects!.length === 0) break;
            const remaining = config.maxEvictionsPerSweep - nonBusyInspected;
            const candidates = await listEvictionCandidates({
              idleBefore: idleCutoff,
              limit: Math.max(1, remaining),
              exclude: [...seenIds],
              ...(activeOnlyProjects ? { onlyProjects: activeOnlyProjects } : { excludeProjects: [...busyProjects] }),
            });
            if (candidates.length === 0) break;
            let progressed = false;
            for (const candidate of candidates) {
              signal?.throwIfAborted();
              if (
                (usage && usage.usedPercent < config.lowWaterPercent)
                || nonBusyInspected >= config.maxEvictionsPerSweep
                || busySkips >= maxBusySkips
              ) break;
              const projectKey = candidate.projectId ? `${candidate.companyId}:${candidate.projectId}` : null;
              if (projectKey && busyProjects.has(projectKey)) continue;
              seenIds.add(candidate.id);
              progressed = true;
              const outcome = await evict(candidate, "watermark_eviction", idleCutoff, result, signal);
              if (outcome.skipReason === "workspace_source_busy") {
                busySkips += 1;
                if (projectKey && isWorkspaceSourceBusy(db, { companyId: candidate.companyId, projectIds: [candidate.projectId!] })) {
                  busyProjects.add(projectKey);
                  const probes = busyProjectProbeIds.get(projectKey) ?? [];
                  probes.push(candidate.id);
                  busyProjectProbeIds.set(projectKey, probes);
                  if (isWorkspaceSourceGateHeld(db, { companyId: candidate.companyId, projectIds: [candidate.projectId!] })) {
                    busyProjectsWithInProcessGate.add(projectKey);
                  }
                }
              } else {
                nonBusyInspected += 1;
                usage = (await measure()) ?? usage;
              }
            }
            if (!progressed) break;
          }
        });

        if (!(usage && usage.usedPercent < config.lowWaterPercent)) {
          await runPressurePass();
          if (
            busyProjects.size > 0
            && nonBusyInspected < config.maxEvictionsPerSweep
            && busySkips < maxBusySkips
            && !(usage && usage.usedPercent < config.lowWaterPercent)
          ) {
            const retryableProjects = new Set<string>();
            for (const projectKey of busyProjects) {
              const [companyId, projectId] = projectKey.split(":");
              if (!companyId || !projectId) continue;
              if (isWorkspaceSourceGateHeld(db, { companyId, projectIds: [projectId] })) continue;
              if (nonBusyInspected > 0 || busyProjectsWithInProcessGate.has(projectKey)) {
                retryableProjects.add(projectKey);
              }
            }
            if (retryableProjects.size > 0) {
              for (const projectKey of retryableProjects) {
                busyProjects.delete(projectKey);
                for (const probeId of busyProjectProbeIds.get(projectKey) ?? []) {
                  seenIds.delete(probeId);
                  evictionBackoff.delete(probeId);
                }
              }
              await runPressurePass(retryableProjects);
            }
          }
        }
        if (usage && usage.usedPercent >= config.highWaterPercent) {
          // The volume is still over the mark: that obligation stays until it is not.
          pressureRetryAt = now().getTime() + PRESSURE_RETRY_MS;
          if (nonBusyInspected === 0 && busySkips === 0) {
            logger.warn({ event: "execution_workspace.disk_watermark_exhausted", usage, path: config.path },
              "volume is above the high-water mark and no idle worktree can be evicted");
          }
        }
      }

      if (passActive || rescanRequested || (nextPassAt !== null && nextPassAt <= startMs)) {
        if (!passActive) {
          passActive = true;
          rescanRequested = false;
          passDeadline = null;
          cursor = null;
        }
        nextPassAt = null;
        if (await withWorkspaceSweep(() => runPass(result, signal))) {
          result.passComplete = true;
          passActive = false;
          nextPassAt = passDeadline;
          passDeadline = null;
        }
      }
      result.usageAfter = await measure();
      return result;
    } finally {
      running = false;
    }
  }

  return {
    sweep: (signal?: AbortSignal) => outsideWorkspaceSourceScope(() => sweep(signal)),
    listCandidates,
    /** A producer changed a workspace or issue: inspect the table again (fairly, from the start). */
    workChanged() {
      rescanRequested = true;
      if (deps.retryCleanupFailed) cleanupDueAt = now().getTime();
    },
    /**
     * The next time a reconcile run has a real obligation: an unfinished pass,
     * a WIP/eviction/retry deadline, cleanup_failed retries, or volume pressure.
     * `null` means nothing is owed and the worker stays quiet.
     */
    nextDeadline(): number | null {
      const nowMs = now().getTime();
      if (passActive || rescanRequested) return nowMs;
      const deadlines = [nextPassAt, cleanupDueAt, pressureRetryAt].filter((at): at is number => at !== null);
      return deadlines.length ? Math.min(...deadlines) : null;
    },
    databaseWorkDue: () => databaseWorkDue(now().getTime()),
  };
}

export type IdleWorktreePressureCompactionResult = {
  inspected: number;
  compacted: number;
  removedDirs: number;
  reclaimedBytes: number;
  next: string | null;
};

/**
 * Under volume pressure, strip regenerable gitignored directories (such as
 * `packages/paperclip-runner/provider-assets`, `node_modules`, and Python/build
 * caches) from idle linked git worktrees while leaving every worktree, branch,
 * commit, and tracked or untracked source file intact. Uses keyset pagination
 * so successive pressure sweeps cover every retained worktree, and falls back
 * to direct removal on ENOSPC.
 */
export async function compactIdleWorktreesUnderPressure(
  db: Db,
  options: {
    dryRun: boolean;
    idleCutoff: Date;
    after?: string | null;
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<IdleWorktreePressureCompactionResult> {
  const limit = Math.max(1, options.limit ?? 50);
  const statuses = Object.keys(WATERMARK_EVICTION_STATUS_RANK);
  const statusList = sql.join(statuses.map(status => sql`${status}`), sql`, `);
  const rows = await db.execute<{ id: string; company_id: string; cwd: string }>(sql`
    SELECT ew.id, ew.company_id, ew.cwd
    FROM execution_workspaces ew
    JOIN issues i ON i.id = ew.source_issue_id AND i.company_id = ew.company_id
    WHERE ew.status IN ('active', 'idle', 'in_review')
      AND ew.closed_at IS NULL
      AND ew.mode = 'isolated_workspace'
      AND ew.strategy_type = 'git_worktree'
      AND ew.provider_type = 'git_worktree'
      AND ew.cwd IS NOT NULL
      AND (ew.metadata->'remoteWorkspace') IS NULL
      AND (ew.metadata->>'reopenPendingConsumption') IS DISTINCT FROM 'true'
      AND i.status IN (${statusList})
      AND NOT EXISTS (SELECT 1 FROM heartbeat_runs r WHERE r.company_id = ew.company_id
        AND r.id IN (i.checkout_run_id, i.execution_run_id) AND r.status IN ('queued', 'running'))
      AND greatest(ew.updated_at, ew.last_used_at, i.updated_at) <= ${options.idleCutoff.toISOString()}::timestamptz
      ${options.after ? sql`AND ew.id > ${options.after}::uuid` : sql``}
    ORDER BY ew.id ASC
    LIMIT ${limit + 1}`);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const result: IdleWorktreePressureCompactionResult = {
    inspected: 0,
    compacted: 0,
    removedDirs: 0,
    reclaimedBytes: 0,
    next: hasMore ? (page.at(-1)?.id ?? null) : null,
  };

  for (const row of page) {
    options.signal?.throwIfAborted();
    result.inspected += 1;
    if (!await isLinkedGitWorktree(row.cwd)) continue;
    const relativePaths = await findRegenerableWorkspaceDirs(row.cwd, { signal: options.signal }).catch(() => []);
    if (relativePaths.length === 0) continue;

    try {
      const outcome = await db.transaction(async tx => {
        const acquired = await tx.execute<{ locked: boolean }>(sql`
          select pg_try_advisory_xact_lock(hashtextextended(${`execution_workspace_lifecycle:${row.id}`}, 0)) as locked`);
        if (!acquired[0]?.locked) return null;
        const [fresh] = await tx.select().from(executionWorkspaces)
          .where(and(eq(executionWorkspaces.id, row.id), eq(executionWorkspaces.companyId, row.company_id)));
        if (
          !fresh
          || !fresh.cwd
          || fresh.closedAt !== null
          || !["active", "idle", "in_review"].includes(fresh.status)
          || !await isGitWorktreeCompactionSafe(tx, fresh, options.idleCutoff)
        ) {
          return null;
        }
        return removeWorkspaceDirsUnderPressure(fresh.cwd, relativePaths, {
          dryRun: options.dryRun,
          signal: options.signal,
        });
      });
      if (outcome && outcome.removedPaths.length > 0) {
        result.compacted += 1;
        result.removedDirs += outcome.removedPaths.length;
        result.reclaimedBytes += outcome.reclaimedBytes;
        logger.info({
          event: "execution_workspace.pressure_compaction",
          executionWorkspaceId: row.id,
          companyId: row.company_id,
          dryRun: options.dryRun,
          removedPaths: outcome.removedPaths,
          reclaimedBytes: outcome.reclaimedBytes,
        }, "Compacted regenerable directories in idle worktree under disk pressure");
      }
    } catch (error) {
      options.signal?.throwIfAborted();
      logger.warn({ err: error, executionWorkspaceId: row.id }, "idle worktree pressure compaction skipped");
    }
  }
  return result;
}

/** Read the disk watermark settings from the environment. */
export function readWorktreeDiskWatermarkConfig(defaultPath: string, env: NodeJS.ProcessEnv = process.env): WorktreeDiskWatermarkConfig {
  const number = (name: string, fallback: number, min = 0, max = Number.POSITIVE_INFINITY) => {
    const raw = env[name]?.trim();
    const value = Number(raw);
    return raw && Number.isFinite(value) && value >= min && value <= max ? value : fallback;
  };
  const defaults = DEFAULT_WORKTREE_DISK_WATERMARK;
  const highWaterPercent = number("PAPERCLIP_DISK_WATERMARK_HIGH_PERCENT", defaults.highWaterPercent, 1, 99);
  let lowWaterPercent = number("PAPERCLIP_DISK_WATERMARK_LOW_PERCENT", defaults.lowWaterPercent, 0, 99);
  if (lowWaterPercent >= highWaterPercent) lowWaterPercent = Math.max(0, highWaterPercent - 10);
  return {
    enabled: env.PAPERCLIP_DISK_WATERMARK_EVICTION_ENABLED?.trim() !== "false",
    dryRun: env.PAPERCLIP_DISK_WATERMARK_DRY_RUN?.trim() === "true",
    path: env.PAPERCLIP_DISK_WATERMARK_PATH?.trim() || defaultPath,
    highWaterPercent,
    lowWaterPercent,
    idleEvictionMs: number("PAPERCLIP_WORKTREE_IDLE_EVICTION_MINUTES", defaults.idleEvictionMs / 60_000) * 60_000,
    pressureMinIdleMs: number("PAPERCLIP_DISK_WATERMARK_MIN_IDLE_MINUTES", defaults.pressureMinIdleMs / 60_000) * 60_000,
    wipGraceMs: number("PAPERCLIP_WORKTREE_WIP_GRACE_MINUTES", defaults.wipGraceMs / 60_000) * 60_000,
    maxEvictionsPerSweep: Math.floor(number("PAPERCLIP_DISK_WATERMARK_MAX_EVICTIONS", defaults.maxEvictionsPerSweep, 1)),
    maxIdleEvictionsPerSweep: defaults.maxIdleEvictionsPerSweep,
    maxWipPerSweep: defaults.maxWipPerSweep,
    dropIgnoredOnTerminalTooLarge: env.PAPERCLIP_DISK_WATERMARK_DROP_IGNORED_ON_TERMINAL_TOO_LARGE?.trim() !== "false",
  };
}

/**
 * Register the disk watermark on the shared delivery-work coordinator.
 *
 * Triggers (see `doc/recoverable-disk-cleanup.md`):
 * - Producers: `workChanged()` is called when terminal-workspace work settles,
 *   which every issue status change (for example to `blocked`) and execution
 *   workspace write already signals. It starts a fresh fair pass.
 * - Deadlines: the service reports its real next obligation (an unfinished
 *   pass, the moment a workspace's WIP grace or idle window ends, a retry for
 *   a refused push or eviction, unrecovered `cleanup_failed` rows, or volume
 *   still above the high-water mark). With none, nothing is scheduled.
 * - Volume pressure: filesystems give no fill notification, so while the
 *   process has local activity (`hasLocalActivity`) the worker re-reads
 *   `statfs` every `probeIntervalMs`. That probe is one local syscall: no
 *   database query or network call runs unless the volume is above the
 *   high-water mark or one of the obligations above is due. An idle server
 *   cannot fill its volume, so the probe stops with the activity.
 */
export function registerWorktreeDiskWatermarkWork(
  coordinator: Pick<ReturnType<typeof createDeliveryWorkCoordinator>, "register">,
  service: Pick<ReturnType<typeof worktreeDiskWatermarkService>, "sweep" | "nextDeadline">,
  options: {
    probeIntervalMs: number;
    hasLocalActivity: () => boolean;
    onResult?: (result: WorktreeDiskWatermarkSweepResult) => void;
  },
) {
  let next: number | null = Date.now();
  const worker = coordinator.register(DELIVERY_QUEUES.worktreeDiskWatermark, {
    retryMs: WATERMARK_RETRY_MS,
    run: async signal => {
      options.onResult?.(await service.sweep(signal));
    },
    hasPending: async () => {
      const deadline = service.nextDeadline();
      const probe = options.hasLocalActivity() ? Date.now() + options.probeIntervalMs : null;
      next = deadline === null ? probe : probe === null ? deadline : Math.min(deadline, probe);
      return false;
    },
    nextRunAt: () => next,
  });
  return worker;
}
