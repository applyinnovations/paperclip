import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { environmentLeases, executionWorkspaceRestorePoints, executionWorkspaces, heartbeatRuns, issueRecoveryActions, issues, nativeRunFinalizations,
  projectWorkspaces, withDedicatedDbConnection, workspaceOperations, workspaceRuntimeServices, type Db } from "@paperclipai/db";
import type { StoredSecretVersionMaterial } from "../secrets/types.js";
import type { StorageService } from "../storage/types.js";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { openRestorePoint, sealRestorePoint, verifyRestorePointPayloadCandidate } from "./git-restore-point.js";
import { notifyGitRestorePointWork } from "./git-restore-point-ledger.js";
import { abandonGitRestorePoint, activateGitRestorePoints, readRestorePointObject, storeSealedRestorePoint } from "./git-restore-point-storage.js";
import { allocatedBytes, describeGitExpirationFailure, expirationScope, isGitWorkspaceExpirationEligible, type GitExpirationFailure } from "./git-workspace-expiration.js";
import { IsolatedRepositorySourceBusy, withIsolatedRepositorySourceLock } from "./isolated-remote-workspace-source.js";
import { logActivity } from "./activity-log.js";
import { notifyArchivedWorkspaceDependencyRecovery } from "./issue-recovery-notifications.js";
import {
  captureTaskDirectorySnapshot,
  createEmptyTaskDirectorySnapshot,
  inspectTaskDirectory,
  materializeTaskDirectorySnapshot,
  newestTaskDirectoryMtime,
  removeTaskDirectoryTree,
  shortSiblingName,
  TASK_DIRECTORY_RETENTION_KEY,
  TaskDirectoryRestoreFailure,
  TaskDirectorySnapshotSkip,
  type TaskDirectorySnapshotLimits,
} from "./isolated-task-directory-snapshot.js";

