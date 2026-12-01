import { AsyncLocalStorage } from "node:async_hooks";
import { withDedicatedDbConnection, type Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import path from "node:path";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { canonicalRepositoryRoot } from "./execution-workspace-source-roots.js";
import { readWorkspaceGitSourceRoots } from "./workspace-git-source-roots.js";
import { withWorkspaceLockKeepalive } from "./native-runtime/native-workspace-lock-keepalive.js";
import { logger } from "../middleware/logger.js";

type SourceTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type SourceLockScope = {
  db: Db; companyId: string; keys: Set<string>; transaction: SourceTransaction | null; active: boolean;
  /** In-process gates this scope owns, released when the scope ends. */
  gates: string[];
};
const sourceLocks = new AsyncLocalStorage<SourceLockScope>();
// Every live scope enclosing the current async chain, including ones that
// `withIndependentWorkspaceSourceLocks` stepped out of. Waiting on a key that
// one of these owns is waiting on our own caller, which may be awaiting us.
const sourceLockAncestry = new AsyncLocalStorage<readonly SourceLockScope[]>();
export class IsolatedRepositorySourceBusy extends Error {}
/** The key is owned by a scope this async chain is running inside. When that
 * scope awaits this work, waiting would never end, so the wait is short. */
export class WorkspaceSourceReentrant extends IsolatedRepositorySourceBusy {}

const DEFAULT_LOCK_WAIT_MS = 10 * 60_000;
const DEFAULT_REENTRANT_WAIT_MS = 60_000;
const LOCK_WAIT_WARN_MS = 30_000;

function envMs(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}
/** How long a blocking acquisition waits, in process and in Postgres, before
 * failing with `workspace_source_busy`. */
export function workspaceSourceLockWaitMs() { return envMs("PAPERCLIP_WORKSPACE_SOURCE_LOCK_WAIT_MS", DEFAULT_LOCK_WAIT_MS); }
function workspaceSourceReentrantWaitMs() { return envMs("PAPERCLIP_WORKSPACE_SOURCE_REENTRANT_WAIT_MS", DEFAULT_REENTRANT_WAIT_MS); }

// Postgres advisory locks are exclusive per transaction, so two scopes in one
// process can never hold a key together. Queue them here first: a waiter then
// holds no database connection, and only the gate owner reaches Postgres.
type Gate = { owner: SourceLockScope; wake: Set<() => void> };
const gatesByDb = new WeakMap<Db, Map<string, Gate>>();

function gatesFor(db: Db) {
  let gates = gatesByDb.get(db);
  if (!gates) gatesByDb.set(db, gates = new Map());
  return gates;
}

function tryClaimGate(scope: SourceLockScope, key: string): Gate | null {
  const gates = gatesFor(scope.db);
  const gate = gates.get(key);
  if (gate) return gate.owner === scope ? null : gate;
  gates.set(key, { owner: scope, wake: new Set() });
  scope.gates.push(key);
  return null;
}

async function claimGate(scope: SourceLockScope, key: string, deadline: { busyAt: number; reentrantAt: number }) {
  for (let blocker = tryClaimGate(scope, key); blocker; blocker = tryClaimGate(scope, key)) {
    const reentrant = blocker.owner.active && (sourceLockAncestry.getStore() ?? []).includes(blocker.owner);
    const until = reentrant ? Math.min(deadline.busyAt, deadline.reentrantAt) : deadline.busyAt;
    const remaining = until - Date.now();
    if (remaining <= 0) {
      throw reentrant ? new WorkspaceSourceReentrant("workspace_source_reentrant")
        : new IsolatedRepositorySourceBusy("workspace_source_busy");
    }
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); blocker.wake.delete(done); resolve(); };
      const timer = setTimeout(done, remaining);
      blocker.wake.add(done);
    });
  }
}

function releaseGates(scope: SourceLockScope) {
  const gates = gatesFor(scope.db);
  for (const key of scope.gates.splice(0)) {
    const gate = gates.get(key);
    if (gate?.owner !== scope) continue;
    gates.delete(key);
    for (const wake of [...gate.wake]) wake();
  }
}

function isLockTimeout(error: unknown): boolean {
  const failure = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return (failure?.cause?.code ?? failure?.code) === "55P03";
}

// Timers and detached promises keep the async context that created them, so
// work can see a scope whose transaction has committed and whose dedicated
// connection is closed. Only a live scope holds locks.
function heldScope(): SourceLockScope | undefined {
  const scope = sourceLocks.getStore();
  return scope?.active ? scope : undefined;
}

