import { ifGitFails } from "@paperclipai/adapter-utils/server-git";
import { captureGitWorkspaceContents, assertGitWorkspaceContentsUnchanged, readManagedCheckoutContents, selectRestoredProjectRepositories, type ManagedCheckoutContents } from "./git-workspace-contents.js";
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { acquireGitExpirationLocks } from "./git-workspace-expiration-locks.js";
import { logger } from "../middleware/logger.js";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { executionWorkspaces, issues, heartbeatRuns, nativeRunFinalizations, environmentLeases,
  workspaceRuntimeServices, issueRecoveryActions, projectWorkspaces, workspaceOperations, withDedicatedDbConnection, type Db } from "@paperclipai/db";
import { createIssueGitRemoteAuthProvider } from "./git-credentials.js";
import type { StorageService } from "../storage/types.js";
import { TASK_DIRECTORY_RETENTION_KEY } from "./isolated-task-directory-snapshot.js";
import { currentRestorePointSnapshot, measureRestorePointIgnoredBytes, RestorePointSkip, type RestorePointLimits } from "./git-restore-point.js";
import { abandonGitRestorePoint, abandonGitRestorePointsByKey, activateGitRestorePoints, restorePointHistoryUnchanged, restorePointSnapshotMatches, storeGitRestorePoint } from "./git-restore-point-storage.js";
import { verifiedRecordedIsolatedRemoteSource } from "./isolated-remote-workspace-source.js";
import { retainCurrentWorkspaceSource, withWorkspaceSourceLocks } from "./workspace-source-lock.js";
import { localWorkspaceSourcePaths } from "./execution-workspace-source-roots.js";
import { managedProjectCheckoutName } from "./managed-project-checkout-name.js";
import { nestedRepositoryBaseCandidates } from "./nested-repository-worktrees.js";
import type { GitRemoteAuthProvider } from "./git-credentials.js";
import { workspaceExportCauses } from "./workspace-recovery-source.js";
import { notifyArchivedWorkspaceDependencyRecovery } from "./issue-recovery-notifications.js";
import { assertReproducibleGitFiles, assertReproducibleBaseGitStorage, assertReproducibleManagedCheckout, provenManagedCheckoutHistory, inspectGitCacheRecipe, inspectGitCacheRecipeForRestorePoint, readGitCacheRestoration, GIT_CACHE_RESTORATION_SCHEMA_V2,
  verifyRemoteGitCommit, gitCacheExpirationLockLocations, recoverGitCacheExpirationLocks, GitCacheRestorationFailure, type ManagedCheckoutProver, gitCacheCommand, readGitCacheExpiration, finishGitCacheTrash, type GitCacheExpiration, type GitCacheRestoration, GIT_CACHE_RESTORATION_KEY, GIT_CACHE_EXPIRATION_REASON } from "./git-workspace-restoration.js";

export async function allocatedBytes(target: string, shouldContinue: () => boolean): Promise<number> {
  if (!shouldContinue()) throw new Error("scan_stopped");
  const entry = await fs.lstat(target);
  if (!entry.isDirectory() && !entry.isFile() && !entry.isSymbolicLink()) throw new Error("unsupported_filesystem_entry");
  let bytes = entry.blocks * 512;
  if (entry.isDirectory()) for (const name of await fs.readdir(target)) bytes += await allocatedBytes(path.join(target, name), shouldContinue);
  return bytes;
}
export function gitExpirationSkipReason(error: unknown) {
  if (error instanceof GitCacheRestorationFailure) return "upstream_commit_unverified";
  return error instanceof Error && /^[a-z][a-z_]+$/.test(error.message) ? error.message : "inspection_failed";
}
const skipReason = gitExpirationSkipReason;

export function withAnonymousGitFallback(provider: GitRemoteAuthProvider): GitRemoteAuthProvider {
  return async (remoteUrl) => provider(remoteUrl).catch(() => null);
}

function expirationGitAuth(db: Db, workspace: Workspace) {
  return withAnonymousGitFallback(createIssueGitRemoteAuthProvider(db, workspace.companyId, workspace.sourceIssueId!));
}

const EXPIRATION_KEY = "gitCacheExpiration";
const DAY_MS = 24 * 60 * 60 * 1000;
type Workspace = typeof executionWorkspaces.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Expiration = GitCacheExpiration;
export type GitExpirationFailure = { name: string; code: string | null; at: string | null; stderr: string | null };

export type GitExpirationResult = { candidate: boolean; expired: boolean; reclaimedBytes: number;
  candidateBytes: number; baseExpired: boolean; skipReason: string | null; restorePoint: boolean;
  restorePointReduced?: boolean; droppedIgnoredBytes?: number; consumerBlocker?: string; failure?: GitExpirationFailure };

function redactGitOutput(text: string) {
  return text.replace(/:\/\/[^@\s/]+@/g, "://<redacted>@")
    .replace(/(authorization|token|password|secret)(\s*[:=]\s*)[^\n]*/gi, "$1$2<redacted>");
}

function recordSkip(result: GitExpirationResult, error: unknown) {
  result.skipReason = error instanceof RestorePointSkip ? error.reason : skipReason(error);
  if (result.skipReason === "inspection_failed") result.failure = describeGitExpirationFailure(error);
}

export function describeGitExpirationFailure(error: unknown): GitExpirationFailure {
  if (!(error instanceof Error)) return { name: typeof error, code: null, at: null, stderr: null };
  const details = error as Error & { code?: unknown; stderr?: unknown };
  const frame = error.stack?.split("\n").slice(1).map(line => line.trim()).find(line => line.startsWith("at ")) ?? null;
  const stderr = typeof details.stderr === "string" ? details.stderr : Buffer.isBuffer(details.stderr) ? details.stderr.toString("utf8") : "";
  return {
    name: error.name,
    code: details.code === undefined || details.code === null ? null : String(details.code),
    at: frame ? frame.slice(0, 300) : null,
    stderr: stderr.trim() ? redactGitOutput(stderr.trim()).slice(0, 500) : null,
  };
}

export type GitRestorePointExpirationOptions = {
  storage: StorageService;
  notBefore: Date;
  keyDurable: boolean;
  limits?: Partial<RestorePointLimits>;
  /**
   * Under volume pressure on a terminal (`done`/`cancelled`) issue tree, retry
   * `restore_point_too_large` without ignored files while preserving all
   * tracked, dirty, and untracked changes.
   */
  dropIgnoredOnTooLarge?: boolean;
};

const RESTORE_POINT_RELAXABLE = new Set(["dirty_or_untracked_files", "unique_ignored_files", "unique_original_head",
  "unique_reflog_commits", "upstream_commit_unverified", "unpushed_managed_checkout"]);
const CHECKOUT_RESTORE_POINT_RELAXABLE = new Set(["dirty_or_untracked_files", "unpushed_managed_checkout", "unique_ignored_files",
  "unique_original_head", "unique_reflog_commits"]);

type CheckoutRestorePointNeed = { headOnRemote: boolean; path: string; repoUrl: string };