export { TASK_DIRECTORY_RETENTION_KEY } from "./isolated-task-directory-snapshot.js";
export const TASK_DIRECTORY_RETENTION_SCHEMA = "paperclip.task-directory-retention.v1";
export const TASK_DIRECTORY_RESTORE_POINT_SCHEMA = "paperclip.task-directory-restore-point.v1";
export const TASK_DIRECTORY_RETENTION_REASON = "isolated task directory retention";
export const TASK_DIRECTORY_PRESSURE_REASON = "isolated task directory pressure reclamation";
export const TASK_DIRECTORY_ARCHIVE_CLEANUP_REASON = "archived isolated task directory cleanup";
export const ISOLATED_ATTEMPT_TERMINAL_REASON = "terminal isolated workspace attempt cleanup";
export const ISOLATED_ATTEMPT_SUPERSEDED_REASON = "superseded isolated workspace attempt cleanup";
export const TASK_DIRECTORY_RESTORE_POINT_EXPIRED_WARNING = "The saved files of this task directory expired, so it was reopened as an empty directory. Files from before it was cleaned up are no longer available.";
export const TASK_DIRECTORY_RETRY_MS = 60 * 60 * 1000;
export const TASK_DIRECTORY_RECHECK_MS = 24 * 60 * 60 * 1000;
const TRASH_GRACE_MS = 60 * 60 * 1000;
const NAMESPACE = "git-restore-points";
const MAX_RESTORE_POINT_BYTES = 512 * 1024 * 1024;
const IDENTITY = /^[a-zA-Z0-9_-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRASH = /^\.(expired|restoring)-[0-9a-f]{8,}$/;
const RETRYABLE_SKIPS = new Set(["source_busy", "lifecycle_busy", "workspace_changed", "live_or_unresolved_consumer",
  "task_directory_changed", "inspection_failed"]);

type Workspace = typeof executionWorkspaces.$inferSelect;
type DbOrTx = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

export type TaskDirectoryRestorePointRef = {
  schema: typeof TASK_DIRECTORY_RESTORE_POINT_SCHEMA;
  id: string;
  objectKey: string;
  sha256: string;
  byteSize: number;
  key: StoredSecretVersionMaterial;
  generation: number;
  digest: string;
  files: number;
  excluded: number;
  expiredAt?: string;
};

export type TaskDirectoryRetention = {
  schema: typeof TASK_DIRECTORY_RETENTION_SCHEMA;
  generation: number;
  removed: boolean;
  trash: string;
  restorePoint: TaskDirectoryRestorePointRef;
  removedAt?: string;
};

export type TaskDirectoryRestorePointOptions = { storage: StorageService; keyDurable: boolean; limits?: TaskDirectorySnapshotLimits };

export type TaskDirectoryRetentionResult = {
  candidate: boolean;
  expired: boolean;
  restorePoint: boolean;
  candidateBytes: number;
  reclaimedBytes: number;
  skipReason: string | null;
  failure?: GitExpirationFailure;
};

export function readTaskDirectoryRetention(workspace: { metadata?: Record<string, unknown> | null }): TaskDirectoryRetention | null {
  const state = workspace.metadata?.[TASK_DIRECTORY_RETENTION_KEY] as TaskDirectoryRetention | undefined;
  return state?.schema === TASK_DIRECTORY_RETENTION_SCHEMA ? state : null;
}

export function hasPendingTaskDirectoryRetention(workspace: Pick<Workspace, "metadata" | "status">) {
  const state = readTaskDirectoryRetention(workspace);
  return Boolean(state && !state.removed && ["archived", "cleanup_failed"].includes(workspace.status));
}

export function isRetryableTaskDirectorySkip(reason: string | null) {
  return reason !== null && RETRYABLE_SKIPS.has(reason);
}

async function instanceRoot() {
  return fs.realpath(resolvePaperclipInstanceRoot()).catch(() => null);
}

export async function isolatedTaskDirectoriesRoot() {
  const root = await instanceRoot();
  return root ? path.join(root, "isolated-workspaces") : null;
}

export async function isolatedWorkspaceAttemptsRoot() {
  const root = await instanceRoot();
  return root ? path.join(root, "isolated-workspace-attempts") : null;
}

export async function canonicalTaskDirectory(companyId: string, issueId: string) {
  if (!IDENTITY.test(companyId) || !IDENTITY.test(issueId)) return null;
  const root = await isolatedTaskDirectoriesRoot();
  return root ? path.join(root, companyId, issueId) : null;
}

export function mayBeIsolatedTaskDirectoryWorkspace(workspace: Pick<Workspace, "sourceIssueId" | "strategyType" | "providerType" | "repoUrl" | "branchName" | "cwd" | "providerRef" | "mode">) {
  return Boolean(workspace.sourceIssueId && workspace.cwd) && workspace.strategyType === "project_primary"
    && workspace.providerType === "local_fs" && !workspace.repoUrl && !workspace.branchName
    && (workspace.providerRef === null || workspace.providerRef === workspace.cwd)
    && (workspace.mode === "isolated_workspace" || workspace.mode === "shared_workspace");
}

export async function isIsolatedTaskDirectoryWorkspace(workspace: Pick<Workspace, "companyId" | "sourceIssueId" | "strategyType" | "providerType" | "repoUrl" | "branchName" | "cwd" | "providerRef" | "mode">) {
  if (!mayBeIsolatedTaskDirectoryWorkspace(workspace)) return false;
  return workspace.cwd === await canonicalTaskDirectory(workspace.companyId, workspace.sourceIssueId!);
}

function restorePointObjectKey(companyId: string, workspaceId: string, generation: number, id: string) {
  return `${companyId}/${NAMESPACE}/${workspaceId}/${generation}/task-directory/${id}.pcrp`;
}

export function validateTaskDirectoryRestorePointRef(ref: TaskDirectoryRestorePointRef | null | undefined, workspace: { companyId: string; id: string }) {
  if (!ref || ref.schema !== TASK_DIRECTORY_RESTORE_POINT_SCHEMA || typeof ref.id !== "string" || !UUID.test(ref.id)
    || !Number.isSafeInteger(ref.generation) || ref.generation < 1
    || ref.objectKey !== restorePointObjectKey(workspace.companyId, workspace.id, ref.generation, ref.id)
    || !/^[0-9a-f]{64}$/.test(ref.sha256) || !/^[0-9a-f]{64}$/.test(ref.digest)
    || !Number.isSafeInteger(ref.byteSize) || ref.byteSize <= 0 || ref.byteSize > MAX_RESTORE_POINT_BYTES
    || !ref.key || typeof ref.key !== "object" || Array.isArray(ref.key)) {
    throw new TaskDirectoryRestoreFailure("invalid_restore_point_reference");
  }
  return ref;
}

/** Read a retained directory without reopening its workspace or replacing its
 * original path. Administrative migration uses the same identity and byte checks
 * as ordinary restore, and never treats an expired object as an empty folder. */
export async function loadTaskDirectoryRestorePoint(input: {
  storage: StorageService;
  workspace: { companyId: string; id: string };
  ref: TaskDirectoryRestorePointRef;
  recoverMissingEmpty?: boolean;
  signal?: AbortSignal;
}) {
  const ref = validateTaskDirectoryRestorePointRef(input.ref, input.workspace);
  if (ref.expiredAt) throw new TaskDirectoryRestoreFailure("restore_point_expired");
  const identity = { companyId: input.workspace.companyId, workspaceId: input.workspace.id, restorePointId: ref.id, generation: ref.generation };
  const ciphertext = await readRestorePointObject(input.storage, input.workspace.companyId, ref.objectKey, input.signal).catch(async () => {
    input.signal?.throwIfAborted();
    if (!input.recoverMissingEmpty || ref.files !== 0 || ref.excluded !== 0) throw new TaskDirectoryRestoreFailure("restore_point_unavailable");
    const head = await input.storage.headObject(input.workspace.companyId, ref.objectKey, { signal: input.signal }).catch(() => null);
    input.signal?.throwIfAborted();
    if (head?.exists !== false) throw new TaskDirectoryRestoreFailure("restore_point_unavailable");
    const candidate = createEmptyTaskDirectorySnapshot();
    if (candidate.digest !== ref.digest) throw new TaskDirectoryRestoreFailure("restored_contents_mismatch");
    await verifyRestorePointPayloadCandidate({ payload: candidate.payload, key: ref.key, identity });
    return null;
  });
  if (ciphertext === null) return createEmptyTaskDirectorySnapshot().payload;
  if (ciphertext.length !== ref.byteSize) throw new TaskDirectoryRestoreFailure("ciphertext_size_mismatch");
  return openRestorePoint({ ciphertext, sha256: ref.sha256, key: ref.key, identity });
}

function skipReason(error: unknown) {
  if (error instanceof TaskDirectorySnapshotSkip) return error.reason;
  if (error instanceof IsolatedRepositorySourceBusy) return "source_busy";
  if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") return "task_directory_changed";
  return error instanceof Error && /^[a-z][a-z_]+$/.test(error.message) ? error.message : "inspection_failed";
}

function recordSkip(result: { skipReason: string | null; failure?: GitExpirationFailure }, error: unknown) {
  result.skipReason = skipReason(error);
  if (result.skipReason === "inspection_failed") result.failure = describeGitExpirationFailure(error);
}

async function directoryState(target: string) {
  const stat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return "missing" as const;
  if (stat.isSymbolicLink() || !stat.isDirectory() || await fs.realpath(target) !== target) throw new Error("unsafe_task_directory");
  return "present" as const;
}

async function exists(target: string) {
  return fs.lstat(target).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}

async function issueBoundToWorkspace(db: Db | Parameters<Parameters<Db["transaction"]>[0]>[0], workspace: Workspace) {
  const [bound] = await db.select({ id: issues.id }).from(issues).where(and(eq(issues.companyId, workspace.companyId),
    eq(issues.id, workspace.sourceIssueId!), eq(issues.executionWorkspaceId, workspace.id)));
  return Boolean(bound);
}

async function storeTaskDirectoryRestorePoint(db: Db, storage: StorageService, workspace: Workspace, generation: number,
  captured: Awaited<ReturnType<typeof captureTaskDirectorySnapshot>>, signal?: AbortSignal) {
  const id = randomUUID();
  const sealed = await sealRestorePoint(captured.payload, { companyId: workspace.companyId, workspaceId: workspace.id, restorePointId: id, generation });
  const objectKey = restorePointObjectKey(workspace.companyId, workspace.id, generation, id);
  const ledgerId = await storeSealedRestorePoint({ db, storage, workspace: { companyId: workspace.companyId, id: workspace.id,
    sourceIssueId: workspace.sourceIssueId }, generation, checkoutName: "", objectKey, sealed, signal });
  const ref: TaskDirectoryRestorePointRef = { schema: TASK_DIRECTORY_RESTORE_POINT_SCHEMA, id, objectKey, sha256: sealed.sha256,
    byteSize: sealed.ciphertext.length, key: sealed.key, generation, digest: captured.digest, files: captured.files, excluded: captured.excluded };
  return { ledgerId, ref };
}

export async function expireIsolatedTaskDirectory(db: Db, snapshot: Workspace, options: {
  dryRun: boolean;
  now: Date;
  notBefore: Date;
  terminalGraceMs?: number;
  restorePoint?: TaskDirectoryRestorePointOptions;
  signal?: AbortSignal;
  beforeDelete?: (workspace: Workspace) => Promise<void>;
}): Promise<TaskDirectoryRetentionResult> {
  const result: TaskDirectoryRetentionResult = { candidate: false, expired: false, restorePoint: false, candidateBytes: 0, reclaimedBytes: 0, skipReason: null };
  let pending: string | null = null;
  if (!await isIsolatedTaskDirectoryWorkspace(snapshot)) return { ...result, skipReason: "not_task_directory" };
  const closed = ["archived", "cleanup_failed"].includes(snapshot.status);
  const existing = readTaskDirectoryRetention(snapshot);
  if (existing?.removed) return { ...result, skipReason: "already_removed" };
  if (!existing && options.now.getTime() < options.notBefore.getTime()) return { ...result, skipReason: "not_due" };
  if (!existing && !options.dryRun) {
    if (!options.restorePoint) return { ...result, skipReason: "restore_points_disabled" };
    if (!options.restorePoint.keyDurable) return { ...result, skipReason: "restore_point_key_not_durable" };
  }
  const verifyTerminalEligibility = async (tx: DbOrTx, workspace: Workspace) => {
    if (!await isGitWorkspaceExpirationEligible(tx as Parameters<typeof isGitWorkspaceExpirationEligible>[0], workspace, options.now, undefined,
      { closedSiblingsAllowed: true, terminalGraceMs: options.terminalGraceMs })) {
      throw new Error("live_or_unresolved_consumer");
    }
    if (options.terminalGraceMs !== undefined) {
      const tree = await issueTreeState(tx, workspace.companyId, workspace.sourceIssueId!);
      if (!tree.exists || tree.open || !tree.closedAt
        || (options.terminalGraceMs > 0 && tree.closedAt.getTime() + options.terminalGraceMs > options.now.getTime())) {
        throw new Error("live_or_unresolved_consumer");
      }
    }
  };
  try {
    return await withIsolatedRepositorySourceLock(db, snapshot.companyId, snapshot.sourceIssueId!, () =>
      withDedicatedDbConnection(db, connection => connection.transaction(async tx => {
        const acquired = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(hashtextextended(${`execution_workspace_lifecycle:${snapshot.id}`}, 0)) as locked`);
        if (!acquired[0]?.locked) throw new Error("lifecycle_busy");
        let [workspace] = await db.select().from(executionWorkspaces).where(and(eq(executionWorkspaces.id, snapshot.id),
          eq(executionWorkspaces.companyId, snapshot.companyId)));
        if (!workspace || workspace.updatedAt.getTime() !== snapshot.updatedAt.getTime()) throw new Error("workspace_changed");
        if (!await issueBoundToWorkspace(tx, workspace)) throw new Error("issue_not_bound");
        await verifyTerminalEligibility(tx, workspace);
        const cwd = workspace.cwd!;
        let state = readTaskDirectoryRetention(workspace);
        const present = await directoryState(cwd) === "present";
        if (!state) {
          if (!present) throw new Error("missing_task_directory");
          result.candidateBytes = await allocatedBytes(cwd, () => { options.signal?.throwIfAborted(); return true; });
          const captured = await captureTaskDirectorySnapshot(cwd, { limits: options.restorePoint?.limits, signal: options.signal });
          result.candidate = true;
          if (options.dryRun) return result;
          const generation = Number(workspace.metadata?.lifecycleGeneration ?? 0) + 1;
          const stored = await storeTaskDirectoryRestorePoint(db, options.restorePoint!.storage, workspace, generation, captured, options.signal);
          pending = stored.ledgerId;
          result.restorePoint = true;
          state = { schema: TASK_DIRECTORY_RETENTION_SCHEMA, generation, removed: false,
            trash: shortSiblingName(cwd, ".expired-"), restorePoint: stored.ref };
          if (await exists(state.trash)) throw new Error("unknown_task_directory_trash");
          const metadata = { ...workspace.metadata, lifecycleGeneration: generation, [TASK_DIRECTORY_RETENTION_KEY]: state };
          const archive = closed ? { metadata, updatedAt: options.now } : { status: "archived", closedAt: options.now,
            cleanupEligibleAt: options.now, cleanupReason: TASK_DIRECTORY_RETENTION_REASON, metadata, updatedAt: options.now };
          [workspace] = await db.transaction(async archiveTx => {
            if (!closed) {
              await notifyArchivedWorkspaceDependencyRecovery(archiveTx, {
                companyId: workspace!.companyId,
                workspaceId: workspace!.id,
                sourceIssueId: workspace!.sourceIssueId,
              });
            }
            const rows = await archiveTx.update(executionWorkspaces).set(archive).where(eq(executionWorkspaces.id, workspace!.id)).returning();
            await activateGitRestorePoints(archiveTx, { ledgerIds: [stored.ledgerId], workspaceId: workspace!.id, at: options.now });
            return rows;
          });
          pending = null;
          if (!closed) {
            await logActivity(db, {
              companyId: workspace!.companyId,
              actorType: "system",
              actorId: "workspace_terminality_reaper",
              action: "execution_workspace.task_directory_archived",
              entityType: "execution_workspace",
              entityId: workspace!.id,
              details: { sourceIssueId: workspace!.sourceIssueId, restorePointId: stored.ref.id, cleanupReason: TASK_DIRECTORY_RETENTION_REASON },
            });
          }
        } else {
          result.candidate = true;
          if (present) result.candidateBytes = await allocatedBytes(cwd, () => { options.signal?.throwIfAborted(); return true; });
          if (options.dryRun) return result;
        }
        if (!workspace) throw new Error("workspace_changed");
        await options.beforeDelete?.(workspace);
        await verifyTerminalEligibility(tx, workspace);
        if (await directoryState(cwd) === "present") {
          const current = await inspectTaskDirectory(cwd, { limits: options.restorePoint?.limits, signal: options.signal })
            .catch((error: unknown) => {
              if (error instanceof TaskDirectorySnapshotSkip) return null;
              throw error;
            });
          if (!current || current.digest !== state.restorePoint.digest) {
            if (workspace.cleanupReason === TASK_DIRECTORY_RETENTION_REASON) {
              const metadata: Record<string, unknown> = { ...workspace.metadata, lifecycleGeneration: state.generation + 1 };
              delete metadata[TASK_DIRECTORY_RETENTION_KEY];
              await db.update(executionWorkspaces).set({ status: "active", closedAt: null, cleanupEligibleAt: null, cleanupReason: null,
                metadata, updatedAt: new Date() }).where(eq(executionWorkspaces.id, workspace.id));
            } else {
              const metadata: Record<string, unknown> = { ...workspace.metadata };
              delete metadata[TASK_DIRECTORY_RETENTION_KEY];
              await db.update(executionWorkspaces).set({ metadata, updatedAt: new Date() }).where(eq(executionWorkspaces.id, workspace.id));
            }
            await abandonTaskDirectoryRestorePoint(db, workspace.id, state.restorePoint.objectKey);
            throw new Error("task_directory_changed");
          }
          try {
            await fs.rename(cwd, state.trash);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOSPC") {
              const bytes = await allocatedBytes(cwd, () => { options.signal?.throwIfAborted(); return true; }).catch(() => result.candidateBytes);
              await removeTaskDirectoryTree(cwd);
              result.reclaimedBytes = bytes;
            } else {
              throw error;
            }
          }
        }
        if (await exists(state.trash)) {
          const bytes = await allocatedBytes(state.trash, () => { options.signal?.throwIfAborted(); return true; }).catch(() => result.candidateBytes);
          await removeTaskDirectoryTree(state.trash);
          result.reclaimedBytes = bytes;
        }
        const removedAt = new Date().toISOString();
        await db.update(executionWorkspaces).set({
          metadata: sql`jsonb_set(jsonb_set(${executionWorkspaces.metadata}, ${`{${TASK_DIRECTORY_RETENTION_KEY},removed}`}::text[], 'true'::jsonb),
            ${`{${TASK_DIRECTORY_RETENTION_KEY},removedAt}`}::text[], ${JSON.stringify(removedAt)}::jsonb)`,
          updatedAt: new Date(),
        }).where(and(eq(executionWorkspaces.id, workspace.id),
          sql`${executionWorkspaces.metadata}->${TASK_DIRECTORY_RETENTION_KEY}->'restorePoint'->>'objectKey' = ${state.restorePoint.objectKey}`));
        await logActivity(db, {
          companyId: workspace.companyId,
          actorType: "system",
          actorId: "workspace_terminality_reaper",
          action: "execution_workspace.task_directory_removed",
          entityType: "execution_workspace",
          entityId: workspace.id,
          details: { sourceIssueId: workspace.sourceIssueId, restorePointId: state.restorePoint.id, reclaimedBytes: result.reclaimedBytes,
            cleanupReason: TASK_DIRECTORY_RETENTION_REASON },
        });
        result.expired = true;
        return result;
      }), { applicationName: "paperclip-task-directory-retention-lock" }), true);
  } catch (error) {
    if (pending) await abandonGitRestorePoint(db, pending).catch(() => undefined);
    options.signal?.throwIfAborted();
    recordSkip(result, error);
    return result;
  }
}

async function abandonTaskDirectoryRestorePoint(db: Db | Parameters<Parameters<Db["transaction"]>[0]>[0], workspaceId: string, objectKey: string) {
  await db.transaction(async tx => {
    await notifyGitRestorePointWork(tx, `workspace:${workspaceId}`);
    await tx.update(executionWorkspaceRestorePoints).set({ status: "superseded", updatedAt: new Date() })
      .where(and(eq(executionWorkspaceRestorePoints.executionWorkspaceId, workspaceId), eq(executionWorkspaceRestorePoints.objectKey, objectKey),
        inArray(executionWorkspaceRestorePoints.status, ["pending", "active"])));
  });
}

export async function supersedeTaskDirectoryRestorePoint(tx: Parameters<Parameters<Db["transaction"]>[0]>[0], workspace: { id: string; metadata?: Record<string, unknown> | null }) {
  const state = readTaskDirectoryRetention(workspace);
  if (state) await abandonTaskDirectoryRestorePoint(tx, workspace.id, state.restorePoint.objectKey);
}

export async function restoreIsolatedTaskDirectory(input: {
  storage: StorageService;
  workspace: Pick<Workspace, "id" | "companyId" | "sourceIssueId" | "strategyType" | "providerType" | "repoUrl" | "branchName" | "cwd" | "providerRef" | "mode" | "metadata">;
  signal?: AbortSignal;
}): Promise<{ restored: boolean; expired: boolean }> {
  const state = readTaskDirectoryRetention(input.workspace);
  if (!state) return { restored: false, expired: false };
  if (!await isIsolatedTaskDirectoryWorkspace(input.workspace)) throw new TaskDirectoryRestoreFailure("task_directory_identity_changed");
  const cwd = input.workspace.cwd!;
  const parent = path.dirname(cwd);
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  if (await fs.realpath(parent) !== parent) throw new TaskDirectoryRestoreFailure("task_directory_identity_changed");
  const ref = validateTaskDirectoryRestorePointRef(state.restorePoint, input.workspace);
  if (await directoryState(cwd) === "present") {
    if (!state.removed) return { restored: false, expired: false };
    if ((await fs.readdir(cwd)).length === 0) await fs.rmdir(cwd);
    else {
      const current = await inspectTaskDirectory(cwd, { signal: input.signal }).catch(() => null);
      if (current?.digest === ref.digest) return { restored: false, expired: false };
      throw new TaskDirectoryRestoreFailure("task_directory_diverged");
    }
  }
  if (ref.expiredAt) {
    await fs.mkdir(cwd, { mode: 0o700 });
    return { restored: false, expired: true };
  }
  const payload = await loadTaskDirectoryRestorePoint({ ...input, ref });
  const staging = await materializeTaskDirectorySnapshot({ payload, target: cwd, expectedDigest: ref.digest, signal: input.signal });
  try {
    await fs.rename(staging, cwd);
  } catch (error) {
    await removeTaskDirectoryTree(staging).catch(() => undefined);
    throw error;
  }
  return { restored: true, expired: false };
}

export type TaskDirectoryFolderResult = {
  companyId: string;
  issueId: string;
  outcome: "removed" | "preserved_and_removed" | "dry_run" | "skipped";
  reason: string | null;
  candidateBytes: number;
  reclaimedBytes: number;
  executionWorkspaceId?: string;
  retryAt?: number;
  walkRetryAt?: number;
  failure?: GitExpirationFailure;
};

type IssueTree = { exists: boolean; open: boolean; closedAt: Date | null };

async function issueTreeState(db: DbOrTx, companyId: string, issueId: string): Promise<IssueTree> {
  const rows = await db.execute<{ total: number; open: number; closed_at: string | Date | null }>(sql`
    WITH RECURSIVE tree AS (
      SELECT id, status, completed_at, cancelled_at, updated_at FROM ${issues}
      WHERE company_id = ${companyId} AND id = ${issueId}
      UNION
      SELECT c.id, c.status, c.completed_at, c.cancelled_at, c.updated_at FROM ${issues} c
      JOIN tree p ON c.parent_id = p.id WHERE c.company_id = ${companyId}
    )
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE status NOT IN ('done', 'cancelled'))::int AS open,
      max(CASE WHEN status = 'done' THEN coalesce(completed_at, updated_at)
        WHEN status = 'cancelled' THEN coalesce(cancelled_at, updated_at) END) AS closed_at
    FROM tree`);
  const state = rows[0];
  if (!state || state.total === 0) return { exists: false, open: false, closedAt: null };
  return { exists: true, open: state.open > 0, closedAt: state.closed_at ? new Date(state.closed_at) : null };
}

async function folderRows(db: DbOrTx, folder: string) {
  return db.select().from(executionWorkspaces).where(or(eq(executionWorkspaces.cwd, folder), eq(executionWorkspaces.providerRef, folder),
    sql`left(${executionWorkspaces.cwd}, length(${folder}) + 1) = ${folder} || '/'`,
    sql`left(${executionWorkspaces.providerRef}, length(${folder}) + 1) = ${folder} || '/'`));
}

async function hasOpenBoundIssue(db: DbOrTx, companyId: string, workspaceIds: string[]) {
  if (workspaceIds.length === 0) return false;
  const rows = await db.select({ id: issues.id }).from(issues).where(and(
    eq(issues.companyId, companyId),
    inArray(issues.executionWorkspaceId, workspaceIds),
    sql`${issues.status} NOT IN ('done', 'cancelled')`,
  )).limit(1);
  return rows.length > 0;
}

async function hasAnyBoundIssue(db: DbOrTx, companyId: string, workspaceIds: string[]) {
  if (workspaceIds.length === 0) return false;
  const rows = await db.select({ id: issues.id }).from(issues).where(and(
    eq(issues.companyId, companyId),
    inArray(issues.executionWorkspaceId, workspaceIds),
  )).limit(1);
  return rows.length > 0;
}

async function orphanConsumer(db: DbOrTx, companyId: string, issueId: string, folder: string) {
  const scope = { companyId, sourceIssueId: issueId, id: "00000000-0000-0000-0000-000000000000", cwd: folder } as Workspace;
  const rows = await db.execute<{ reason: string | null }>(sql`${expirationScope(scope)}
    SELECT CASE
      WHEN EXISTS (SELECT 1 FROM ${projectWorkspaces} WHERE cwd = ${folder} OR left(cwd, length(${folder}) + 1) = ${folder} || '/') THEN 'project_workspace'
      WHEN EXISTS (SELECT 1 FROM ${workspaceRuntimeServices} WHERE status <> 'stopped'
        AND (cwd = ${folder} OR left(cwd, length(${folder}) + 1) = ${folder} || '/')) THEN 'live_runtime_service'
      WHEN EXISTS (SELECT 1 FROM relevant_runs WHERE status NOT IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')
        OR finished_at IS NULL OR controller_lease_expires_at > now()) THEN 'live_run'
      WHEN EXISTS (SELECT 1 FROM ${nativeRunFinalizations} f WHERE f.company_id = ${companyId}
        AND (f.issue_id IN (SELECT id FROM tree) OR f.run_id IN (SELECT id FROM relevant_runs))
        AND (f.lease_owner IS NOT NULL OR f.phase NOT IN ('committed', 'terminal_failure'))) THEN 'unsettled_finalization'
      WHEN EXISTS (SELECT 1 FROM ${environmentLeases} l WHERE l.company_id = ${companyId}
        AND (l.heartbeat_run_id IN (SELECT id FROM relevant_runs) OR l.issue_id IN (SELECT id FROM tree)
          OR l.execution_workspace_id IN (SELECT w.id FROM ${executionWorkspaces} w WHERE w.cwd = ${folder} OR w.provider_ref = ${folder}
            OR left(w.cwd, length(${folder}) + 1) = ${folder} || '/' OR left(w.provider_ref, length(${folder}) + 1) = ${folder} || '/'))
        AND (l.status = 'pending_cleanup' OR l.cleanup_status = 'failed' OR l.metadata ? 'nativeWorkspaceExportResume'
          OR (l.released_at IS NULL AND NOT coalesce(l.status = 'retained' AND l.lease_policy = 'reuse_by_environment' AND l.cleanup_status = 'success', false)))) THEN 'live_lease'
      WHEN EXISTS (SELECT 1 FROM ${issueRecoveryActions} WHERE company_id = ${companyId}
        AND source_issue_id IN (SELECT id FROM tree) AND status IN ('active', 'escalated')) THEN 'recovery_action'
      ELSE NULL END AS reason`);
  return rows[0]?.reason ?? null;
}

async function listDirectory(target: string) {
  const stat = await fs.lstat(target).catch(() => null);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return [];
  return (await fs.readdir(target)).sort();
}

type FolderSweepOptions = {
  dryRun: boolean;
  now: Date;
  orphanGraceMs: number;
  terminalDelayMs: number;
  restorePoint?: TaskDirectoryRestorePointOptions;
  signal?: AbortSignal;
  beforeDelete?: (workspace: Workspace) => Promise<void>;
};

const CONSUMER_SKIPS = new Set(["live_workspace", "retention_pending", "project_workspace", "live_runtime_service", "live_run",
  "unsettled_finalization", "live_lease", "recovery_action"]);

async function inspectTaskDirectoryFolder(db: Db, companyId: string, name: string, options: FolderSweepOptions): Promise<TaskDirectoryFolderResult | null> {
  const nowMs = options.now.getTime();
  const root = await isolatedTaskDirectoriesRoot();
  if (!root) return null;
  const companyDir = path.join(root, companyId);
  const folder = path.join(companyDir, name);
  const result: TaskDirectoryFolderResult = { companyId, issueId: name, outcome: "skipped", reason: null, candidateBytes: 0, reclaimedBytes: 0 };
  const retry = (at: number) => { result.retryAt = result.retryAt === undefined ? at : Math.min(result.retryAt, at); };
  try {
    if (!UUID.test(name) || !UUID.test(companyId)) throw new Error("unrecognized_task_directory_name");
    const stat = await fs.lstat(folder).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) return null;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("unsafe_task_directory");
    const rows = await folderRows(db, folder);
    if (rows.some(row => !["archived", "cleanup_failed"].includes(row.status) || row.closedAt === null)) return null;
    if (rows.some(row => hasPendingTaskDirectoryRetention(row))) throw new Error("retention_pending");
    const [issue] = await db.select({ id: issues.id, executionWorkspaceId: issues.executionWorkspaceId }).from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, name)));
    const tree = issue ? await issueTreeState(db, companyId, name) : { exists: false, open: false, closedAt: null };
    if (tree.exists && (tree.open || !tree.closedAt)) throw new Error("issue_open");
    const bound = issue ? rows.find(row => row.id === issue.executionWorkspaceId) : undefined;
    if (bound) {
      if (bound.cwd !== folder || !await isIsolatedTaskDirectoryWorkspace(bound)) throw new Error("bound_workspace");
      result.executionWorkspaceId = bound.id;
      const dueAt = tree.closedAt!.getTime() + options.terminalDelayMs;
      if (dueAt > nowMs) { retry(dueAt); throw new Error("not_due"); }
      const expiration = await expireIsolatedTaskDirectory(db, bound, { dryRun: options.dryRun, now: options.now,
        notBefore: new Date(dueAt), restorePoint: options.restorePoint, signal: options.signal, beforeDelete: options.beforeDelete });
      result.candidateBytes = expiration.candidateBytes;
      result.reclaimedBytes = expiration.reclaimedBytes;
      result.reason = expiration.skipReason;
      if (expiration.failure) result.failure = expiration.failure;
      result.outcome = expiration.expired ? "preserved_and_removed" : options.dryRun && expiration.candidate ? "dry_run" : "skipped";
      if (isRetryableTaskDirectorySkip(expiration.skipReason)) retry(nowMs + TASK_DIRECTORY_RETRY_MS);
      return result;
    }
    if (tree.exists && tree.closedAt!.getTime() + options.orphanGraceMs > nowMs) {
      retry(tree.closedAt!.getTime() + options.orphanGraceMs);
      throw new Error("grace_pending");
    }
    const newest = await newestTaskDirectoryMtime(folder, options.signal);
    if (newest + options.orphanGraceMs > nowMs) {
      retry(newest + options.orphanGraceMs);
      throw new Error("recently_modified");
    }
    await withIsolatedRepositorySourceLock(db, companyId, name, async () => {
      if (await directoryState(folder) !== "present") throw new Error("task_directory_changed");
      const current = await folderRows(db, folder);
      if (current.some(row => !["archived", "cleanup_failed"].includes(row.status) || row.closedAt === null)) throw new Error("live_workspace");
      if (current.some(row => hasPendingTaskDirectoryRetention(row))) throw new Error("retention_pending");
      const [currentIssue] = await db.select({ executionWorkspaceId: issues.executionWorkspaceId }).from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, name)));
      if (Boolean(currentIssue) !== Boolean(issue) || (currentIssue && currentIssue.executionWorkspaceId !== issue!.executionWorkspaceId)) {
        throw new Error("task_directory_changed");
      }
      const consumer = await orphanConsumer(db, companyId, name, folder);
      if (consumer) throw new Error(consumer);
      if (tree.exists) {
        const latest = await issueTreeState(db, companyId, name);
        if (latest.open || !latest.closedAt || latest.closedAt.getTime() + options.orphanGraceMs > nowMs) throw new Error("issue_open");
      }
      result.candidateBytes = await allocatedBytes(folder, () => { options.signal?.throwIfAborted(); return true; }).catch(() => 0);
      if (options.dryRun) {
        result.outcome = "dry_run";
        return;
      }
      const trash = shortSiblingName(folder, ".expired-");
      await fs.rename(folder, trash);
      await removeTaskDirectoryTree(trash).catch(() => {
        result.walkRetryAt = nowMs + TASK_DIRECTORY_RETRY_MS;
        throw new Error("task_directory_trash_pending");
      });
      result.outcome = "removed";
      result.reclaimedBytes = result.candidateBytes;
    }, true);
  } catch (error) {
    options.signal?.throwIfAborted();
    result.reason = skipReason(error);
    if (result.reason === "inspection_failed") result.failure = describeGitExpirationFailure(error);
    if (isRetryableTaskDirectorySkip(result.reason) || CONSUMER_SKIPS.has(result.reason)) retry(nowMs + TASK_DIRECTORY_RETRY_MS);
  }
  return result;
}

export async function inspectIsolatedTaskDirectoryFolders(db: Db, folders: Array<{ companyId: string; issueId: string }>, options: FolderSweepOptions) {
  const results: TaskDirectoryFolderResult[] = [];
  for (const folder of folders) {
    options.signal?.throwIfAborted();
    if (!IDENTITY.test(folder.companyId) || !IDENTITY.test(folder.issueId)) continue;
    const result = await inspectTaskDirectoryFolder(db, folder.companyId, folder.issueId, options);
    if (result) results.push(result);
  }
  return results;
}

export async function sweepIsolatedTaskDirectories(db: Db, options: FolderSweepOptions & { after?: string | null; limit?: number }):
  Promise<{ results: TaskDirectoryFolderResult[]; next: string | null; retryAt: number | null }> {
  const results: TaskDirectoryFolderResult[] = [];
  const limit = options.limit ?? 8;
  const nowMs = options.now.getTime();
  let retryAt: number | null = null;
  const retry = (at: number) => { retryAt = retryAt === null ? at : Math.min(retryAt, at); };
  const root = await isolatedTaskDirectoriesRoot();
  if (!root) return { results, next: null, retryAt };
  const rootStat = await fs.lstat(root).catch(() => null);
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) return { results, next: null, retryAt };
  const [afterCompany, afterIssue] = options.after?.split("/") ?? [];
  let inspected = 0;
  let lastPosition: string | null = null;
  for (const companyId of await listDirectory(root)) {
    if (!IDENTITY.test(companyId)) continue;
    const companyDir = path.join(root, companyId);
    for (const name of await listDirectory(companyDir)) {
      options.signal?.throwIfAborted();
      if (afterCompany !== undefined && (companyId < afterCompany || (companyId === afterCompany && name <= afterIssue!))) continue;
      if (inspected >= limit) return { results, next: lastPosition, retryAt };
      inspected += 1;
      lastPosition = `${companyId}/${name}`;
      if (TRASH.test(name)) {
        const folder = path.join(companyDir, name);
        const stat = await fs.lstat(folder).catch(() => null);
        if (!stat || options.dryRun) continue;
        const touched = Math.max(stat.mtimeMs, stat.ctimeMs);
        if (touched + TRASH_GRACE_MS > nowMs) { retry(touched + TRASH_GRACE_MS); continue; }
        await removeTaskDirectoryTree(folder).catch(() => retry(nowMs + TASK_DIRECTORY_RETRY_MS));
        continue;
      }
      const result = await inspectTaskDirectoryFolder(db, companyId, name, options);
      if (result) results.push(result);
    }
  }
  return { results, next: null, retryAt };
}

export async function taskDirectoryFoldersForHints(db: Db, hints: { workspaceIds: string[]; issueIds: string[] }) {
  const folders = new Map<string, { companyId: string; issueId: string }>();
  const workspaceIds = hints.workspaceIds.filter(id => UUID.test(id));
  const issueIds = hints.issueIds.filter(id => UUID.test(id));
  if (workspaceIds.length > 0) {
    const rows = await db.select({ companyId: executionWorkspaces.companyId, sourceIssueId: executionWorkspaces.sourceIssueId })
      .from(executionWorkspaces).where(and(inArray(executionWorkspaces.id, workspaceIds),
        inArray(executionWorkspaces.status, ["archived", "cleanup_failed"]), eq(executionWorkspaces.strategyType, "project_primary")));
    for (const row of rows) if (row.sourceIssueId) folders.set(`${row.companyId}/${row.sourceIssueId}`, { companyId: row.companyId, issueId: row.sourceIssueId });
  }
  if (issueIds.length > 0) {
    const rows = await db.execute<{ id: string; company_id: string }>(sql`
      WITH RECURSIVE closed_up AS (
        SELECT id, parent_id, company_id, 0 AS depth FROM ${issues}
        WHERE id IN (${sql.join(issueIds.map(id => sql`${id}::uuid`), sql`, `)}) AND status IN ('done', 'cancelled')
        UNION
        SELECT p.id, p.parent_id, p.company_id, c.depth + 1 FROM ${issues} p
        JOIN closed_up c ON p.id = c.parent_id AND p.company_id = c.company_id WHERE c.depth < 64
      )
      SELECT DISTINCT id, company_id FROM closed_up`);
    for (const row of rows) folders.set(`${row.company_id}/${row.id}`, { companyId: row.company_id, issueId: row.id });
  }
  const present: Array<{ companyId: string; issueId: string }> = [];
  for (const folder of folders.values()) {
    const target = await canonicalTaskDirectory(folder.companyId, folder.issueId);
    if (target && await exists(target)) present.push(folder);
  }
  return present;
}

export function taskDirectoryCandidateFilter() {
  return and(inArray(executionWorkspaces.status, ["archived", "cleanup_failed"]),
    sql`${executionWorkspaces.metadata}->${TASK_DIRECTORY_RETENTION_KEY}->>'removed' = 'false'`);
}

export type IsolatedWorkspaceAttemptsSweepResult = {
  inspected: number;
  removed: number;
  archived: number;
  reclaimedBytes: number;
  skipped: Record<string, number>;
  next: string | null;
};

async function hasSelectedOrBoundIssue(
  db: DbOrTx,
  companyId: string,
  workspaceIds: string[],
  options: { openOnly?: boolean } = {},
) {
  if (workspaceIds.length === 0) return false;
  const idList = sql.join(workspaceIds.map(id => sql`${id}`), sql`, `);
  const openClause = options.openOnly ? sql`AND status NOT IN ('done', 'cancelled')` : sql``;
  const rows = await db.execute<{ found: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM ${issues}
      WHERE company_id = ${companyId}
        ${openClause}
        AND (
          execution_workspace_id IN (${sql.join(workspaceIds.map(id => sql`${id}::uuid`), sql`, `)})
          OR (workspace_selection->'selection'->>'kind' = 'existing'
            AND workspace_selection->'selection'->>'workspaceId' IN (${idList}))
          OR (workspace_pending_selection->'intent'->'selection'->>'kind' = 'existing'
            AND workspace_pending_selection->'intent'->'selection'->>'workspaceId' IN (${idList}))
        )
    ) AS found`);
  return rows[0]?.found === true;
}

async function supersededAttemptConsumer(
  db: DbOrTx,
  companyId: string,
  attemptId: string,
  folder: string,
  workspaceIds: string[],
) {
  const isUuidAttempt = UUID.test(attemptId);
  const wsUuidList = workspaceIds.length > 0
    ? sql.join(workspaceIds.map(id => sql`${id}::uuid`), sql`, `)
    : null;
  const wsTextList = workspaceIds.length > 0
    ? sql.join(workspaceIds.map(id => sql`${id}`), sql`, `)
    : null;

  const runPredicates = [];
  if (isUuidAttempt) runPredicates.push(sql`id = ${attemptId}::uuid`);
  if (wsTextList) {
    runPredicates.push(sql`(context_snapshot ? 'executionWorkspaceId' AND (context_snapshot ->> 'executionWorkspaceId') IN (${wsTextList}))`);
  }
  const relevantRunsSql = runPredicates.length > 0
    ? sql`SELECT r.id, r.status, r.finished_at, r.controller_lease_expires_at
      FROM ${heartbeatRuns} r
      WHERE r.company_id = ${companyId} AND (${sql.join(runPredicates, sql` OR `)})`
    : sql`SELECT r.id, r.status, r.finished_at, r.controller_lease_expires_at
      FROM ${heartbeatRuns} r WHERE false`;

  const wsServiceClause = wsUuidList
    ? sql`OR execution_workspace_id IN (${wsUuidList})`
    : sql``;
  const leaseWsClause = wsUuidList
    ? sql`OR l.execution_workspace_id IN (${wsUuidList})`
    : sql``;
  const boundRunClause = isUuidAttempt
    ? sql`EXISTS (SELECT 1 FROM ${issues} WHERE company_id = ${companyId}
        AND (checkout_run_id = ${attemptId}::uuid OR execution_run_id = ${attemptId}::uuid))`
    : sql`false`;
  const opMatchPredicates = [
    sql`o.cwd = ${folder}`,
    sql`left(o.cwd, length(${folder}) + 1) = ${folder} || '/'`,
    sql`o.heartbeat_run_id IN (SELECT id FROM attempt_runs)`,
  ];
  if (isUuidAttempt) opMatchPredicates.push(sql`o.heartbeat_run_id = ${attemptId}::uuid`);
  if (wsUuidList) opMatchPredicates.push(sql`o.execution_workspace_id IN (${wsUuidList})`);
  const opClause = sql`EXISTS (SELECT 1 FROM ${workspaceOperations} o WHERE o.company_id = ${companyId}
    AND (${sql.join(opMatchPredicates, sql` OR `)})
    AND (o.status IN ('running', 'pending') OR o.metadata->>'uncertain' = 'true'))`;

  const rows = await db.execute<{ reason: string | null }>(sql`
    WITH attempt_runs AS (${relevantRunsSql})
    SELECT CASE
      WHEN EXISTS (SELECT 1 FROM ${projectWorkspaces} WHERE cwd = ${folder} OR left(cwd, length(${folder}) + 1) = ${folder} || '/') THEN 'project_workspace'
      WHEN EXISTS (SELECT 1 FROM ${workspaceRuntimeServices} WHERE status <> 'stopped'
        AND (cwd = ${folder} OR left(cwd, length(${folder}) + 1) = ${folder} || '/' ${wsServiceClause})) THEN 'live_runtime_service'
      WHEN ${boundRunClause} THEN 'bound_issue_run'
      WHEN EXISTS (SELECT 1 FROM attempt_runs WHERE status NOT IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')
        OR finished_at IS NULL OR controller_lease_expires_at > now()) THEN 'live_run'
      WHEN EXISTS (SELECT 1 FROM ${nativeRunFinalizations} f WHERE f.company_id = ${companyId}
        AND f.run_id IN (SELECT id FROM attempt_runs)
        AND (f.lease_owner IS NOT NULL OR f.phase NOT IN ('committed', 'terminal_failure'))) THEN 'unsettled_finalization'
      WHEN EXISTS (SELECT 1 FROM ${environmentLeases} l WHERE l.company_id = ${companyId}
        AND (l.heartbeat_run_id IN (SELECT id FROM attempt_runs)
          ${leaseWsClause}
          OR l.execution_workspace_id IN (SELECT w.id FROM ${executionWorkspaces} w WHERE w.cwd = ${folder} OR w.provider_ref = ${folder}
            OR left(w.cwd, length(${folder}) + 1) = ${folder} || '/' OR left(w.provider_ref, length(${folder}) + 1) = ${folder} || '/'))
        AND (l.status = 'pending_cleanup' OR l.cleanup_status = 'failed' OR l.metadata ? 'nativeWorkspaceExportResume'
          OR (l.released_at IS NULL AND NOT coalesce(l.status = 'retained' AND l.lease_policy = 'reuse_by_environment' AND l.cleanup_status = 'success', false)))) THEN 'live_lease'
      WHEN ${opClause} THEN 'workspace_operation'
      ELSE NULL END AS reason`);
  return rows[0]?.reason ?? null;
}

/** Retire only this failed run's fresh directory, after the environment
 * lease settles. A retry can own the issue by now, or reuse this workspace. */
export async function removeUnusedBootstrapAttempt(db: Db, companyId: string, issueId: string, runId: string, workspaceId: string) {
  if (![companyId, issueId, runId, workspaceId].every(id => UUID.test(id))) return;
  const root = await isolatedWorkspaceAttemptsRoot();
  if (!root) return;
  const folder = path.join(root, companyId, issueId, runId);
  if (await directoryState(folder) !== "present") return;
  await withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
    const newest = await newestTaskDirectoryMtime(folder);
    const retired = await db.transaction(async tx => {
      const [lock] = await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${"execution_workspace_lifecycle:" + workspaceId}, 0)) as acquired`);
      if (!lock?.acquired) return false;
      const [task] = await tx.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
        .for("update", { skipLocked: true });
      if (!task || task.executionRunId || task.checkoutRunId || task.workspacePendingSelection) return false;
      const rows = await folderRows(tx, folder);
      const row = rows[0];
      if (rows.length !== 1 || row.id !== workspaceId || row.sourceIssueId !== issueId || row.companyId !== companyId
        || row.cwd !== folder || row.mode !== "isolated_workspace" || row.strategyType !== "project_primary"
        || row.providerType !== "local_fs" || row.metadata?.remoteWorkspace || row.metadata?.reopenPendingConsumption
        || hasPendingTaskDirectoryRetention(row)) return false;
      const [failed] = await tx.select({ finishedAt: heartbeatRuns.finishedAt }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.nativeIssueId, issueId), eq(heartbeatRuns.id, runId),
        eq(heartbeatRuns.status, "failed"), sql`${heartbeatRuns.runnerProfileJson}#>>'{nativeWorkspaceSyncReleasedUnchanged,workspaceId}' = ${workspaceId}`));
      if (!failed?.finishedAt || newest > failed.finishedAt.getTime()
        || await supersededAttemptConsumer(tx, companyId, runId, folder, [workspaceId])) return false;
      if (task.executionWorkspaceId === workspaceId) {
        await tx.update(issues).set({ executionWorkspaceId: null, executionWorkspacePreference: null,
          workspaceBindingRevision: task.workspaceBindingRevision + 1 }).where(eq(issues.id, issueId));
      }
      if (await hasSelectedOrBoundIssue(tx, companyId, [workspaceId])) throw new Error("bound_workspace");
      const now = new Date();
      await tx.update(executionWorkspaces).set({ status: "archived", closedAt: now, cleanupEligibleAt: now,
        cleanupReason: "unused_bootstrap_attempt", updatedAt: now }).where(eq(executionWorkspaces.id, workspaceId));
      return true;
    });
    if (retired && await directoryState(folder) === "present") await removeTaskDirectoryTree(folder);
  }, true);
}