/** Acquires source locks in a new owner scope and ignores an inherited one.
 * Use it at the root of independent work, such as a run's workspace
 * preparation, that can start inside another operation's source scope.
 * Joining that scope would tie these locks to the other transaction. If the
 * inherited scope owns one of the keys, this fails with
 * `WorkspaceSourceReentrant` after a short wait rather than deadlocking. */
export function withIndependentWorkspaceSourceLocks<T>(db: Db,
  input: { companyId: string; issueIds?: readonly string[]; projectIds?: readonly string[] },
  action: (transaction: SourceTransaction) => Promise<T>, tryOnly = false): Promise<T> {
  return sourceLocks.exit(() => withWorkspaceSourceLocks(db, input, action, tryOnly));
}

export function withIsolatedRepositorySourceLock<T>(db: Db, companyId: string, issueId: string,
  action: () => Promise<T>, tryOnly = false): Promise<T> {
  return withWorkspaceSourceLocks(db, { companyId, issueIds: [issueId] }, action, tryOnly);
}

export async function withWorkspaceSourceLocks<T>(db: Db,
  input: { companyId: string; issueIds?: readonly string[]; projectIds?: readonly string[] },
  action: (transaction: SourceTransaction) => Promise<T>, tryOnly = false): Promise<T> {
  const keys = [...new Set([
    ...(input.issueIds ?? []).map(id => `isolated_repository_source:${input.companyId}:${id}`),
    ...(input.projectIds ?? []).map(id => `managed_project_source:${input.companyId}:${id}`),
  ])].sort();
  if (keys.length > 128) throw new Error("workspace_source_scope_limit");
  const held = heldScope();
  const startedAt = Date.now();
  const deadline = { busyAt: startedAt + workspaceSourceLockWaitMs(), reentrantAt: startedAt + workspaceSourceReentrantWaitMs() };
  const busy = () => new IsolatedRepositorySourceBusy("workspace_source_busy");
  let reportedSlowWait = false;
  // Claims every missing key in process first, without a connection.
  const gate = async (scope: SourceLockScope, nonblocking: boolean) => {
    for (const key of keys) {
      if (scope.keys.has(key)) continue;
      if (nonblocking) { if (tryClaimGate(scope, key)) throw busy(); }
      else await claimGate(scope, key, deadline);
    }
  };
  const acquire = async (scope: SourceLockScope, transaction: SourceTransaction, nonblocking: boolean) => {
    for (const key of keys) {
      if (scope.keys.has(key)) continue;
      if (nonblocking) {
        const rows = await transaction.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) as acquired`);
        if (!rows[0]?.acquired) throw busy();
      } else {
        // Another process can still hold the key. Bound the wait so a wedged
        // holder cannot pin this connection forever.
        const remaining = deadline.busyAt - Date.now();
        if (remaining <= 0) throw busy();
        const [previous] = await transaction.execute<{ lock_timeout: string }>(
          sql`select current_setting('lock_timeout') as lock_timeout, set_config('lock_timeout', ${`${remaining}ms`}, true)`);
        try {
          await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0)) as acquired`);
        } catch (error) {
          if (isLockTimeout(error)) throw busy();
          throw error;
        }
        await transaction.execute(sql`select set_config('lock_timeout', ${previous?.lock_timeout ?? "0"}, true)`);
      }
      scope.keys.add(key);
    }
  };
  const waited = async <R>(work: () => Promise<R>): Promise<R> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof IsolatedRepositorySourceBusy && !tryOnly) {
        logger.warn({ keys, waitedMs: Date.now() - startedAt, reason: error.message }, "workspace source lock wait gave up");
      }
      throw error;
    } finally {
      const waitedMs = Date.now() - startedAt;
      if (waitedMs >= LOCK_WAIT_WARN_MS && !reportedSlowWait) {
        reportedSlowWait = true;
        logger.warn({ keys, waitedMs }, "workspace source lock wait was slow");
      }
    }
  };
  if (held?.db === db && held.transaction) {
    if (new Set([...held.keys, ...keys]).size > 128) throw new Error("workspace_source_scope_limit");
    if (held.companyId !== input.companyId) throw new Error("workspace_source_company_mismatch");
    const onlyProjectKeys = keys.filter(key => !held.keys.has(key)).every(key => key.startsWith("managed_project_source:"));
    const alreadyHasProject = [...held.keys].some(key => key.startsWith("managed_project_source:"));
    const nonblocking = !onlyProjectKeys || alreadyHasProject;
    const transaction = held.transaction;
    await waited(async () => { await gate(held, nonblocking); await acquire(held, transaction, nonblocking); });
    return action(transaction);
  }
  const scope: SourceLockScope = { db, companyId: input.companyId, transaction: null, keys: new Set<string>(), active: true, gates: [] };
  try {
    await waited(() => gate(scope, tryOnly));
    return await withDedicatedDbConnection(db, connection => connection.transaction(async transaction => {
      scope.transaction = transaction;
      await waited(() => acquire(scope, transaction, tryOnly));
      const rows = await transaction.execute(sql`select setting::bigint as idle_timeout_ms from pg_settings where name = 'idle_in_transaction_session_timeout'`);
      const ancestry = [...(sourceLockAncestry.getStore() ?? []).filter(owner => owner.active), scope];
      return await withWorkspaceLockKeepalive(transaction, Number(rows[0]?.idle_timeout_ms),
        () => sourceLockAncestry.run(ancestry, () => sourceLocks.run(scope, () => action(transaction))),
        { label: "workspace_source", details: { keys: [...scope.keys] } });
    }), { applicationName: "paperclip-workspace-source-lock" });
  } finally {
    scope.active = false;
    releaseGates(scope);
  }
}