async function restorePointBoundary(cwd: string, repoUrl: string, headOnRemote: boolean, auth: GitRemoteAuthProvider, signal?: AbortSignal) {
  const head = (await gitCacheCommand(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], signal)).trim();
  if (headOnRemote) return [head];
  const upstream = await gitCacheCommand(cwd, ["rev-parse", "--verify", "-q", "refs/remotes/origin/HEAD"], signal)
    .catch(ifGitFails(() => ""));
  const tip = upstream.trim();
  if (!tip) return [];
  const base = (await gitCacheCommand(cwd, ["merge-base", "HEAD", tip], signal).catch(ifGitFails(() => ""))).trim();
  if (!/^[a-f0-9]{40}$/.test(base)) return [];
  try { await verifyRemoteGitCommit(repoUrl, base, auth, signal); return [base]; }
  catch (error) { if (signal?.aborted) throw error; return []; }
}

/** Re-read the whole tree and every runtime/recovery consumer immediately before deletion. */
export function expirationScope(workspace: Workspace) {
  // Each binding is a separate index probe. A single OR over all bindings made
  // PostgreSQL read every company run and decode its context JSON. Each key set
  // is passed as an array so the planner probes the index instead of hashing a
  // full scan; it does not count the cost of reading TOASTed contexts. The legacy
  // context expressions match the heartbeat_runs expression indexes exactly,
  // and the key test matches the partial workspace index predicate;
  // ->> yields NULL for non-object contexts, so those rows stay unmatched there
  // and can still match through an independent native binding. The UNION
  // removes duplicate IDs, so the outer primary-key probe keeps each run once.
  const companyRuns = sql`SELECT id FROM ${heartbeatRuns} WHERE company_id = ${workspace.companyId}`;
  return sql`
    WITH RECURSIVE tree AS (
      SELECT id, status, completed_at, cancelled_at, updated_at FROM ${issues}
      WHERE company_id = ${workspace.companyId} AND id = ${workspace.sourceIssueId}
      UNION
      SELECT c.id, c.status, c.completed_at, c.cancelled_at, c.updated_at FROM ${issues} c
      JOIN tree p ON c.parent_id = p.id WHERE c.company_id = ${workspace.companyId}
    ), bound AS (
      SELECT id, status, updated_at, checkout_run_id, execution_run_id FROM ${issues}
      WHERE company_id = ${workspace.companyId} AND execution_workspace_id = ${workspace.id}
    ), relevant_runs AS (
      SELECT r.id, r.status, r.created_at, r.started_at, r.finished_at, r.controller_lease_expires_at
      FROM ${heartbeatRuns} r WHERE r.company_id = ${workspace.companyId} AND r.id = ANY(ARRAY(
        ${companyRuns} AND issue_id = ANY(ARRAY(SELECT id FROM tree UNION SELECT id FROM bound))
        UNION ${companyRuns} AND native_issue_id = ANY(ARRAY(SELECT id FROM tree UNION SELECT id FROM bound))
        UNION SELECT unnest(ARRAY[checkout_run_id, execution_run_id]) FROM bound
        UNION ${companyRuns} AND (context_snapshot ->> 'issueId') = ANY(ARRAY(SELECT id::text FROM tree))
        UNION ${companyRuns} AND (context_snapshot ->> 'taskId') = ANY(ARRAY(SELECT id::text FROM tree))
        UNION ${companyRuns} AND context_snapshot ? 'executionWorkspaceId'
          AND (context_snapshot ->> 'executionWorkspaceId') = ${workspace.id}
      ))
    )`;
}

function issueUsesWorkspace(workspace: Pick<Workspace, "id" | "sourceIssueId">) {
  return sql`(${issues.id} = ${workspace.sourceIssueId} OR ${issues.executionWorkspaceId} = ${workspace.id}
    OR (${issues.workspaceSelection}->'selection'->>'kind' = 'existing'
      AND ${issues.workspaceSelection}->'selection'->>'workspaceId' = ${workspace.id})
    OR (${issues.workspacePendingSelection}->'intent'->'selection'->>'kind' = 'existing'
      AND ${issues.workspacePendingSelection}->'intent'->'selection'->>'workspaceId' = ${workspace.id}))`;
}

export async function listIssuesUsingGitWorkspace(db: Db | Tx, workspace: Pick<Workspace, "id" | "companyId" | "sourceIssueId">, issueIds: string[]) {
  if (issueIds.length === 0) return new Set<string>();
  const rows = await db.select({ id: issues.id }).from(issues)
    .where(and(eq(issues.companyId, workspace.companyId), inArray(issues.id, issueIds), issueUsesWorkspace(workspace)));
  return new Set(rows.map(row => row.id));
}

export async function gitWorkspaceLastActivityAt(db: Db | Tx, workspace: Workspace): Promise<Date | null> {
  if (!workspace.sourceIssueId) return null;
  const rows = await db.execute<{ at: string | Date | null }>(sql`${expirationScope(workspace)}
    SELECT greatest(
      (SELECT max(updated_at) FROM tree),
      (SELECT max(updated_at) FROM bound),
      (SELECT max(greatest(created_at, started_at, finished_at)) FROM relevant_runs)
    ) AS at`);
  const at = rows[0]?.at;
  return at ? new Date(at) : null;
}