/**
 * Remove settled `isolated-workspace-attempts/<companyId>/<issueId>/<attemptId>`
 * directories directly without creating staging files so it works even at ENOSPC:
 *
 * 1. Terminal (or deleted) issue trees past `orphanGraceMs` with no active consumers
 *    (archiving stale active attempt workspace rows and unbinding closed issues).
 * 2. Superseded attempts on open issues that are no longer bound or selected by any
 *    issue, past `orphanGraceMs`, and free of attempt-scoped live runs, leases,
 *    finalizations, operations, or runtime services.
 */
export async function sweepIsolatedWorkspaceAttempts(db: Db, options: {
  dryRun: boolean;
  now: Date;
  orphanGraceMs: number;
  after?: string | null;
  limit?: number;
  maxScanned?: number;
  signal?: AbortSignal;
}): Promise<IsolatedWorkspaceAttemptsSweepResult> {
  const result: IsolatedWorkspaceAttemptsSweepResult = {
    inspected: 0,
    removed: 0,
    archived: 0,
    reclaimedBytes: 0,
    skipped: {},
    next: null,
  };
  const skip = (reason: string) => {
    result.skipped[reason] = (result.skipped[reason] ?? 0) + 1;
  };
  const limit = Math.max(1, options.limit ?? 50);
  const maxScanned = Math.max(limit, options.maxScanned ?? 500);
  let scanned = 0;
  let acted = 0;
  let lastKey: string | null = null;
  const nowMs = options.now.getTime();
  const root = await isolatedWorkspaceAttemptsRoot();
  if (!root) return result;
  const rootStat = await fs.lstat(root).catch(() => null);
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) return result;

  for (const companyId of await listDirectory(root)) {
    options.signal?.throwIfAborted();
    if (!UUID.test(companyId)) continue;
    const companyDir = path.join(root, companyId);
    for (const issueId of await listDirectory(companyDir)) {
      options.signal?.throwIfAborted();
      if (!UUID.test(issueId)) continue;
      const issueDir = path.join(companyDir, issueId);
      const issueStat = await fs.lstat(issueDir).catch(() => null);
      if (!issueStat || !issueStat.isDirectory() || issueStat.isSymbolicLink()) continue;

      const attempts = await listDirectory(issueDir);
      if (attempts.length === 0) {
        if (!options.dryRun) await fs.rmdir(issueDir).catch(() => undefined);
        continue;
      }

      const tree = await issueTreeState(db, companyId, issueId);
      const isTerminalTree = !tree.exists || (!tree.open && tree.closedAt !== null);
      if (tree.exists && !tree.open && tree.closedAt && tree.closedAt.getTime() + options.orphanGraceMs > nowMs) {
        skip("grace_pending");
        continue;
      }

      for (const attemptId of attempts) {
        options.signal?.throwIfAborted();
        const key = `${companyId}/${issueId}/${attemptId}`;
        if (options.after && key <= options.after) continue;
        if (acted >= limit || scanned >= maxScanned) {
          result.next = lastKey;
          return result;
        }
        scanned += 1;
        lastKey = key;
        if (!IDENTITY.test(attemptId)) {
          skip("unrecognized_attempt_name");
          continue;
        }
        result.inspected += 1;
        const attemptDir = path.join(issueDir, attemptId);
        try {
          if (await directoryState(attemptDir) !== "present") continue;
          const newest = await newestTaskDirectoryMtime(attemptDir, options.signal);
          if (newest + options.orphanGraceMs > nowMs) {
            skip("recently_modified");
            continue;
          }
          await withIsolatedRepositorySourceLock(db, companyId, issueId, async () => {
            if (await directoryState(attemptDir) !== "present") throw new Error("task_directory_changed");
            const current = await folderRows(db, attemptDir);
            if (current.some(row => hasPendingTaskDirectoryRetention(row))) {
              throw new Error("retention_pending");
            }
            const rowIds = current.map(row => row.id);
            const openRows = current.filter(row => !["archived", "cleanup_failed"].includes(row.status) || row.closedAt === null);
            const latest = await issueTreeState(db, companyId, issueId);
            const latestTerminal = !latest.exists || (!latest.open && latest.closedAt !== null);

            if (latestTerminal) {
              if (latest.exists && latest.closedAt!.getTime() + options.orphanGraceMs > nowMs) {
                throw new Error("grace_pending");
              }
              const consumer = await orphanConsumer(db, companyId, issueId, attemptDir);
              if (consumer) throw new Error(consumer);
              const attemptConsumer = await supersededAttemptConsumer(db, companyId, attemptId, attemptDir, rowIds);
              if (attemptConsumer) throw new Error(attemptConsumer);
              if (await hasSelectedOrBoundIssue(db, companyId, rowIds, { openOnly: true })) {
                throw new Error("bound_workspace");
              }
              const bytes = await allocatedBytes(attemptDir, () => { options.signal?.throwIfAborted(); return true; }).catch(() => 0);
              if (!options.dryRun) {
                if (openRows.length > 0 || rowIds.length > 0) {
                  await db.transaction(async tx => {
                    if (await hasSelectedOrBoundIssue(tx, companyId, rowIds, { openOnly: true })) {
                      throw new Error("bound_workspace");
                    }
                    const txConsumer = await orphanConsumer(tx, companyId, issueId, attemptDir);
                    if (txConsumer) throw new Error(txConsumer);
                    if (rowIds.length > 0) {
                      await tx.update(issues).set({ executionWorkspaceId: null, updatedAt: options.now }).where(and(
                        eq(issues.companyId, companyId),
                        inArray(issues.executionWorkspaceId, rowIds),
                        sql`${issues.status} IN ('done', 'cancelled')`,
                      ));
                    }
                    if (openRows.length > 0) {
                      await tx.update(executionWorkspaces).set({
                        status: "archived",
                        closedAt: options.now,
                        cleanupEligibleAt: options.now,
                        cleanupReason: ISOLATED_ATTEMPT_TERMINAL_REASON,
                        updatedAt: options.now,
                      }).where(inArray(executionWorkspaces.id, openRows.map(row => row.id)));
                      result.archived += openRows.length;
                    }
                  });
                }
                await removeTaskDirectoryTree(attemptDir);
                result.removed += 1;
                result.reclaimedBytes += bytes;
              }
              acted += 1;
              return;
            }

            // Open issue: only reclaim attempts that are clearly superseded and unbound.
            if (isTerminalTree) throw new Error("issue_open");
            if (await hasSelectedOrBoundIssue(db, companyId, rowIds)) {
              throw new Error("bound_workspace");
            }
            const attemptConsumer = await supersededAttemptConsumer(db, companyId, attemptId, attemptDir, rowIds);
            if (attemptConsumer) throw new Error(attemptConsumer);
            const bytes = await allocatedBytes(attemptDir, () => { options.signal?.throwIfAborted(); return true; }).catch(() => 0);
            if (!options.dryRun) {
              if (openRows.length > 0) {
                await db.transaction(async tx => {
                  if (await hasSelectedOrBoundIssue(tx, companyId, rowIds)) {
                    throw new Error("bound_workspace");
                  }
                  const txConsumer = await supersededAttemptConsumer(tx, companyId, attemptId, attemptDir, rowIds);
                  if (txConsumer) throw new Error(txConsumer);
                  await tx.update(executionWorkspaces).set({
                    status: "archived",
                    closedAt: options.now,
                    cleanupEligibleAt: options.now,
                    cleanupReason: ISOLATED_ATTEMPT_SUPERSEDED_REASON,
                    updatedAt: options.now,
                  }).where(inArray(executionWorkspaces.id, openRows.map(row => row.id)));
                  result.archived += openRows.length;
                });
              }
              await removeTaskDirectoryTree(attemptDir);
              result.removed += 1;
              result.reclaimedBytes += bytes;
            }
            acted += 1;
          }, true);
        } catch (error) {
          options.signal?.throwIfAborted();
          skip(skipReason(error));
        }
      }

      if (!options.dryRun) {
        const remaining = await listDirectory(issueDir);
        if (remaining.length === 0) await fs.rmdir(issueDir).catch(() => undefined);
      }
    }
  }
  return result;
}