export async function managedProjectSourceIdentity(companyId: string, cwd: string): Promise<string | null> {
  const root = await canonicalRepositoryRoot(path.join(resolvePaperclipInstanceRoot(), "projects"));
  const target = await canonicalRepositoryRoot(cwd);
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  const [owner, projectId] = relative.split(path.sep);
  if (owner !== companyId) throw new Error("workspace_source_company_mismatch");
  return projectId && /^[a-f0-9-]{36}$/.test(projectId) ? projectId : null;
}

export async function isolatedTaskSourceIdentity(companyId: string, cwd: string): Promise<string | null> {
  const root = await canonicalRepositoryRoot(resolvePaperclipInstanceRoot());
  const relative = path.relative(root, await canonicalRepositoryRoot(cwd)).split(path.sep);
  if (!["isolated-workspaces", "isolated-workspace-attempts", "isolated-repository-sources"].includes(relative[0])) return null;
  if (relative[0] === "isolated-repository-sources" && relative[3] !== "checkout") return null;
  if (relative[1] !== companyId) throw new Error("workspace_source_company_mismatch");
  return relative[2] && /^[a-f0-9-]{36}$/.test(relative[2]) ? relative[2] : null;
}

export async function retainManagedProjectSource(db: Db, companyId: string, cwd: string): Promise<void> {
  const projectId = await managedProjectSourceIdentity(companyId, cwd);
  if (!projectId) return;
  if (heldScope()?.db !== db) throw new Error("workspace_source_admission_scope_required");
  await withWorkspaceSourceLocks(db, { companyId, projectIds: [projectId] }, async () => undefined, true);
}

export async function workspaceSourceIdentities(companyId: string, cwd: string) {
  cwd = await canonicalRepositoryRoot(cwd);
  const git = await readWorkspaceGitSourceRoots(cwd, { ancestors: true });
  const roots = [cwd, ...(git ? [git.root, git.gitDirectory.path, git.commonDirectory.path,
    ...git.objectDirectories.map(directory => directory.path)] : [])];
  const projectIds = new Set<string>(), issueIds = new Set<string>(), unownedPaths: string[] = [];
  for (const target of new Set(roots)) {
    const projectId = await managedProjectSourceIdentity(companyId, target);
    const issueId = await isolatedTaskSourceIdentity(companyId, target);
    if (projectId) projectIds.add(projectId);
    if (issueId) issueIds.add(issueId);
    if (!projectId && !issueId) unownedPaths.push(target);
  }
  return { projectIds: [...projectIds].sort(), issueIds: [...issueIds].sort(), unownedPaths, git };
}

export async function retainCurrentWorkspaceSource(cwd: string): Promise<void> {
  const scope = heldScope();
  if (!scope) return;
  const identities = await workspaceSourceIdentities(scope.companyId, cwd);
  await withWorkspaceSourceLocks(scope.db, { companyId: scope.companyId, ...identities }, async () => undefined, true);
}

export async function assertCurrentWorkspaceSourceHeld(cwd: string): Promise<void> {
  const scope = heldScope();
  if (!scope) throw new Error("workspace_source_admission_scope_required");
  const identities = await workspaceSourceIdentities(scope.companyId, cwd);
  if (identities.projectIds.some(id => !scope.keys.has(`managed_project_source:${scope.companyId}:${id}`))
    || identities.issueIds.some(id => !scope.keys.has(`isolated_repository_source:${scope.companyId}:${id}`))) {
    throw new IsolatedRepositorySourceBusy("workspace_source_busy");
  }
}