export async function gitWorkspaceExpirationBlocker(
  tx: Tx,
  workspace: Workspace,
  now: Date,
  idleCutoff?: Date,
  options: { closedSiblingsAllowed?: boolean; terminalGraceMs?: number } = {},
): Promise<string | null> {
  if (workspace.metadata?.reopenPendingConsumption === true || workspace.metadata?.remoteWorkspaceMigration != null) {
    return "workspace_metadata";
  }
  const siblingBlocks = options.closedSiblingsAllowed
    ? sql`AND (other.status NOT IN ('archived', 'cleanup_failed') OR other.closed_at IS NULL
        OR other.metadata->${TASK_DIRECTORY_RETENTION_KEY}->>'removed' = 'false')`
    : sql``;
  const terminalGraceMs = options.terminalGraceMs ?? DAY_MS;
  const terminalTree = sql`(NOT EXISTS (SELECT 1 FROM tree WHERE status NOT IN ('done', 'cancelled'))
    AND NOT EXISTS (SELECT 1 FROM bound WHERE status NOT IN ('done', 'cancelled')))`;
  const exportCausesList = sql.join(workspaceExportCauses.map(cause => sql`${cause}`), sql`, `);
  const closedTree = idleCutoff ? sql`
      NOT EXISTS (SELECT 1 FROM tree WHERE updated_at > ${idleCutoff.toISOString()}::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM bound WHERE updated_at > ${idleCutoff.toISOString()}::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM relevant_runs WHERE greatest(created_at, started_at, finished_at) > ${idleCutoff.toISOString()}::timestamptz)` : sql`
      NOT EXISTS (SELECT 1 FROM ${issues} WHERE ${issues.companyId} = ${workspace.companyId}
        AND ${issues.id} IN (SELECT id FROM tree) AND ${issueUsesWorkspace(workspace)}
        AND (${issues.status} NOT IN ('done', 'cancelled')
          ${terminalGraceMs > 0 ? sql`OR coalesce(CASE WHEN ${issues.status} = 'done' THEN ${issues.completedAt} ELSE ${issues.cancelledAt} END, ${issues.updatedAt}) > ${new Date(now.getTime() - terminalGraceMs).toISOString()}::timestamptz` : sql``}))
      AND NOT EXISTS (SELECT 1 FROM ${issues} WHERE company_id = ${workspace.companyId}
        AND execution_workspace_id = ${workspace.id} AND status NOT IN ('done', 'cancelled'))`;
  const recoveryActionBlocks = idleCutoff
    ? sql`(cause = 'native_workspace_finalization_owner_unverified'
        OR evidence->'systemRecovery'->>'state' IN ('scheduled', 'running', 'awaiting_evidence')
        OR evidence->'workspaceRecovery'->>'status' IN ('queued', 'recovering')
        OR (NOT ${terminalTree} AND cause IN (${exportCausesList})))`
    : sql`(cause = 'native_workspace_finalization_owner_unverified'
        OR evidence->'systemRecovery'->>'state' IN ('scheduled', 'running', 'awaiting_evidence'))`;
  const finalizationBlocks = idleCutoff
    ? sql`(f.lease_owner IS NOT NULL
        OR f.phase NOT IN ('committed', 'terminal_failure')
        OR (NOT ${terminalTree} AND (
          f.next_attempt_at IS NOT NULL
          OR (f.phase = 'terminal_failure' AND f.recovery_state IS NOT NULL AND f.recovery_state <> 'blocked')
        )))`
    : sql`(f.lease_owner IS NOT NULL OR f.phase NOT IN ('committed', 'terminal_failure'))`;
  const rows = await tx.execute<{ blocker: string | null }>(sql`${expirationScope(workspace)}
    SELECT CASE
      WHEN EXISTS (SELECT 1 FROM ${executionWorkspaces} other WHERE other.id <> ${workspace.id}
        AND (other.cwd = ${workspace.cwd} OR other.provider_ref = ${workspace.cwd}
          OR left(other.cwd, length(${workspace.cwd}) + 1) = ${workspace.cwd} || '/') ${siblingBlocks})
      THEN 'sibling_workspace'
      WHEN EXISTS (SELECT 1 FROM ${projectWorkspaces} WHERE cwd = ${workspace.cwd}
        OR left(cwd, length(${workspace.cwd}) + 1) = ${workspace.cwd} || '/')
      THEN 'project_workspace'
      WHEN NOT EXISTS (SELECT 1 FROM tree)
      THEN 'missing_issue_tree'
      WHEN NOT (${closedTree})
      THEN 'recent_or_open_tree'
      WHEN EXISTS (SELECT 1 FROM relevant_runs WHERE status NOT IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')
        OR finished_at IS NULL OR controller_lease_expires_at > now())
      THEN 'live_run'
      WHEN EXISTS (SELECT 1 FROM ${issueRecoveryActions} WHERE company_id = ${workspace.companyId}
        AND source_issue_id IN (SELECT id FROM tree) AND status IN ('active', 'escalated')
        AND ${recoveryActionBlocks})
      THEN 'recovery_action'
      WHEN EXISTS (SELECT 1 FROM ${nativeRunFinalizations} f WHERE f.company_id = ${workspace.companyId}
        AND (f.issue_id IN (SELECT id FROM tree) OR f.run_id IN (SELECT id FROM relevant_runs))
        AND ${finalizationBlocks})
      THEN 'unsettled_finalization'
      WHEN EXISTS (SELECT 1 FROM ${environmentLeases} l WHERE l.company_id = ${workspace.companyId}
        AND (l.execution_workspace_id = ${workspace.id} OR l.heartbeat_run_id IN (SELECT id FROM relevant_runs))
        AND (l.status = 'pending_cleanup' OR l.cleanup_status = 'failed' OR l.metadata ? 'nativeWorkspaceExportResume'
          OR (l.released_at IS NULL AND NOT coalesce(l.status = 'retained' AND l.lease_policy = 'reuse_by_environment' AND l.cleanup_status = 'success', false))))
      THEN 'environment_lease'
      WHEN EXISTS (SELECT 1 FROM ${workspaceOperations} o WHERE o.company_id = ${workspace.companyId}
        AND o.execution_workspace_id = ${workspace.id} AND o.phase = 'remote_workspace_migration'
        AND (o.status IN ('running', 'pending') OR o.metadata->>'uncertain' = 'true'
          OR (o.status = 'failed' AND o.metadata ? 'lastFailure' AND o.metadata->'retiredSave' IS NULL)))
      THEN 'workspace_migration'
      WHEN EXISTS (SELECT 1 FROM ${workspaceRuntimeServices} WHERE company_id = ${workspace.companyId}
        AND (execution_workspace_id = ${workspace.id} OR cwd = ${workspace.cwd}
          OR left(cwd, length(${workspace.cwd}) + 1) = ${workspace.cwd} || '/') AND status <> 'stopped')
      THEN 'runtime_service'
      ELSE NULL
    END AS blocker`);
  return rows[0]?.blocker ?? null;
}

export async function isGitWorkspaceExpirationEligible(tx: Tx, workspace: Workspace, now: Date, idleCutoff?: Date,
  options: { closedSiblingsAllowed?: boolean; terminalGraceMs?: number } = {}) {
  return (await gitWorkspaceExpirationBlocker(tx, workspace, now, idleCutoff, options)) === null;
}

/**
 * Stricter-than-active guard for removing regenerable gitignored directories
 * (such as `provider-assets`, `node_modules`, build caches) from an idle
 * linked git worktree under disk pressure. The worktree, branch, commits, and
 * every tracked or untracked source file remain untouched; only live runs,
 * active leases, active finalizers, in-flight cleanup/migrations, recent
 * activity, or running services block compaction.
 */
export async function isGitWorktreeCompactionSafe(
  tx: Tx,
  workspace: Workspace,
  idleCutoff: Date,
): Promise<boolean> {
  if (!workspace.sourceIssueId || !workspace.cwd) return false;
  if (workspace.metadata?.reopenPendingConsumption === true || workspace.metadata?.remoteWorkspaceMigration != null) {
    return false;
  }
  const rows = await tx.execute<{ allowed: boolean }>(sql`${expirationScope(workspace)}
    SELECT (
      EXISTS (SELECT 1 FROM tree)
      AND NOT EXISTS (SELECT 1 FROM ${projectWorkspaces} WHERE cwd = ${workspace.cwd}
        OR left(cwd, length(${workspace.cwd}) + 1) = ${workspace.cwd} || '/')
      AND NOT EXISTS (SELECT 1 FROM tree WHERE updated_at > ${idleCutoff.toISOString()}::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM bound WHERE updated_at > ${idleCutoff.toISOString()}::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM relevant_runs WHERE greatest(created_at, started_at, finished_at) > ${idleCutoff.toISOString()}::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM relevant_runs WHERE status NOT IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')
        OR finished_at IS NULL OR controller_lease_expires_at > now())
      AND NOT EXISTS (SELECT 1 FROM ${nativeRunFinalizations} f WHERE f.company_id = ${workspace.companyId}
        AND (f.issue_id IN (SELECT id FROM tree) OR f.run_id IN (SELECT id FROM relevant_runs))
        AND f.lease_owner IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM ${environmentLeases} l WHERE l.company_id = ${workspace.companyId}
        AND (l.execution_workspace_id = ${workspace.id} OR l.heartbeat_run_id IN (SELECT id FROM relevant_runs))
        AND (l.metadata->>'pendingCleanupInFlight' = 'true'
          OR (l.released_at IS NULL AND NOT coalesce(l.status = 'retained' AND l.lease_policy = 'reuse_by_environment' AND l.cleanup_status = 'success', false))))
      AND NOT EXISTS (SELECT 1 FROM ${workspaceOperations} o WHERE o.company_id = ${workspace.companyId}
        AND o.execution_workspace_id = ${workspace.id} AND o.phase = 'remote_workspace_migration'
        AND o.status IN ('running', 'pending'))
      AND NOT EXISTS (SELECT 1 FROM ${workspaceRuntimeServices} WHERE company_id = ${workspace.companyId}
        AND (execution_workspace_id = ${workspace.id} OR cwd = ${workspace.cwd}
          OR left(cwd, length(${workspace.cwd}) + 1) = ${workspace.cwd} || '/') AND status <> 'stopped')
    ) AS allowed`);
  return rows[0]?.allowed === true;
}

