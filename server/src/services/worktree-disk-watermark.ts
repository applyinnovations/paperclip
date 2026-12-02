import { promises as fs } from "node:fs";
import { and, eq, sql } from "drizzle-orm";
import { executionWorkspaces, type Db } from "@paperclipai/db";
import type { GitHubTokenProfile } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import type { StorageService } from "../storage/types.js";
import { agentGitHubTokenProfile, createIssueGitRemoteAuthProvider, type GitRemoteAuthProvider } from "./git-credentials.js";
import { expireReconstructableGitWorkspace, isGitWorkspaceExpirationEligible, type GitExpirationResult } from "./git-workspace-expiration.js";
import { withExecutionWorkspaceLifecycleLock } from "./execution-workspace-lifecycle-lock.js";
import { persistWorkspaceWip, type WorkspaceWipReason, type WorkspaceWipResult } from "./workspace-wip-persistence.js";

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
};

/** Eviction order: lower rank goes first. Statuses not listed are never evicted. */
export const WATERMARK_EVICTION_STATUS_RANK: Record<string, number> = {
  done: 0, cancelled: 0, backlog: 1, blocked: 2, in_review: 3,
};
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
  sourceIssueId: string;
  issueStatus: string;
  issueIdentifier: string | null;
  assigneeAgentId: string | null;
  lastActivityAt: Date;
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
  retryCleanupFailed?: (limit: number, signal?: AbortSignal) => Promise<{ retried: number; recovered: number }>;
  /** Enforces the log directory byte budgets. */
  enforceLogBudgets?: () => Promise<{ removedFiles: number; removedBytes: number }>;
  now?: () => Date;
};