export type IsolatedTaskDirectoriesPressureSweepResult = {
  inspected: number;
  removed: number;
  preservedAndRemoved: number;
  archived: number;
  reclaimedBytes: number;
  skipped: Record<string, number>;
  next: string | null;
};

/**
 * Reclaim settled terminal `isolated-workspaces/<companyId>/<issueId>` directories
 * under disk pressure without waiting for multi-day retention delays.
 *
 * - Orphans (no open workspace row and not bound by `issues.executionWorkspaceId`,
 *   including `shared_workspace` rows archived via PATCH) and leftover trash entries
 *   are removed directly (ENOSPC-safe) once their issue tree is terminal (or deleted)
 *   past `orphanGraceMs` and zero active consumers remain.
 * - Bound task directories (active or already-archived) are preserved in a durable
 *   restore point and archived/removed via `expireIsolatedTaskDirectory` with
 *   `terminalDelayMs: 0` when `restorePoint` is configured and durable.
 * - When `allowWithoutRestorePoint` is true (e.g. critical pressure / ENOSPC fallback),
 *   settled terminal bound task directories may be archived, unbound from their closed
 *   issues, and removed directly so the volume does not hit ENOSPC.
 * - Active/open issue trees and any directory with a live run, lease, runtime service,
 *   finalization, recovery action, or open bound issue are never touched.
 */