async function isTerminalGitWorkspaceTree(tx: Tx, workspace: Workspace) {
  const rows = await tx.execute<{ terminal: boolean }>(sql`${expirationScope(workspace)}
    SELECT (
      EXISTS (SELECT 1 FROM tree)
      AND NOT EXISTS (SELECT 1 FROM tree WHERE status NOT IN ('done', 'cancelled'))
      AND NOT EXISTS (SELECT 1 FROM ${issues} WHERE company_id = ${workspace.companyId}
        AND execution_workspace_id = ${workspace.id} AND status NOT IN ('done', 'cancelled'))
    ) AS terminal`);
  return rows[0]?.terminal === true;
}

export function hasPendingGitExpiration(workspace: Workspace) {
  const state = workspace.metadata?.[EXPIRATION_KEY] as Expiration | undefined;
  return state?.schema === "paperclip.git-cache-expiration.v1" && !state.completed;
}

async function exists(target: string) {
  return fs.lstat(target).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return false; throw error; });
}

/** Each ref/reflog object must be recoverable, and no other checkout may consume the base. */
async function inspectBase(db: Db, workspace: Workspace, signal?: AbortSignal, allowCurrentWorktree = false) {
  const recipe = readGitCacheRestoration(workspace)!;
  if (recipe.sourceKind !== "isolated_remote") throw new Error("shared_base_preserved");
  const other = await db.select().from(executionWorkspaces).where(and(ne(executionWorkspaces.id, workspace.id),
    sql`(${executionWorkspaces.metadata}->'isolatedRemoteSource'->>'companyId' = ${workspace.companyId}
      AND ${executionWorkspaces.metadata}->'isolatedRemoteSource'->>'issueId' = ${workspace.sourceIssueId})
      OR ${executionWorkspaces.cwd} = ${recipe.sourcePath} OR ${executionWorkspaces.providerRef} = ${recipe.sourcePath}`));
  if (other.some(row => !["archived", "cleanup_failed"].includes(row.status)
    || !readGitCacheRestoration(row) || !readGitCacheExpiration(row)?.workspaceRemoved)) throw new Error("base_has_consumers");
  const [projectConsumer] = await db.select({ id: projectWorkspaces.id }).from(projectWorkspaces).where(eq(projectWorkspaces.cwd, recipe.sourcePath)).limit(1);
  if (projectConsumer) throw new Error("base_has_consumers");
  const [service] = await db.select({ id: workspaceRuntimeServices.id }).from(workspaceRuntimeServices).where(sql`
    ${workspaceRuntimeServices.status} <> 'stopped' AND (${workspaceRuntimeServices.cwd} = ${recipe.sourcePath}
      OR left(${workspaceRuntimeServices.cwd}, length(${recipe.sourcePath}) + 1) = ${recipe.sourcePath} || '/')`).limit(1);
  if (service) throw new Error("base_has_live_services");
  await verifiedRecordedIsolatedRemoteSource(workspace);
  const worktrees = (await gitCacheCommand(recipe.sourcePath, ["worktree", "list", "--porcelain"], signal))
    .split("\n").filter(line => line.startsWith("worktree ")).map(line => line.slice(9));
  const allowed = [await fs.realpath(recipe.sourcePath), ...(allowCurrentWorktree ? [await fs.realpath(recipe.worktreePath)] : [])];
  if (worktrees.some(cwd => !allowed.includes(cwd))) throw new Error("base_has_worktrees");
  await assertReproducibleGitFiles(recipe.sourcePath, signal);
  await assertReproducibleBaseGitStorage(recipe.sourcePath, signal);
  const refs = (await gitCacheCommand(recipe.sourcePath, ["for-each-ref", "--format=%(objectname) %(refname)"], signal)).trim().split("\n").filter(Boolean);
  if (refs.some(ref => !/^[a-f0-9]{40} refs\/(heads|remotes\/origin)\//.test(ref))) throw new Error("unsupported_base_refs");
  const commits = new Set([...refs.map(ref => ref.split(" ")[0]!),
    ...(await gitCacheCommand(recipe.sourcePath, ["reflog", "show", "--all", "--format=%H"], signal)).trim().split("\n").filter(Boolean)]);
  if (commits.size > 50) throw new Error("base_ref_verification_budget");
  const auth = expirationGitAuth(db, workspace);
  for (const commit of commits) await verifyRemoteGitCommit(recipe.repoUrl, commit, auth, signal);
  // Unreachable objects may contain unique rewritten work not present in a reflog.
  const unreachable = await gitCacheCommand(recipe.sourcePath, ["fsck", "--no-reflogs", "--unreachable", "--no-progress"], signal);
  if (unreachable.trim()) throw new Error("unreachable_base_objects");
  return allocatedBytes(recipe.sourcePath, () => { signal?.throwIfAborted(); return true; });
}

function managedCheckoutProver(db: Db, workspace: Workspace, auth: GitRemoteAuthProvider, checkouts: Map<string, ManagedCheckoutContents>,
  restorePoints?: Map<string, CheckoutRestorePointNeed>, droppedIgnoredCheckouts?: ReadonlySet<string>): ManagedCheckoutProver {
  let rows: Promise<Array<{ id: string; repoUrl: string | null; repoRef: string | null; cwd: string | null }>> | undefined;
  return async (checkoutPath, name, signal) => {
    if (!workspace.projectId) throw new Error("unknown_managed_checkout");
    rows ??= db.select({ id: projectWorkspaces.id, repoUrl: projectWorkspaces.repoUrl, repoRef: projectWorkspaces.repoRef,
      cwd: projectWorkspaces.cwd }).from(projectWorkspaces)
      .where(and(eq(projectWorkspaces.companyId, workspace.companyId), eq(projectWorkspaces.projectId, workspace.projectId)));
    const source = selectRestoredProjectRepositories(await rows, readGitCacheRestoration(workspace)?.contents).find(row => row.repoUrl
      && managedProjectCheckoutName({ id: row.id, repoUrl: row.repoUrl, repoRef: row.repoRef, cwd: row.cwd }) === name);
    if (!source?.repoUrl) throw new Error("unknown_managed_checkout");
    const baseCandidates = nestedRepositoryBaseCandidates({ companyId: workspace.companyId, projectId: workspace.projectId, repoUrl: source.repoUrl });
    const dropIgnored = droppedIgnoredCheckouts?.has(name) ?? false;
    try { await assertReproducibleManagedCheckout(checkoutPath, { repoUrl: source.repoUrl, resolveGitAuth: auth, signal, dropIgnored, baseCandidates }); }
    catch (error) {
      if (!restorePoints || !CHECKOUT_RESTORE_POINT_RELAXABLE.has(skipReason(error))) throw error;
      const { headOnRemote } = await assertReproducibleManagedCheckout(checkoutPath, { repoUrl: source.repoUrl, resolveGitAuth: auth, signal, restorePoint: true, dropIgnored, baseCandidates });
      restorePoints.set(name, { headOnRemote, path: checkoutPath, repoUrl: source.repoUrl });
    }
    checkouts.set(name, await readManagedCheckoutContents(checkoutPath, name, { ...source, repoUrl: source.repoUrl }, signal));
  };
}

const OPEN_ALIAS_STATUSES = ["active", "idle", "in_review"] as const;

function aliasPathSafe(row: Workspace, targetCwd: string): boolean {
  return row.providerType !== "plugin"
    && row.strategyType === "git_worktree"
    && row.mode === "isolated_workspace"
    && (row.cwd === targetCwd || row.providerRef === targetCwd)
    && (row.cwd === null || row.cwd === targetCwd)
    && (row.providerRef === null || row.providerRef === targetCwd);
}

function aliasMetadataRetirable(row: Workspace): boolean {
  return !row.closedAt
    && !row.metadata?.reopenPendingConsumption
    && !row.metadata?.remoteWorkspace
    && !row.metadata?.remoteWorkspaceMigration
    && !row.metadata?.[TASK_DIRECTORY_RETENTION_KEY]
    && !hasPendingGitExpiration(row);
}

async function retireSupersededAliasRow(
  tx: Tx,
  alias: Workspace,
  boundWorkspaceId: string,
  now: Date,
  idleCutoff?: Date,
): Promise<boolean> {
  const boundCheck = idleCutoff
    ? sql`EXISTS (SELECT 1 FROM issues WHERE company_id = w.company_id AND id = w.source_issue_id
        AND execution_workspace_id = ${boundWorkspaceId})
      AND NOT EXISTS (SELECT 1 FROM tree WHERE updated_at > ${idleCutoff.toISOString()}::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM bound WHERE updated_at > ${idleCutoff.toISOString()}::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM relevant_runs WHERE greatest(created_at, started_at, finished_at) > ${idleCutoff.toISOString()}::timestamptz)`
    : sql`EXISTS (SELECT 1 FROM issues WHERE company_id = w.company_id AND id = w.source_issue_id
        AND execution_workspace_id = ${boundWorkspaceId} AND status IN ('done','cancelled'))
      AND NOT EXISTS (SELECT 1 FROM ${issues} WHERE ${issues.companyId} = w.company_id
        AND ${issues.id} IN (SELECT id FROM tree) AND ${issueUsesWorkspace(alias)}
        AND ${issues.status} NOT IN ('done','cancelled'))`;
  const updated = await tx.execute<{ id: string }>(sql`${expirationScope(alias)}
    UPDATE execution_workspaces w SET status = 'archived', closed_at = ${now.toISOString()}::timestamptz,
      updated_at = ${now.toISOString()}::timestamptz, cleanup_reason = 'superseded_git_workspace_alias',
      metadata = coalesce(w.metadata, '{}'::jsonb) || jsonb_build_object('lifecycleGeneration', coalesce((w.metadata->>'lifecycleGeneration')::int, 0) + 1)
    WHERE w.id = ${alias.id} AND w.company_id = ${alias.companyId}
      AND w.status IN ('active', 'idle', 'in_review') AND w.closed_at IS NULL
      AND date_trunc('milliseconds', w.updated_at) = ${alias.updatedAt.toISOString()}::timestamptz
      AND w.cwd IS NOT DISTINCT FROM ${alias.cwd}
      AND w.provider_ref IS NOT DISTINCT FROM ${alias.providerRef}
      AND w.metadata IS NOT DISTINCT FROM ${alias.metadata ? JSON.stringify(alias.metadata) : null}::jsonb
      AND ${boundCheck}
      AND NOT EXISTS (SELECT 1 FROM issues WHERE company_id = w.company_id AND (execution_workspace_id = w.id
        OR workspace_selection#>>'{selection,workspaceId}' = w.id::text
        OR workspace_pending_selection#>>'{intent,selection,workspaceId}' = w.id::text))
      AND NOT EXISTS (SELECT 1 FROM relevant_runs WHERE finished_at IS NULL OR controller_lease_expires_at > now()
        OR status NOT IN ('succeeded','failed','timed_out','cancelled','interrupted'))
      AND NOT EXISTS (SELECT 1 FROM native_run_finalizations WHERE company_id = w.company_id
        AND run_id IN (SELECT id FROM relevant_runs) AND (lease_owner IS NOT NULL OR phase NOT IN ('committed','terminal_failure')))
      AND NOT EXISTS (SELECT 1 FROM environment_leases l WHERE l.execution_workspace_id = w.id AND
        (l.status = 'pending_cleanup' OR l.cleanup_status = 'failed' OR l.metadata ? 'nativeWorkspaceExportResume'
          OR (l.released_at IS NULL AND NOT coalesce(l.status = 'retained' AND l.lease_policy = 'reuse_by_environment' AND l.cleanup_status = 'success', false))))
      AND NOT EXISTS (SELECT 1 FROM workspace_operations WHERE execution_workspace_id = w.id
        AND (status IN ('running','pending') OR metadata->>'uncertain' = 'true'))
      AND NOT EXISTS (SELECT 1 FROM workspace_runtime_services WHERE execution_workspace_id = w.id AND status <> 'stopped')
    RETURNING w.id`);
  return updated.length > 0;
}

// A superseded duplicate row (`active`, `idle`, or `in_review`) can name the
// exact same checkout still owned by another open row. Retire only unbound
// superseded aliases under both lifecycle locks and never run physical cleanup
// for the alias; the remaining open row owns the checkout and its restore
// recipe.
export async function archiveSupersededAliases(
  tx: Tx,
  workspace: Workspace,
  now: Date,
  idleCutoff?: Date,
): Promise<"none" | "archived_siblings" | "self_archived"> {
  if (!workspace.cwd || !workspace.sourceIssueId || workspace.strategyType !== "git_worktree"
    || !OPEN_ALIAS_STATUSES.includes(workspace.status as (typeof OPEN_ALIAS_STATUSES)[number])) {
    return "none";
  }
  const [sourceIssue] = await tx.select({ executionWorkspaceId: issues.executionWorkspaceId }).from(issues)
    .where(and(eq(issues.companyId, workspace.companyId), eq(issues.id, workspace.sourceIssueId)))
    .limit(1);
  const boundId = sourceIssue?.executionWorkspaceId;
  if (!boundId) return "none";

  if (boundId !== workspace.id) {
    if (!aliasMetadataRetirable(workspace) || !aliasPathSafe(workspace, workspace.cwd)) return "none";
    // Require another open row to keep owning `workspace.cwd` so retiring this
    // alias in the database never orphans the physical worktree directory.
    const [keeper] = await tx.select({ id: executionWorkspaces.id }).from(executionWorkspaces).where(and(
      eq(executionWorkspaces.companyId, workspace.companyId),
      ne(executionWorkspaces.id, workspace.id),
      or(eq(executionWorkspaces.cwd, workspace.cwd), eq(executionWorkspaces.providerRef, workspace.cwd)),
      inArray(executionWorkspaces.status, [...OPEN_ALIAS_STATUSES]),
      sql`${executionWorkspaces.closedAt} IS NULL`,
    )).limit(1);
    if (!keeper) return "none";
    const archived = await retireSupersededAliasRow(tx, workspace, boundId, now, idleCutoff);
    if (archived) {
      logger.info({
        event: "execution_workspace.superseded_alias_archived",
        executionWorkspaceId: workspace.id,
        boundExecutionWorkspaceId: boundId,
        companyId: workspace.companyId,
        issueId: workspace.sourceIssueId,
      }, "Archived superseded execution workspace alias");
      return "self_archived";
    }
    return "none";
  }

  const aliases = await tx.select().from(executionWorkspaces).where(and(
    eq(executionWorkspaces.companyId, workspace.companyId),
    ne(executionWorkspaces.id, workspace.id),
    or(eq(executionWorkspaces.cwd, workspace.cwd), eq(executionWorkspaces.providerRef, workspace.cwd)),
    inArray(executionWorkspaces.status, [...OPEN_ALIAS_STATUSES]),
  ));
  let archivedAny = false;
  for (const alias of aliases) {
    if (!alias.sourceIssueId || !aliasPathSafe(alias, workspace.cwd) || !aliasMetadataRetirable(alias)) continue;
    let aliasBoundId: string | null = alias.sourceIssueId === workspace.sourceIssueId ? workspace.id : null;
    if (!aliasBoundId) {
      const [aliasIssue] = await tx.select({ executionWorkspaceId: issues.executionWorkspaceId }).from(issues)
        .where(and(eq(issues.companyId, alias.companyId), eq(issues.id, alias.sourceIssueId)))
        .limit(1);
      aliasBoundId = aliasIssue?.executionWorkspaceId ?? null;
    }
    if (!aliasBoundId || aliasBoundId === alias.id) continue;
    const [lock] = await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${"execution_workspace_lifecycle:" + alias.id}, 0)) as acquired`);
    if (!lock?.acquired) continue;
    const archived = await retireSupersededAliasRow(tx, alias, aliasBoundId, now, idleCutoff);
    if (archived) {
      archivedAny = true;
      logger.info({
        event: "execution_workspace.superseded_alias_archived",
        executionWorkspaceId: alias.id,
        boundExecutionWorkspaceId: aliasBoundId,
        companyId: alias.companyId,
        issueId: alias.sourceIssueId,
      }, "Archived superseded execution workspace alias");
    }
  }
  return archivedAny ? "archived_siblings" : "none";
}

export async function expireReconstructableGitWorkspace(db: Db, snapshot: Workspace, options: {
  dryRun: boolean; expireBase: boolean; now: Date; signal?: AbortSignal;
  beforeDelete?: (workspace: Workspace) => Promise<void>;
  restorePoint?: GitRestorePointExpirationOptions;
  idleCutoff?: Date;
  /**
   * For terminal (`done`/`cancelled`) issue trees, allow evicting linked
   * worktrees whose initialized submodules are clean at the exact gitlink SHA
   * recorded in `HEAD` (zero dirty/untracked/stashed changes).
   */
  allowCleanSubmodules?: boolean;
}): Promise<GitExpirationResult> {
  const result: GitExpirationResult = { candidate: false, expired: false, reclaimedBytes: 0,
    candidateBytes: 0, baseExpired: false, skipReason: null, restorePoint: false };
  let pendingRestorePoints: string[] = [];
  if (!snapshot.sourceIssueId) return { ...result, skipReason: "missing_source_issue" };
  try {
    return await withWorkspaceSourceLocks(db, { companyId: snapshot.companyId, issueIds: [snapshot.sourceIssueId],
      projectIds: snapshot.projectId ? [snapshot.projectId] : [] }, async () => {
      for (const cwd of localWorkspaceSourcePaths(snapshot)) await retainCurrentWorkspaceSource(cwd);
      const retainedSource = readGitCacheRestoration(snapshot)?.sourcePath;
      if (retainedSource) await retainCurrentWorkspaceSource(retainedSource);
      return withDedicatedDbConnection(db, connection => connection.transaction(async tx => {
        const acquired = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(hashtextextended(${`execution_workspace_lifecycle:${snapshot.id}`}, 0)) as locked`);
        if (!acquired[0]?.locked) throw new Error("lifecycle_busy");
        let workspace = (await db.select().from(executionWorkspaces).where(and(eq(executionWorkspaces.id, snapshot.id), eq(executionWorkspaces.companyId, snapshot.companyId))))[0];
        if (!workspace || workspace.updatedAt.getTime() !== snapshot.updatedAt.getTime()) throw new Error("workspace_changed");
        const eligibility = { closedSiblingsAllowed: true };
        let initialBlocker = await gitWorkspaceExpirationBlocker(tx, workspace, options.now, options.idleCutoff, eligibility);
        if (initialBlocker === "sibling_workspace" && !options.dryRun) {
          const aliasOutcome = await archiveSupersededAliases(tx, workspace, options.now, options.idleCutoff);
          if (aliasOutcome === "self_archived") {
            result.skipReason = "superseded_alias_archived";
            return result;
          }
          initialBlocker = await gitWorkspaceExpirationBlocker(tx, workspace, options.now, options.idleCutoff, eligibility);
        }
        if (initialBlocker) {
          result.consumerBlocker = initialBlocker;
          throw new Error("live_or_unresolved_consumer");
        }
        let state = ["active", "idle", "in_review"].includes(workspace.status) ? null : readGitCacheExpiration(workspace);
        // A restored active workspace starts a new expiration cycle and records its new HEAD.
        if (!hasPendingGitExpiration(workspace) && !["active", "idle", "in_review"].includes(workspace.status)) throw new Error("not_expirable");
        if (["active", "idle", "in_review"].includes(workspace.status)) state = null;
        const allowCleanSubmodules = Boolean(options.allowCleanSubmodules)
          && await isTerminalGitWorkspaceTree(tx, workspace);
        const auth = expirationGitAuth(db, workspace);
        const checkouts = new Map<string, ManagedCheckoutContents>();
        const identity = { companyId: workspace.companyId, workspaceId: workspace.id };
        const proveManagedCheckout = managedCheckoutProver(db, workspace, auth, checkouts);
        const checkoutRestorePoints = new Map<string, CheckoutRestorePointNeed>();
        let headOnRemote = true;
        let needsRestorePoint = false;
        let recipe: GitCacheRestoration;
        if (state) recipe = readGitCacheRestoration(workspace)!;
        else {
          try { recipe = await inspectGitCacheRecipe(workspace, auth, options.signal, { proveManagedCheckout, allowCleanSubmodules }); }
          catch (error) {
            if (!options.restorePoint || !RESTORE_POINT_RELAXABLE.has(skipReason(error))) throw error;
            if (options.now.getTime() < options.restorePoint.notBefore.getTime()) throw new Error("restore_point_not_due");
            if (!options.restorePoint.keyDurable) throw new Error("restore_point_key_not_durable");
            checkouts.clear();
            checkoutRestorePoints.clear();
            const inspected = await inspectGitCacheRecipeForRestorePoint(workspace, auth, options.signal, {
              proveManagedCheckout: managedCheckoutProver(db, workspace, auth, checkouts, checkoutRestorePoints),
              allowCleanSubmodules,
            });
            recipe = inspected.recipe;
            headOnRemote = inspected.headOnRemote;
            needsRestorePoint = true;
            result.restorePoint = true;
          }
        }
        if (!state) recipe.contents = await captureGitWorkspaceContents(recipe.worktreePath, identity, [...checkouts.values()]);
        const present = await exists(recipe.worktreePath);
        if (!state && !present) throw new Error("missing_unverified_worktree");
        result.candidate = true;
        if (present) result.candidateBytes = await allocatedBytes(recipe.worktreePath, () => { options.signal?.throwIfAborted(); return true; });
        if (options.dryRun) {
          if (options.expireBase) {
            try { result.candidateBytes += await inspectBase(db, { ...workspace,
              metadata: { ...workspace.metadata, [GIT_CACHE_RESTORATION_KEY]: recipe } }, options.signal, present); }
            catch (error) { recordSkip(result, error); }
          }
          return result;
        }
        let droppedIgnoredBytes: number | undefined;
        if (!state) {
          const generation = Number(workspace.metadata?.lifecycleGeneration ?? 0) + 1;
          const rawAdmin = (await gitCacheCommand(recipe.worktreePath, ["rev-parse", "--absolute-git-dir"], options.signal)).trim();
          const worktreeAdmin = path.join(recipe.sourcePath, ".git", "worktrees", path.basename(rawAdmin));
          const canonicalAdmin = path.join(await fs.realpath(recipe.sourcePath), ".git", "worktrees", path.basename(rawAdmin));
          if (await fs.realpath(worktreeAdmin) !== canonicalAdmin || await fs.realpath(rawAdmin) !== canonicalAdmin) {
            throw new Error("unproven_worktree_admin");
          }
          let droppedIgnored = false;
          const droppedIgnoredCheckouts: string[] = [];
          if (needsRestorePoint) {
            const owner = { companyId: workspace.companyId, id: workspace.id, sourceIssueId: workspace.sourceIssueId };
            const allowDropIgnored = Boolean(options.restorePoint!.dropIgnoredOnTooLarge)
              && await isTerminalGitWorkspaceTree(tx, workspace);
            const storeWithIgnoredFallback = async (
              input: Parameters<typeof storeGitRestorePoint>[0],
            ): Promise<{ stored: Awaited<ReturnType<typeof storeGitRestorePoint>>; reduced: boolean; droppedBytes: number }> => {
              try {
                return { stored: await storeGitRestorePoint(input), reduced: false, droppedBytes: 0 };
              } catch (error) {
                if (!allowDropIgnored || !(error instanceof RestorePointSkip) || error.reason !== "restore_point_too_large") {
                  throw error;
                }
                const ignoredInfo = await measureRestorePointIgnoredBytes(input.cwd, options.signal);
                if (ignoredInfo.fileCount === 0 || ignoredInfo.hasNestedRepository) throw error;
                const reducedStored = await storeGitRestorePoint({ ...input, includeIgnored: false });
                return { stored: reducedStored, reduced: true, droppedBytes: ignoredInfo.totalBytes };
              }
            };
            const mainResult = await storeWithIgnoredFallback({ db, storage: options.restorePoint!.storage, workspace: owner,
              cwd: recipe.worktreePath, generation, headOnRemote, limits: options.restorePoint!.limits, signal: options.signal,
              upstreamCommits: await restorePointBoundary(recipe.worktreePath, recipe.repoUrl, headOnRemote, auth, options.signal) });
            if (mainResult.reduced) {
              droppedIgnored = true;
              droppedIgnoredBytes = (droppedIgnoredBytes ?? 0) + mainResult.droppedBytes;
            }
            if (mainResult.stored) {
              pendingRestorePoints.push(mainResult.stored.ledgerId);
              recipe = { ...recipe, restorePoint: mainResult.stored.ref };
            } else if (!headOnRemote) throw new Error("upstream_commit_unverified");
            for (const [name, need] of [...checkoutRestorePoints.entries()].sort(([a], [b]) => a.localeCompare(b))) {
              const checkoutResult = await storeWithIgnoredFallback({ db, storage: options.restorePoint!.storage, workspace: owner,
                cwd: need.path, checkout: name, generation, headOnRemote: need.headOnRemote,
                resolvePreserveCommits: async () => (await provenManagedCheckoutHistory(need.path, need.repoUrl, auth, options.signal)).preserve,
                limits: options.restorePoint!.limits,
                signal: options.signal, upstreamCommits: await restorePointBoundary(need.path, need.repoUrl, need.headOnRemote, auth, options.signal) });
              if (checkoutResult.reduced) {
                droppedIgnoredCheckouts.push(name);
                droppedIgnoredBytes = (droppedIgnoredBytes ?? 0) + checkoutResult.droppedBytes;
              }
              if (!checkoutResult.stored) {
                if (!need.headOnRemote) throw new Error("unpushed_managed_checkout");
                continue;
              }
              pendingRestorePoints.push(checkoutResult.stored.ledgerId);
              recipe = { ...recipe, contents: { ...recipe.contents!, checkouts: recipe.contents!.checkouts.map(checkout =>
                checkout.name === name ? { ...checkout, restorePoint: checkoutResult.stored!.ref } : checkout) } };
            }
            if (pendingRestorePoints.length > 0) recipe = { ...recipe, schema: GIT_CACHE_RESTORATION_SCHEMA_V2 };
          }
          state = { schema: "paperclip.git-cache-expiration.v1", generation, workspaceRemoved: false,
            worktreeTrash: path.join(path.dirname(recipe.worktreePath), `.expired-git-worktree-${workspace.id}-${generation}`),
            worktreeAdmin, baseTrash: null, completed: false, lockToken: randomBytes(32).toString("hex"),
            ...(droppedIgnored ? { droppedIgnored: true } : {}),
            ...(droppedIgnoredCheckouts.length > 0 ? { droppedIgnoredCheckouts } : {}) };
          if (await exists(state.worktreeTrash)) throw new Error("unknown_worktree_trash");
          // Commit the immutable restoration recipe BEFORE touching disk. The separate
          // lifecycle-lock connection remains held through deletion and final state.
          const archive = { status: "archived", closedAt: options.now,
            cleanupEligibleAt: options.now, cleanupReason: GIT_CACHE_EXPIRATION_REASON, updatedAt: options.now,
            metadata: { ...workspace.metadata, lifecycleGeneration: generation, [GIT_CACHE_RESTORATION_KEY]: recipe, [EXPIRATION_KEY]: state },
          };
          [workspace] = await db.transaction(async (archiveTx) => {
            await notifyArchivedWorkspaceDependencyRecovery(archiveTx, {
              companyId: workspace!.companyId,
              workspaceId: workspace!.id,
              sourceIssueId: workspace!.sourceIssueId,
            });
            const rows = await archiveTx.update(executionWorkspaces).set(archive).where(eq(executionWorkspaces.id, workspace!.id)).returning();
            await activateGitRestorePoints(archiveTx, { ledgerIds: pendingRestorePoints, workspaceId: workspace!.id, at: options.now });
            return rows;
          });
          pendingRestorePoints = [];
        }
        if (!workspace) throw new Error("workspace_changed");
        const persist = async () => {
          [workspace] = await db.update(executionWorkspaces).set({ metadata: { ...workspace!.metadata, [EXPIRATION_KEY]: state }, updatedAt: new Date() })
            .where(eq(executionWorkspaces.id, snapshot.id)).returning();
        };
        if (!state.lockToken) {
          state.lockToken = randomBytes(32).toString("hex");
          await persist();
        }
        await recoverGitCacheExpirationLocks(workspace!);
        const lockLocations = await gitCacheExpirationLockLocations(workspace!);
        await options.beforeDelete?.(workspace!);
        const preDeleteBlocker = await gitWorkspaceExpirationBlocker(tx, workspace, options.now, options.idleCutoff, eligibility);
        if (preDeleteBlocker) {
          result.consumerBlocker = preDeleteBlocker;
          throw new Error("live_or_unresolved_consumer");
        }
        if (!state.workspaceRemoved && present) {
          const locks = [await acquireGitExpirationLocks(lockLocations.filter(location => location.checkout === null), state.lockToken)];
          try {
            try {
              checkouts.clear();
              const savedCheckoutRestorePoints = new Map((recipe.contents?.checkouts ?? []).filter(checkout => checkout.restorePoint)
                .map(checkout => [checkout.name, checkout.restorePoint!]));
              const droppedIgnoredCheckoutSet = new Set(state.droppedIgnoredCheckouts ?? []);
              const strictProver = droppedIgnoredCheckoutSet.size > 0
                ? managedCheckoutProver(db, workspace, auth, checkouts, undefined, droppedIgnoredCheckoutSet)
                : proveManagedCheckout;
              const relaxedChecks = new Map<string, CheckoutRestorePointNeed>();
              const relaxedProver = managedCheckoutProver(db, workspace, auth, checkouts, relaxedChecks, droppedIgnoredCheckoutSet);
              await assertReproducibleGitFiles(recipe.worktreePath, options.signal, { preserveSettings: true,
                proveManagedCheckout: async (checkoutPath, name, signal) => {
                  if (!savedCheckoutRestorePoints.has(name)) return strictProver(checkoutPath, name, signal);
                  await relaxedProver(checkoutPath, name, signal);
                  if (!await restorePointHistoryUnchanged(savedCheckoutRestorePoints.get(name)!, checkoutPath, signal)) {
                    throw new Error("restore_point_contents_changed");
                  }
                },
                restorePoint: Boolean(recipe.restorePoint),
                dropIgnored: Boolean(state.droppedIgnored),
                allowCleanSubmodules,
                verifyFetchedCommit: (commit, signal) => verifyRemoteGitCommit(recipe.repoUrl, commit, auth, signal) });
              if (recipe.restorePoint && (!restorePointSnapshotMatches(recipe.restorePoint,
                await currentRestorePointSnapshot(recipe.worktreePath, options.signal, { includeIgnored: !state.droppedIgnored }))
                || !await restorePointHistoryUnchanged(recipe.restorePoint, recipe.worktreePath, options.signal))) throw new Error("restore_point_contents_changed");
              for (const checkout of checkouts.values()) {
                const cwd = path.join(recipe.worktreePath, ".paperclip-repositories", checkout.name);
                locks.push(await acquireGitExpirationLocks(lockLocations.filter(location => location.checkout === checkout.name), state.lockToken));
                const savedCheckout = savedCheckoutRestorePoints.get(checkout.name);
                if (savedCheckout) {
                  if (!restorePointSnapshotMatches(savedCheckout, await currentRestorePointSnapshot(cwd, options.signal,
                    { includeIgnored: !droppedIgnoredCheckoutSet.has(checkout.name) }))) throw new Error("restore_point_contents_changed");
                } else if ((await gitCacheCommand(cwd, ["status", "--porcelain=v1", "--untracked-files=all", "-z"], options.signal)).length) throw new Error("managed_checkouts_changed");
                checkouts.set(checkout.name, await readManagedCheckoutContents(cwd, checkout.name, checkout.source, options.signal));
              }
              await assertGitWorkspaceContentsUnchanged(recipe.worktreePath, identity, recipe.contents, [...checkouts.values()]);
              if ((await gitCacheCommand(recipe.worktreePath, ["symbolic-ref", "--short", "HEAD"], options.signal)).trim() !== recipe.branchName) throw new Error("branch_identity_changed");
              if ((await gitCacheCommand(recipe.worktreePath, ["rev-parse", "HEAD"], options.signal)).trim() !== recipe.commit) throw new Error("head_changed");
            } catch (error) {
              for (const lock of [...locks].reverse()) await lock.release();
              const { restorePoint: _abandoned, ...reproducible } = recipe;
              const strippedContents = reproducible.contents && { ...reproducible.contents,
                checkouts: reproducible.contents.checkouts.map(({ restorePoint: _checkoutRestorePoint, ...checkout }) => checkout) };
              const metadata: Record<string, unknown> = { ...workspace.metadata, lifecycleGeneration: state.generation + 1,
                [GIT_CACHE_RESTORATION_KEY]: { ...reproducible, ...(strippedContents ? { contents: strippedContents } : {}),
                  schema: "paperclip.git-cache-restoration.v1", restoredAt: new Date().toISOString() } };
              delete metadata[EXPIRATION_KEY];
              await db.update(executionWorkspaces).set({ status: "active", closedAt: null, cleanupEligibleAt: null,
                cleanupReason: null, metadata, updatedAt: new Date() }).where(eq(executionWorkspaces.id, workspace.id));
              await abandonGitRestorePointsByKey(db, workspace.id, [recipe.restorePoint?.objectKey,
                ...(recipe.contents?.checkouts ?? []).map(checkout => checkout.restorePoint?.objectKey)].filter((key): key is string => Boolean(key)));
              throw error;
            }
            await fs.rename(recipe.worktreePath, state.worktreeTrash);
            logger.info({ issueId: workspace.sourceIssueId, workspaceId: workspace.id, worktreePath: recipe.worktreePath,
              trashPath: state.worktreeTrash, reason: "git_cache_expiration" }, "moved expired git worktree to trash");
            await finishGitCacheTrash(workspace);
            result.reclaimedBytes += result.candidateBytes;
          } finally { for (const lock of locks.reverse()) await lock.release(); }
        }
        await finishGitCacheTrash(workspace);
        state.workspaceRemoved = true;
        await persist();
        result.expired = true;
        if (state.droppedIgnored || (state.droppedIgnoredCheckouts?.length ?? 0) > 0) {
          result.restorePointReduced = true;
          if (droppedIgnoredBytes !== undefined) result.droppedIgnoredBytes = droppedIgnoredBytes;
        }
        if (options.expireBase) {
          try {
            if ((!state.baseTrash || !await exists(state.baseTrash)) && await exists(recipe.sourcePath)) {
              const bytes = await inspectBase(db, workspace!, options.signal);
              if (!await isGitWorkspaceExpirationEligible(tx, workspace!, options.now, options.idleCutoff, eligibility)) throw new Error("live_or_unresolved_consumer");
              const trash = path.join(path.dirname(recipe.sourcePath), `.expired-git-base-${snapshot.id}-${state.generation}`);
              if (await exists(trash)) throw new Error("unknown_base_trash");
              state.baseTrash = trash;
              await persist();
              await fs.rename(recipe.sourcePath, trash);
              result.candidateBytes += bytes;
            }
            if (state.baseTrash && await exists(state.baseTrash)) {
              const stat = await fs.lstat(state.baseTrash);
              if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("unsafe_base_trash");
              const bytes = await allocatedBytes(state.baseTrash, () => { options.signal?.throwIfAborted(); return true; });
              await fs.rm(state.baseTrash, { recursive: true, force: true });
              result.reclaimedBytes += bytes;
              result.baseExpired = true;
            }
          } catch (error) { recordSkip(result, error); }
        }
        state.completed = recipe.sourceKind !== "isolated_remote" || !options.expireBase || (result.baseExpired || !await exists(recipe.sourcePath)) && (!state.baseTrash || !await exists(state.baseTrash));
        await persist();
        return result;
      }), { applicationName: "paperclip-git-workspace-expiration-lock" });
    }, true);
  } catch (error) {
    for (const ledgerId of pendingRestorePoints) await abandonGitRestorePoint(db, ledgerId).catch(() => undefined);
    options.signal?.throwIfAborted();
    recordSkip(result, error);
    return result;
  }
}