const LOG_BUDGET_INTERVAL_MS = 10 * 60 * 1000;
const WIP_CACHE_LIMIT = 4096;
const EVICTION_RETRY_MS = 60 * 60 * 1000;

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
  // Workspaces that could not be evicted, kept out of the next sweeps until the
  // retry time. Without it, the same unevictable oldest rows would fill every
  // page and starve the rest of the table.
  const evictionBackoff = new Map<string, number>();
  let lastLogBudgetAt = 0;
  let running = false;

  async function listEvictionCandidates(input: { idleBefore: Date; limit: number }) {
    const nowMs = now().getTime();
    for (const [id, until] of evictionBackoff) if (until <= nowMs) evictionBackoff.delete(id);
    const rows = await listCandidates({ statuses: Object.keys(WATERMARK_EVICTION_STATUS_RANK), idleBefore: input.idleBefore,
      limit: input.limit, ranked: true, exclude: [...evictionBackoff.keys()] });
    return rows;
  }

  async function listCandidates(input: { statuses: string[]; idleBefore: Date; limit: number; ranked: boolean; exclude?: string[] }) {
    if (input.statuses.length === 0 || input.limit <= 0) return [];
    const exclude = input.exclude?.length
      ? sql`AND NOT (ew.id = ANY(${`{${input.exclude.join(",")}}`}::uuid[]))` : sql``;
    const statusList = sql.join(input.statuses.map(status => sql`${status}`), sql`, `);
    const rank = sql.raw(`CASE i.status ${Object.entries(WATERMARK_EVICTION_STATUS_RANK)
      .map(([status, value]) => `WHEN '${status}' THEN ${value}`).join(" ")} ELSE 9 END`);
    const rows = await db.execute<{ id: string; company_id: string; source_issue_id: string; issue_status: string;
      identifier: string | null; assignee_agent_id: string | null; last_activity_at: string | Date }>(sql`
      SELECT ew.id, ew.company_id, ew.source_issue_id, i.status AS issue_status, i.identifier, i.assignee_agent_id,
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
        AND NOT EXISTS (SELECT 1 FROM heartbeat_runs r WHERE r.company_id = ew.company_id
          AND r.id IN (i.checkout_run_id, i.execution_run_id) AND r.status IN ('queued', 'running'))
        AND greatest(ew.updated_at, ew.last_used_at, i.updated_at) <= ${input.idleBefore.toISOString()}::timestamptz
        ${exclude}
      ORDER BY ${input.ranked ? sql`${rank}, ` : sql``}last_activity_at ASC, ew.id ASC
      LIMIT ${input.limit}`);
    return rows.map((row): WatermarkCandidate => ({
      id: row.id, companyId: row.company_id, sourceIssueId: row.source_issue_id, issueStatus: row.issue_status,
      issueIdentifier: row.identifier, assigneeAgentId: row.assignee_agent_id, lastActivityAt: new Date(row.last_activity_at),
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
    signal?: AbortSignal): Promise<WorkspaceWipResult | null> {
    const snapshot = await loadWorkspace(candidate.id);
    if (!snapshot?.cwd || !snapshot.repoUrl || !snapshot.branchName) return null;
    if (!await fs.lstat(snapshot.cwd).then(stat => stat.isDirectory(), () => false)) return null;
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
      if (!await isGitWorkspaceExpirationEligible(tx, fresh, now(), idleCutoff)) return null;
      return persistWip({
        cwd: fresh.cwd!, repoUrl: fresh.repoUrl!, branchName: fresh.branchName!, baseRef: fresh.baseRef,
        issueIdentifier: candidate.issueIdentifier, tokenProfile, reason, resolveGitAuth: resolveGitAuth(fresh), signal,
      });
    }).catch((error: unknown) => {
      signal?.throwIfAborted();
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
    result: WorktreeDiskWatermarkSweepResult, signal?: AbortSignal) {
    result.inspected += 1;
    const wip = await persistCandidateWip(candidate, reason, idleCutoff, signal);
    if (wip && !["already_on_remote", "pushed", "pushed_wip_branch"].includes(wip.outcome)) result.wipSkipped += 1;
    else if (wip && wip.outcome !== "already_on_remote") result.wipPersisted += 1;
    const workspace = await loadWorkspace(candidate.id);
    if (!workspace || !["active", "idle", "in_review"].includes(workspace.status)) return;
    let expiration: GitExpirationResult;
    try {
      expiration = await expire(db, workspace, {
        dryRun: config.dryRun, expireBase: false, now: now(), signal, idleCutoff,
        restorePoint: deps.restorePoints ? { storage: deps.restorePoints.storage, notBefore: new Date(0),
          keyDurable: deps.restorePoints.keyDurable } : undefined,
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
    } else {
      if (evictionBackoff.size >= WIP_CACHE_LIMIT) evictionBackoff.delete(evictionBackoff.keys().next().value!);
      evictionBackoff.set(candidate.id, now().getTime() + EVICTION_RETRY_MS);
      const key = expiration.skipReason ?? (config.dryRun ? "dry_run" : "not_expired");
      result.skipped[key] = (result.skipped[key] ?? 0) + 1;
    }
    logger.info({ event: "execution_workspace.disk_watermark_eviction", executionWorkspaceId: candidate.id,
      companyId: candidate.companyId, issueId: candidate.sourceIssueId, issueStatus: candidate.issueStatus, reason,
      dryRun: config.dryRun, wipOutcome: wip?.outcome ?? null, ...expiration }, "Worktree eviction inspected");
  }

  async function sweep(signal?: AbortSignal): Promise<WorktreeDiskWatermarkSweepResult> {
    const result: WorktreeDiskWatermarkSweepResult = { usageBefore: null, usageAfter: null, pressure: false, inspected: 0,
      evicted: 0, reclaimedBytes: 0, wipPersisted: 0, wipSkipped: 0, skipped: {}, cleanupFailedRetried: 0,
      cleanupFailedRecovered: 0, logBudget: null };
    if (!config.enabled || running) return result;
    running = true;
    try {
      const measure = () => readUsage(config.path).catch((error: unknown) => {
        logger.warn({ err: error, path: config.path }, "disk watermark could not read volume usage");
        return null;
      });
      result.usageBefore = await measure();
      result.pressure = (result.usageBefore?.usedPercent ?? 0) >= config.highWaterPercent;

      // Logs first: they are the cheapest bytes to free and never need a restore.
      if (deps.enforceLogBudgets && (result.pressure || now().getTime() - lastLogBudgetAt >= LOG_BUDGET_INTERVAL_MS)) {
        lastLogBudgetAt = now().getTime();
        result.logBudget = await deps.enforceLogBudgets().catch((error: unknown) => {
          logger.warn({ err: error }, "log byte budget enforcement failed");
          return null;
        });
      }
      if (deps.retryCleanupFailed) {
        const retried = await deps.retryCleanupFailed(10, signal).catch((error: unknown) => {
          signal?.throwIfAborted();
          logger.warn({ err: error }, "cleanup_failed workspace retry failed");
          return { retried: 0, recovered: 0 };
        });
        result.cleanupFailedRetried = retried.retried;
        result.cleanupFailedRecovered = retried.recovered;
      }

      const evicting = new Set<string>();
      if (result.pressure) {
        const idleCutoff = new Date(now().getTime() - config.pressureMinIdleMs);
        let usage = result.usageBefore;
        const candidates = await listEvictionCandidates({ idleBefore: idleCutoff, limit: config.maxEvictionsPerSweep });
        for (const candidate of candidates) {
          signal?.throwIfAborted();
          if (usage && usage.usedPercent < config.lowWaterPercent) break;
          evicting.add(candidate.id);
          await evict(candidate, "watermark_eviction", idleCutoff, result, signal);
          usage = (await measure()) ?? usage;
        }
        if (usage && usage.usedPercent >= config.highWaterPercent && candidates.length === 0) {
          logger.warn({ event: "execution_workspace.disk_watermark_exhausted", usage, path: config.path },
            "volume is above the high-water mark and no idle worktree can be evicted");
        }
      } else if (config.idleEvictionMs > 0) {
        const idleCutoff = new Date(now().getTime() - config.idleEvictionMs);
        for (const candidate of await listEvictionCandidates({ idleBefore: idleCutoff, limit: config.maxIdleEvictionsPerSweep })) {
          signal?.throwIfAborted();
          evicting.add(candidate.id);
          await evict(candidate, "idle_eviction", idleCutoff, result, signal);
        }
      }

      // Persist WIP for blocked issues and finished runs even when their
      // worktree stays on disk, so the work survives and later eviction is free.
      if (config.wipGraceMs > 0 && config.maxWipPerSweep > 0) {
        const idleCutoff = new Date(now().getTime() - config.wipGraceMs);
        for (const candidate of await listCandidates({ statuses: WIP_STATUSES, idleBefore: idleCutoff,
          limit: config.maxWipPerSweep + evicting.size, ranked: false })) {
          signal?.throwIfAborted();
          if (evicting.has(candidate.id)) continue;
          const wip = await persistCandidateWip(candidate, candidate.issueStatus === "blocked" ? "blocked" : "run_ended", idleCutoff, signal);
          if (wip && ["pushed", "pushed_wip_branch"].includes(wip.outcome)) result.wipPersisted += 1;
          else if (wip && wip.outcome !== "already_on_remote") result.wipSkipped += 1;
        }
      }
      result.usageAfter = await measure();
      return result;
    } finally {
      running = false;
    }
  }

  return { sweep, listCandidates };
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
  };
}

/**
 * Run the disk watermark sweep on a fixed interval. The sweep never overlaps
 * itself; `stop()` aborts an in-flight sweep and waits for it to settle.
 */
export function startWorktreeDiskWatermarkWorker(input: {
  service: Pick<ReturnType<typeof worktreeDiskWatermarkService>, "sweep">;
  intervalMs: number;
  canRun: () => boolean;
  onResult?: (result: WorktreeDiskWatermarkSweepResult) => void;
}) {
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let current: Promise<void> | null = null;
  const controller = new AbortController();
  const tick = () => {
    timer = null;
    if (stopped) return;
    current = (async () => {
      if (!input.canRun()) return;
      try {
        input.onResult?.(await input.service.sweep(controller.signal));
      } catch (error) {
        if (!controller.signal.aborted) logger.warn({ err: error }, "disk watermark sweep failed; the next tick retries");
      }
    })().finally(() => {
      current = null;
      if (!stopped) {
        timer = setTimeout(tick, input.intervalMs);
        timer.unref?.();
      }
    });
  };
  timer = setTimeout(tick, Math.min(input.intervalMs, 5_000));
  timer.unref?.();
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      controller.abort();
      await current?.catch(() => undefined);
    },
  };
}