export async function sweepIsolatedTaskDirectoriesUnderPressure(db: Db, options: {
  dryRun: boolean;
  now: Date;
  orphanGraceMs: number;
  restorePoint?: TaskDirectoryRestorePointOptions;
  allowWithoutRestorePoint?: boolean | (() => boolean | Promise<boolean>);
  after?: string | null;
  limit?: number;
  maxScanned?: number;
  signal?: AbortSignal;
}): Promise<IsolatedTaskDirectoriesPressureSweepResult> {
  const shouldAllowWithoutRestorePoint = async () =>
    typeof options.allowWithoutRestorePoint === "function"
      ? Boolean(await options.allowWithoutRestorePoint())
      : Boolean(options.allowWithoutRestorePoint);
  const result: IsolatedTaskDirectoriesPressureSweepResult = {
    inspected: 0,
    removed: 0,
    preservedAndRemoved: 0,
    archived: 0,
    reclaimedBytes: 0,
    skipped: {},
    next: null,
  };
  const skip = (reason: string) => {
    result.skipped[reason] = (result.skipped[reason] ?? 0) + 1;
  };
  const limit = Math.max(1, options.limit ?? 50);
  const maxScanned = Math.max(limit, options.maxScanned ?? 500);
  const nowMs = options.now.getTime();
  const root = await isolatedTaskDirectoriesRoot();
  if (!root) return result;
  const rootStat = await fs.lstat(root).catch(() => null);
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) return result;

  const [afterCompany, afterName] = options.after?.split("/") ?? [];
  let scanned = 0;
  let lastPosition: string | null = null;

  for (const companyId of await listDirectory(root)) {
    options.signal?.throwIfAborted();
    if (!IDENTITY.test(companyId)) continue;
    const companyDir = path.join(root, companyId);
    for (const name of await listDirectory(companyDir)) {
      options.signal?.throwIfAborted();
      if (afterCompany !== undefined && (companyId < afterCompany || (companyId === afterCompany && name <= afterName!))) continue;
      if (result.removed + result.preservedAndRemoved >= limit || scanned >= maxScanned) {
        result.next = lastPosition;
        return result;
      }
      scanned += 1;
      lastPosition = `${companyId}/${name}`;

      const folder = path.join(companyDir, name);
      if (TRASH.test(name)) {
        result.inspected += 1;
        const stat = await fs.lstat(folder).catch(() => null);
        if (!stat) continue;
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          skip("unsafe_task_directory");
          continue;
        }
        const graceMs = name.startsWith(".restoring-") ? Math.max(options.orphanGraceMs, TRASH_GRACE_MS) : options.orphanGraceMs;
        const touched = Math.max(stat.mtimeMs, stat.ctimeMs);
        if (touched + graceMs > nowMs) {
          skip("grace_pending");
          continue;
        }
        const bytes = await allocatedBytes(folder, () => { options.signal?.throwIfAborted(); return true; }).catch(() => 0);
        if (!options.dryRun) {
          try {
            await removeTaskDirectoryTree(folder);
            result.removed += 1;
            result.reclaimedBytes += bytes;
          } catch (error) {
            options.signal?.throwIfAborted();
            skip(skipReason(error));
          }
        }
        continue;
      }

      if (!UUID.test(companyId) || !UUID.test(name)) {
        skip("unrecognized_task_directory_name");
        continue;
      }

      try {
        if (await directoryState(folder) !== "present") continue;
        const tree = await issueTreeState(db, companyId, name);
        if (tree.exists && (tree.open || !tree.closedAt)) {
          skip("issue_open");
          continue;
        }
        if (tree.exists && tree.closedAt!.getTime() + options.orphanGraceMs > nowMs) {
          skip("grace_pending");
          continue;
        }

        result.inspected += 1;
        const rows = await folderRows(db, folder);
        const openRows = rows.filter(row => !["archived", "cleanup_failed"].includes(row.status) || row.closedAt === null);
        const pendingRetention = rows.find(row => hasPendingTaskDirectoryRetention(row));
        const [issue] = await db.select({ id: issues.id, executionWorkspaceId: issues.executionWorkspaceId }).from(issues)
          .where(and(eq(issues.companyId, companyId), eq(issues.id, name)));
        const bound = issue ? rows.find(row => row.id === issue.executionWorkspaceId) : undefined;

        // 1. Finish any interrupted restore-point removal first.
        if (pendingRetention) {
          const expiration = await expireIsolatedTaskDirectory(db, pendingRetention, {
            dryRun: options.dryRun,
            now: options.now,
            notBefore: new Date(0),
            terminalGraceMs: options.orphanGraceMs,
            restorePoint: options.restorePoint,
            signal: options.signal,
          });
          if (expiration.expired) {
            result.preservedAndRemoved += 1;
            result.reclaimedBytes += expiration.reclaimedBytes;
          } else if (!options.dryRun || !expiration.candidate) {
            skip(expiration.skipReason ?? "not_expired");
          }
          continue;
        }

        // 2. Bound task directory (active or already archived).
        if (bound) {
          if (bound.cwd !== folder || !await isIsolatedTaskDirectoryWorkspace(bound)) {
            skip("bound_workspace");
            continue;
          }
          if (openRows.some(row => row.id !== bound.id)) {
            skip("live_workspace");
            continue;
          }
          const newest = await newestTaskDirectoryMtime(folder, options.signal);
          if (newest + options.orphanGraceMs > nowMs) {
            skip("recently_modified");
            continue;
          }
          const wasOpen = openRows.some(row => row.id === bound.id);
          if (options.restorePoint?.keyDurable) {
            const expiration = await expireIsolatedTaskDirectory(db, bound, {
              dryRun: options.dryRun,
              now: options.now,
              notBefore: new Date(0),
              terminalGraceMs: options.orphanGraceMs,
              restorePoint: options.restorePoint,
              signal: options.signal,
            });
            if (expiration.expired) {
              result.preservedAndRemoved += 1;
              result.reclaimedBytes += expiration.reclaimedBytes;
              if (wasOpen) result.archived += 1;
              continue;
            }
            if (options.dryRun && expiration.candidate) continue;
            if (!(expiration.failure?.code === "ENOSPC" && await shouldAllowWithoutRestorePoint())) {
              skip(expiration.skipReason ?? "not_expired");
              continue;
            }
          } else if (!await shouldAllowWithoutRestorePoint()) {
            skip(options.restorePoint ? "restore_point_key_not_durable" : "restore_points_disabled");
            continue;
          }

          await withIsolatedRepositorySourceLock(db, companyId, name, () =>
            withDedicatedDbConnection(db, connection => connection.transaction(async tx => {
              if (!await shouldAllowWithoutRestorePoint()) throw new Error("critical_pressure_cleared");
              const acquired = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(hashtextextended(${`execution_workspace_lifecycle:${bound.id}`}, 0)) as locked`);
              if (!acquired[0]?.locked) throw new Error("lifecycle_busy");
              const [workspace] = await db.select().from(executionWorkspaces).where(and(
                eq(executionWorkspaces.id, bound.id),
                eq(executionWorkspaces.companyId, companyId),
              ));
              if (!workspace || workspace.updatedAt.getTime() !== bound.updatedAt.getTime()) throw new Error("workspace_changed");
              if (workspace.cwd !== folder || !await isIsolatedTaskDirectoryWorkspace(workspace)) throw new Error("bound_workspace");
              if (hasPendingTaskDirectoryRetention(workspace)) throw new Error("retention_pending");
              if (!await isGitWorkspaceExpirationEligible(tx, workspace, options.now, undefined,
                { closedSiblingsAllowed: true, terminalGraceMs: options.orphanGraceMs })) {
                throw new Error("live_or_unresolved_consumer");
              }
              const latestTree = await issueTreeState(tx, companyId, name);
              if (latestTree.exists && (latestTree.open || !latestTree.closedAt || latestTree.closedAt.getTime() + options.orphanGraceMs > nowMs)) {
                throw new Error("issue_open");
              }
              if (await hasOpenBoundIssue(tx, companyId, [workspace.id])) throw new Error("live_or_unresolved_consumer");
              if (await directoryState(folder) !== "present") throw new Error("task_directory_changed");
              const bytes = await allocatedBytes(folder, () => { options.signal?.throwIfAborted(); return true; }).catch(() => 0);
              if (!options.dryRun) {
                const isOpen = !["archived", "cleanup_failed"].includes(workspace.status) || workspace.closedAt === null;
                await db.transaction(async archiveTx => {
                  if (isOpen) {
                    const generation = Number(workspace.metadata?.lifecycleGeneration ?? 0) + 1;
                    const metadata = { ...workspace.metadata, lifecycleGeneration: generation };
                    await archiveTx.update(executionWorkspaces).set({
                      status: "archived",
                      closedAt: options.now,
                      cleanupEligibleAt: options.now,
                      cleanupReason: TASK_DIRECTORY_PRESSURE_REASON,
                      metadata,
                      updatedAt: options.now,
                    }).where(eq(executionWorkspaces.id, workspace.id));
                  }
                  await archiveTx.update(issues).set({
                    executionWorkspaceId: null,
                    updatedAt: options.now,
                  }).where(and(
                    eq(issues.companyId, companyId),
                    eq(issues.executionWorkspaceId, workspace.id),
                    inArray(issues.status, ["done", "cancelled"]),
                  ));
                });
                await removeTaskDirectoryTree(folder);
                await logActivity(db, {
                  companyId,
                  actorType: "system",
                  actorId: "worktree_disk_watermark",
                  action: "execution_workspace.task_directory_removed",
                  entityType: "execution_workspace",
                  entityId: workspace.id,
                  details: { sourceIssueId: name, reclaimedBytes: bytes, cleanupReason: TASK_DIRECTORY_PRESSURE_REASON },
                });
                result.removed += 1;
                result.reclaimedBytes += bytes;
                if (isOpen) result.archived += 1;
              }
            })), true);
          continue;
        }

        const newest = await newestTaskDirectoryMtime(folder, options.signal);
        if (newest + options.orphanGraceMs > nowMs) {
          skip("recently_modified");
          continue;
        }

        // 3. Unbound open isolated task directory row(s) whose issue tree is terminal.
        if (openRows.length > 0) {
          let allTaskDirs = true;
          for (const row of openRows) {
            if (row.cwd !== folder || !await isIsolatedTaskDirectoryWorkspace(row)) {
              allTaskDirs = false;
              break;
            }
          }
          if (!allTaskDirs) {
            skip("live_workspace");
            continue;
          }
          const openIds = openRows.map(row => row.id).sort();
          const openIdSet = new Set(openIds);
          await withIsolatedRepositorySourceLock(db, companyId, name, () =>
            withDedicatedDbConnection(db, connection => connection.transaction(async tx => {
              for (const workspaceId of openIds) {
                const acquired = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(hashtextextended(${`execution_workspace_lifecycle:${workspaceId}`}, 0)) as locked`);
                if (!acquired[0]?.locked) throw new Error("lifecycle_busy");
              }
              if (await directoryState(folder) !== "present") throw new Error("task_directory_changed");
              const current = await folderRows(tx, folder);
              const currentOpen = current.filter(row => !["archived", "cleanup_failed"].includes(row.status) || row.closedAt === null);
              if (currentOpen.some(row => !openIdSet.has(row.id) || row.cwd !== folder
                || row.metadata?.reopenPendingConsumption === true || row.metadata?.remoteWorkspaceMigration != null)) {
                throw new Error("live_workspace");
              }
              for (const row of currentOpen) {
                if (!await isIsolatedTaskDirectoryWorkspace(row)) throw new Error("live_workspace");
              }
              if (current.some(row => hasPendingTaskDirectoryRetention(row))) throw new Error("retention_pending");
              const [currentIssue] = await tx.select({ executionWorkspaceId: issues.executionWorkspaceId }).from(issues)
                .where(and(eq(issues.companyId, companyId), eq(issues.id, name)));
              if (Boolean(currentIssue) !== Boolean(issue)
                || (currentIssue && currentIssue.executionWorkspaceId !== issue!.executionWorkspaceId)
                || (currentIssue && current.some(row => row.id === currentIssue.executionWorkspaceId))) {
                throw new Error("task_directory_changed");
              }
              if (await hasOpenBoundIssue(tx, companyId, current.map(row => row.id))) throw new Error("live_or_unresolved_consumer");
              const consumer = await orphanConsumer(tx, companyId, name, folder);
              if (consumer) throw new Error(consumer);
              const latestTree = await issueTreeState(tx, companyId, name);
              if (latestTree.exists && (latestTree.open || !latestTree.closedAt || latestTree.closedAt.getTime() + options.orphanGraceMs > nowMs)) {
                throw new Error("issue_open");
              }
              const bytes = await allocatedBytes(folder, () => { options.signal?.throwIfAborted(); return true; }).catch(() => 0);
              if (!options.dryRun) {
                await db.transaction(async archiveTx => {
                  for (const row of currentOpen) {
                    const generation = Number(row.metadata?.lifecycleGeneration ?? 0) + 1;
                    const metadata = { ...row.metadata, lifecycleGeneration: generation };
                    await archiveTx.update(executionWorkspaces).set({
                      status: "archived",
                      closedAt: options.now,
                      cleanupEligibleAt: options.now,
                      cleanupReason: TASK_DIRECTORY_PRESSURE_REASON,
                      metadata,
                      updatedAt: options.now,
                    }).where(eq(executionWorkspaces.id, row.id));
                  }
                });
                await removeTaskDirectoryTree(folder);
                result.removed += 1;
                result.archived += currentOpen.length;
                result.reclaimedBytes += bytes;
              }
            })), true);
          continue;
        }

        // 4. Orphan / unbound archived task directory (direct ENOSPC-safe removal).
        await withIsolatedRepositorySourceLock(db, companyId, name, async () => {
          if (await directoryState(folder) !== "present") throw new Error("task_directory_changed");
          const current = await folderRows(db, folder);
          if (current.some(row => !["archived", "cleanup_failed"].includes(row.status) || row.closedAt === null)) {
            throw new Error("live_workspace");
          }
          if (current.some(row => hasPendingTaskDirectoryRetention(row))) {
            throw new Error("retention_pending");
          }
          const [currentIssue] = await db.select({ executionWorkspaceId: issues.executionWorkspaceId }).from(issues)
            .where(and(eq(issues.companyId, companyId), eq(issues.id, name)));
          if (Boolean(currentIssue) !== Boolean(issue) || (currentIssue && currentIssue.executionWorkspaceId !== issue!.executionWorkspaceId)) {
            throw new Error("task_directory_changed");
          }
          if (await hasOpenBoundIssue(db, companyId, current.map(row => row.id))) {
            throw new Error("live_or_unresolved_consumer");
          }
          const consumer = await orphanConsumer(db, companyId, name, folder);
          if (consumer) throw new Error(consumer);
          const latest = await issueTreeState(db, companyId, name);
          if (latest.exists && (latest.open || !latest.closedAt || latest.closedAt.getTime() + options.orphanGraceMs > nowMs)) {
            throw new Error("issue_open");
          }
          const bytes = await allocatedBytes(folder, () => { options.signal?.throwIfAborted(); return true; }).catch(() => 0);
          if (!options.dryRun) {
            await removeTaskDirectoryTree(folder);
            result.removed += 1;
            result.reclaimedBytes += bytes;
          }
        }, true);
      } catch (error) {
        options.signal?.throwIfAborted();
        skip(skipReason(error));
      }
    }
  }
  return result;
}

export type ArchivedTaskDirectoryCleanupResult = {
  outcome: "removed" | "preserved_and_removed" | "skipped";
  reason: string | null;
  reclaimedBytes: number;
};

/**
 * Clean up an isolated task directory immediately after `PATCH /api/execution-workspaces/:id`
 * transitions its workspace row to `archived`, when the source issue tree is completely
 * terminal (or deleted) and zero active consumers reference the directory.
 *
 * - For unbound archived rows (e.g. `shared_workspace` rows whose `issues.executionWorkspaceId`
 *   was cleared on archive), removes the directory directly under the source and lifecycle locks.
 * - For bound archived rows (e.g. `isolated_workspace` rows still bound to their source issue),
 *   saves a restore point and removes the directory via `expireIsolatedTaskDirectory` when
 *   restore points are enabled and durable; otherwise keeps the directory so reopenable files
 *   are never silently discarded.
 */
export async function cleanupArchivedIsolatedTaskDirectory(db: Db, snapshot: {
  id: string;
  companyId: string;
  sourceIssueId: string | null;
  strategyType: string;
  providerType: string;
  repoUrl: string | null;
  branchName: string | null;
  cwd: string | null;
  providerRef: string | null;
  mode: string;
}, options: {
  now: Date;
  capturedGeneration: number;
  restorePoint?: TaskDirectoryRestorePointOptions;
  signal?: AbortSignal;
}): Promise<ArchivedTaskDirectoryCleanupResult> {
  if (!await isIsolatedTaskDirectoryWorkspace(snapshot)) {
    return { outcome: "skipped", reason: "not_task_directory", reclaimedBytes: 0 };
  }
  const companyId = snapshot.companyId;
  const issueId = snapshot.sourceIssueId!;
  const cwd = snapshot.cwd!;

  const tree = await issueTreeState(db, companyId, issueId);
  if (tree.exists && (tree.open || !tree.closedAt)) {
    return { outcome: "skipped", reason: "issue_open", reclaimedBytes: 0 };
  }

  const [issue] = await db.select({ id: issues.id, executionWorkspaceId: issues.executionWorkspaceId }).from(issues)
    .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
  if (issue && issue.executionWorkspaceId === snapshot.id) {
    const [fresh] = await db.select().from(executionWorkspaces).where(and(
      eq(executionWorkspaces.id, snapshot.id),
      eq(executionWorkspaces.companyId, companyId),
    ));
    if (!fresh || fresh.status !== "archived" || fresh.closedAt === null
      || Number(fresh.metadata?.lifecycleGeneration ?? 0) !== options.capturedGeneration) {
      return { outcome: "skipped", reason: "workspace_changed", reclaimedBytes: 0 };
    }
    if (!options.restorePoint) {
      return { outcome: "skipped", reason: "restore_points_disabled", reclaimedBytes: 0 };
    }
    if (!options.restorePoint.keyDurable) {
      return { outcome: "skipped", reason: "restore_point_key_not_durable", reclaimedBytes: 0 };
    }
    const expiration = await expireIsolatedTaskDirectory(db, fresh, {
      dryRun: false,
      now: options.now,
      notBefore: new Date(0),
      terminalGraceMs: 0,
      restorePoint: options.restorePoint,
      signal: options.signal,
    });
    return {
      outcome: expiration.expired ? "preserved_and_removed" : "skipped",
      reason: expiration.skipReason,
      reclaimedBytes: expiration.reclaimedBytes,
    };
  }

  try {
    return await withIsolatedRepositorySourceLock(db, companyId, issueId, () =>
      withDedicatedDbConnection(db, connection => connection.transaction(async tx => {
        const acquired = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(hashtextextended(${`execution_workspace_lifecycle:${snapshot.id}`}, 0)) as locked`);
        if (!acquired[0]?.locked) throw new Error("lifecycle_busy");
        const [fresh] = await tx.select().from(executionWorkspaces).where(and(
          eq(executionWorkspaces.id, snapshot.id),
          eq(executionWorkspaces.companyId, companyId),
        ));
        if (!fresh || fresh.status !== "archived" || fresh.closedAt === null
          || Number(fresh.metadata?.lifecycleGeneration ?? 0) !== options.capturedGeneration) {
          throw new Error("workspace_changed");
        }
        if (hasPendingTaskDirectoryRetention(fresh)) throw new Error("retention_pending");
        if (await directoryState(cwd) !== "present") {
          return { outcome: "skipped" as const, reason: "missing_task_directory", reclaimedBytes: 0 };
        }
        const current = await folderRows(tx, cwd);
        if (current.some(row => !["archived", "cleanup_failed"].includes(row.status) || row.closedAt === null)) {
          throw new Error("live_workspace");
        }
        if (current.some(row => hasPendingTaskDirectoryRetention(row))) {
          throw new Error("retention_pending");
        }
        const [currentIssue] = await tx.select({ executionWorkspaceId: issues.executionWorkspaceId }).from(issues)
          .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
        if (currentIssue && currentIssue.executionWorkspaceId === fresh.id) {
          throw new Error("task_directory_changed");
        }
        if (await hasOpenBoundIssue(tx, companyId, current.map(row => row.id))) {
          throw new Error("live_or_unresolved_consumer");
        }
        if (await hasAnyBoundIssue(tx, companyId, current.map(row => row.id))) {
          throw new Error("bound_workspace");
        }
        const consumer = await orphanConsumer(tx, companyId, issueId, cwd);
        if (consumer) throw new Error(consumer);
        const latestTree = await issueTreeState(tx, companyId, issueId);
        if (latestTree.exists && (latestTree.open || !latestTree.closedAt)) {
          throw new Error("issue_open");
        }
        const bytes = await allocatedBytes(cwd, () => { options.signal?.throwIfAborted(); return true; }).catch(() => 0);
        await removeTaskDirectoryTree(cwd);
        await logActivity(db, {
          companyId,
          actorType: "system",
          actorId: "execution_workspace_archive",
          action: "execution_workspace.task_directory_removed",
          entityType: "execution_workspace",
          entityId: fresh.id,
          details: { sourceIssueId: issueId, reclaimedBytes: bytes, cleanupReason: TASK_DIRECTORY_ARCHIVE_CLEANUP_REASON },
        });
        return { outcome: "removed" as const, reason: null, reclaimedBytes: bytes };
      })), true);
  } catch (error) {
    options.signal?.throwIfAborted();
    return { outcome: "skipped", reason: skipReason(error), reclaimedBytes: 0 };
  }
}

export type PressureVolumeUsage = { usedPercent: number; availableBytes: number };

export function isCriticalDiskPressure(usage: PressureVolumeUsage): boolean {
  return usage.usedPercent >= 90 || usage.availableBytes < 1024 * 1024 * 1024;
}

export function resolvePressureHarnessBackupExpiration(input: {
  backupExpirationEnabled: boolean;
  backupExpirationDryRun: boolean;
  watermarkDryRun: boolean;
  pressureMinIdleMs: number;
  criticalPressure: boolean;
}): { enabled: false } | { enabled: true; dryRun: boolean; closedForMs: number } {
  if (!input.backupExpirationEnabled) return { enabled: false };
  return {
    enabled: true,
    dryRun: input.watermarkDryRun || input.backupExpirationDryRun,
    closedForMs: input.criticalPressure
      ? Math.min(input.pressureMinIdleMs, 60_000)
      : input.pressureMinIdleMs,
  };
}

/**
 * Reclaim disposable workspace artifacts (attempts, sync leftovers, and pure
 * seed caches) before running task-directory pressure reclamation, then
 * re-measure volume usage before enabling unrecoverable deletion of bound task
 * directories so recovery during disposable cleanup prevents permanent loss.
 */
export async function reclaimVolumeUnderPressure(input: {
  initialUsage: PressureVolumeUsage;
  readUsage: () => Promise<PressureVolumeUsage>;
  sweepAttempts: () => Promise<{ removedEntries: number; reclaimedBytes: number } | null>;
  sweepSync: (criticalPressure: boolean) => Promise<{ removedEntries: number; reclaimedBytes: number } | null>;
  expireHarnessBackups?: (criticalPressure: boolean) => Promise<{ removedEntries: number; reclaimedBytes: number } | null>;
  compactIdleWorktrees?: () => Promise<{ removedEntries: number; reclaimedBytes: number } | null>;
  purgeSeedCache: () => Promise<{ removedEntries: number; reclaimedBytes: number } | null>;
  sweepTaskDirectories: (isCriticalNow: () => Promise<boolean>) => Promise<{ removedEntries: number; reclaimedBytes: number } | null>;
}): Promise<{ removedEntries: number; reclaimedBytes: number }> {
  let removedEntries = 0;
  let reclaimedBytes = 0;
  const initiallyCritical = isCriticalDiskPressure(input.initialUsage);

  const attempts = await input.sweepAttempts();
  if (attempts) {
    removedEntries += attempts.removedEntries;
    reclaimedBytes += attempts.reclaimedBytes;
  }

  const sync = await input.sweepSync(initiallyCritical);
  if (sync) {
    removedEntries += sync.removedEntries;
    reclaimedBytes += sync.reclaimedBytes;
  }

  if (input.expireHarnessBackups) {
    const backups = await input.expireHarnessBackups(initiallyCritical);
    if (backups) {
      removedEntries += backups.removedEntries;
      reclaimedBytes += backups.reclaimedBytes;
    }
  }

  if (input.compactIdleWorktrees) {
    const compacted = await input.compactIdleWorktrees();
    if (compacted) {
      removedEntries += compacted.removedEntries;
      reclaimedBytes += compacted.reclaimedBytes;
    }
  }

  const postDisposableUsage = await input.readUsage().catch(() => input.initialUsage);
  if (isCriticalDiskPressure(postDisposableUsage)) {
    const seedCache = await input.purgeSeedCache();
    if (seedCache) {
      removedEntries += seedCache.removedEntries;
      reclaimedBytes += seedCache.reclaimedBytes;
    }
  }

  // Re-measure right before enabling unrecoverable task-directory deletion,
  // and re-check on every bound candidate so unrecoverable deletion stops as
  // soon as the volume leaves critical pressure.
  const isCriticalNow = async () => {
    const current = await input.readUsage().catch(() => null);
    return current !== null && isCriticalDiskPressure(current);
  };
  const taskDirs = await input.sweepTaskDirectories(isCriticalNow);
  if (taskDirs) {
    removedEntries += taskDirs.removedEntries;
    reclaimedBytes += taskDirs.reclaimedBytes;
  }

  return { removedEntries, reclaimedBytes };
}
