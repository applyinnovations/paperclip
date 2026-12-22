import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { withDedicatedDbConnection, type Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { getCallSites } from "node:util";
import path from "node:path";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { canonicalRepositoryRoot } from "./execution-workspace-source-roots.js";
import { readWorkspaceGitSourceRoots } from "./workspace-git-source-roots.js";
import { WorkspaceLockLeaseLost, withBoundedLockLease } from "./native-runtime/native-workspace-lock-keepalive.js";
import { WORKSPACE_SOURCE_KEY_LIMIT } from "./workspace-source-key-limit.js";
import { logger } from "../middleware/logger.js";
import {
  type WorkspaceSourceHoldWrites, beginWorkspaceSourceHolder, claimWorkspaceSourceHold, endWorkspaceSourceHolder,
  markWorkspaceSourceHoldsLost, releaseWorkspaceSourceHolds,
} from "./workspace-source-holds.js";

type SourceTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type SourceLockScope = {
  db: Db; companyId: string; keys: Set<string>; transaction: SourceTransaction | null; active: boolean;
  /** In-process gates this scope owns, released when the scope ends. */
  gates: string[];
  stage: "gated" | "connecting" | "acquiring" | "leased" | "lost";
  caller: string;
  writes: WorkspaceSourceHoldWrites;
  /** Aborts when the scope's lease is lost; work under it must stop. */
  lease: AbortSignal | null;
  /** Set when the lease was lost. Work that outlives that is fenced: its
   * connection is closed and lock operations under it fail with this. */
  lost: WorkspaceLockLeaseLost | null;
  /** The scope's action, so a lost scope can keep its gates until it stops. */
  work: Promise<unknown> | null;
  /** Identifies this scope in its durable hold records. */
  holderId: string;
  /** Keys whose hold record this scope wrote; removed once its work stops. */
  holds: string[];
  /** Pending note on the hold records that the lease was lost. */
  markingLost: Promise<void> | null;
};
const sourceLocks = new AsyncLocalStorage<SourceLockScope>();
// Every live scope enclosing the current async chain, including ones that
// `withIndependentWorkspaceSourceLocks` stepped out of. Waiting on a key that
// one of these owns is waiting on our own caller, which may be awaiting us.
const sourceLockAncestry = new AsyncLocalStorage<readonly SourceLockScope[]>();
// A sweep can start from a notification inside an unrelated company's lock.
// Keep the ancestry fence, but never borrow that transaction or wait on a writer.
const sweepScope = new AsyncLocalStorage<{ busy: Set<string>; quarantined: Set<string>; active: boolean }>();
export function withWorkspaceSweep<T>(work: () => Promise<T>): Promise<T> {
  const scope = { busy: new Set<string>(), quarantined: new Set<string>(), active: true };
  return sourceLocks.exit(() => sweepScope.run(scope, async () => {
    try { return await work(); } finally { scope.active = false; }
  }));
}

/** Runs independent work outside any inherited source-lock or sweep scope while
 * preserving `sourceLockAncestry` so reentrancy checks still apply. */
export function outsideWorkspaceSourceScope<T>(work: () => T): T {
  return sourceLocks.exit(() => sweepScope.exit(work));
}

function workspaceSourceLockKeys(input: { companyId: string; issueIds?: readonly string[]; projectIds?: readonly string[] }): string[] {
  return [...new Set([
    ...(input.issueIds ?? []).map(id => `isolated_repository_source:${input.companyId}:${id}`),
    ...(input.projectIds ?? []).map(id => `managed_project_source:${input.companyId}:${id}`),
  ])].sort();
}

/** True when any source key in `input` is currently held by an in-process gate. */
export function isWorkspaceSourceGateHeld(
  db: Db,
  input: { companyId: string; issueIds?: readonly string[]; projectIds?: readonly string[] },
): boolean {
  const gates = gatesByDb.get(db);
  if (!gates || gates.size === 0) return false;
  return workspaceSourceLockKeys(input).some(key => gates.has(key));
}

/** True when any source key in `input` is already known busy in the active
 * sweep scope or currently held by an in-process gate (O(1), no DB work). */
export function isWorkspaceSourceBusy(
  db: Db,
  input: { companyId: string; issueIds?: readonly string[]; projectIds?: readonly string[] },
): boolean {
  const keys = workspaceSourceLockKeys(input);
  const skipped = inWorkspaceSweep() ? sweepScope.getStore()?.busy : undefined;
  if (skipped && keys.some(key => skipped.has(key))) return true;
  const gates = gatesByDb.get(db);
  return Boolean(gates && gates.size > 0 && keys.some(key => gates.has(key)));
}

export function workspaceSweepSkip(error: unknown) {
  return error instanceof Error && ["workspace_source_busy", "workspace_source_company_mismatch", "lifecycle_busy"].includes(error.message)
    ? error.message : null;
}

export function inWorkspaceSweep() { return sweepScope.getStore()?.active === true; }

export class IsolatedRepositorySourceBusy extends Error {}
export type WorkspaceSourceLockWait = { waitMs: number; signal?: AbortSignal };

const PERSISTENT_QUARANTINE_SWEEP_THRESHOLD = 3;
type Quarantine = { reason: string; sweeps: number; firstSeenAt: string; signaled: boolean };
const quarantinesByDb = new WeakMap<Db, Map<string, Quarantine>>();

function observeQuarantine(db: Db, key: string, reason: string) {
  const sweep = sweepScope.getStore();
  if (!sweep?.active || sweep.quarantined.has(key)) return;
  sweep.quarantined.add(key);

  let quarantines = quarantinesByDb.get(db);
  if (!quarantines) quarantinesByDb.set(db, quarantines = new Map());
  let entry = quarantines.get(key);
  if (!entry) {
    entry = { reason, sweeps: 0, firstSeenAt: new Date().toISOString(), signaled: false };
    quarantines.set(key, entry);
  }
  entry.reason = reason;
  entry.sweeps++;
  if (!entry.signaled && entry.sweeps >= PERSISTENT_QUARANTINE_SWEEP_THRESHOLD) {
    entry.signaled = true;
    logger.error({
      event: "workspace_source.quarantine_persistent", key, reason, sweeps: entry.sweeps, firstSeenAt: entry.firstSeenAt,
    }, "workspace source quarantine persisted across sweeps");
  }
}

export function* persistentWorkspaceSourceQuarantines(db: Db) {
  for (const [key, entry] of quarantinesByDb.get(db) ?? []) {
    if (entry.signaled) yield { key, reason: entry.reason, sweeps: entry.sweeps };
  }
}

async function claimHold(scope: SourceLockScope, key: string) {
  // The advisory lock is ours; an earlier holder that lost it may still be
  // running, and then the source is not.
  assertActive(scope);
  const claim = await claimWorkspaceSourceHold(key, scope.holderId, scope.writes, scope.db);
  assertActive(scope);
  if (!claim.claimed) {
    observeQuarantine(scope.db, key, claim.reason);
    logger.warn({ key, reason: claim.reason, previous: claim.previous }, claim.reason === "hold_record_unreadable"
      ? "workspace source is quarantined: hold record is unreadable"
      : "workspace source is quarantined: an earlier holder lost its lock and has not stopped");
    throw new WorkspaceSourceQuarantined(key, claim.reason);
  }
  quarantinesByDb.get(scope.db)?.delete(key);
  if (claim.recoveredReason) {
    logger.warn({ key, reason: claim.recoveredReason, proof: claim.proof },
      "workspace source hold recovered from unreadable hold record");
  } else if (claim.tookOverFrom) {
    logger.warn({ key, previous: claim.tookOverFrom, proof: claim.proof }, "workspace source hold taken over from a holder proven stopped");
  }
  if (!scope.holds.includes(key)) scope.holds.push(key);
  scope.keys.add(key);
}

async function acquireQueuedSourceLocks(db: Db, transaction: SourceTransaction, keys: string[], wait: WorkspaceSourceLockWait) {
  wait.signal?.throwIfAborted();
  const deadline = performance.now() + wait.waitMs;
  const [settings] = await transaction.execute(sql`select current_setting('lock_timeout') as lock_timeout,
    pg_backend_pid() as pid, backend_start::text from pg_stat_activity where pid=pg_backend_pid()`);
  let cancelling: Promise<unknown> | undefined;
  const cancel = () => {
    cancelling ??= withDedicatedDbConnection(db, async control => {
      const timer = setTimeout(() => { void control.$client.end({ timeout: 0 }); }, 1000);
      try {
        await control.execute(sql`select pg_cancel_backend(pid) from pg_stat_activity
          where pid=${Number(settings.pid)} and backend_start=${String(settings.backend_start)}::timestamptz
            and datname=current_database() and usename=current_user`);
      } finally { clearTimeout(timer); }
    }).catch(() => undefined);
  };
  wait.signal?.addEventListener("abort", cancel, { once: true });
  try {
    for (const key of keys) {
      wait.signal?.throwIfAborted();
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw new IsolatedRepositorySourceBusy("workspace_source_busy");
      await transaction.execute(sql`select set_config('lock_timeout', ${`${remaining}ms`}, true)`);
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    }
    wait.signal?.throwIfAborted();
    if (performance.now() >= deadline) throw new IsolatedRepositorySourceBusy("workspace_source_busy");
    await transaction.execute(sql`select set_config('lock_timeout', ${String(settings.lock_timeout)}, true)`);
    wait.signal?.throwIfAborted();
  } catch (error) {
    wait.signal?.throwIfAborted();
    if ((error as { cause?: { code?: string }; code?: string }).cause?.code === "55P03"
      || (error as { code?: string }).code === "55P03") throw new IsolatedRepositorySourceBusy("workspace_source_busy");
    throw error;
  } finally {
    wait.signal?.removeEventListener("abort", cancel);
    await cancelling;
  }
}
/** The key is owned by a scope this async chain is running inside. When that
 * scope awaits this work, waiting would never end, so the wait is short. */
export class WorkspaceSourceReentrant extends IsolatedRepositorySourceBusy {}
/** An earlier holder of the key lost its lock but is not proven to have
 * stopped, so its work could still change the source. The source is refused
 * until that holder stops (`workspace-source-holds.ts`). */
export class WorkspaceSourceQuarantined extends IsolatedRepositorySourceBusy {
  constructor(readonly key: string, readonly reason: string) { super("workspace_source_quarantined"); }
}
export { WorkspaceLockLeaseLost };

const DEFAULT_LOCK_WAIT_MS = 10 * 60_000;
const DEFAULT_REENTRANT_WAIT_MS = 60_000;
const LOCK_WAIT_WARN_MS = 30_000;
const DEFAULT_MAX_HOLD_MS = 60 * 60_000;
const DEFAULT_LOCK_IDLE_TIMEOUT_MS = 5 * 60_000;

function envMs(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}
/** How long a blocking acquisition waits, in process and in Postgres, before
 * failing with `workspace_source_busy`. */
export function workspaceSourceLockWaitMs() { return envMs("PAPERCLIP_WORKSPACE_SOURCE_LOCK_WAIT_MS", DEFAULT_LOCK_WAIT_MS); }
function workspaceSourceReentrantWaitMs() { return envMs("PAPERCLIP_WORKSPACE_SOURCE_REENTRANT_WAIT_MS", DEFAULT_REENTRANT_WAIT_MS); }
/** How long a scope may hold its source locks before it is failed, its work
 * aborted, and its connection closed. */
export function workspaceSourceLockMaxHoldMs() { return envMs("PAPERCLIP_WORKSPACE_SOURCE_LOCK_MAX_HOLD_MS", DEFAULT_MAX_HOLD_MS); }
/** Session-local `idle_in_transaction_session_timeout` for the lock
 * connection, so the database reclaims it if this process stops answering
 * even when the server-wide setting is 0. Probes keep a live holder busy. */
function workspaceSourceLockIdleTimeoutMs() { return envMs("PAPERCLIP_WORKSPACE_SOURCE_LOCK_IDLE_TIMEOUT_MS", DEFAULT_LOCK_IDLE_TIMEOUT_MS); }

// Postgres advisory locks are exclusive per transaction, so two scopes in one
// process can never hold a key together. Queue them here first: a waiter then
// holds no database connection, and only the gate owner reaches Postgres.
type Gate = {
  owner: SourceLockScope;
  wake: Set<() => void>;
  claimedAt: number;
  warning: ReturnType<typeof setInterval>;
};

// Capture only a code location, never arguments or the full stack. Skip lock
// wrappers (including AsyncLocalStorage.exit) to identify anonymous callers.
function sourceLockCaller() {
  const frame = getCallSites(10).find(site => site.scriptName && !site.scriptName.startsWith("node:")
    && !/workspace-source-lock\.[jt]s$/.test(site.scriptName));
  return frame ? `${path.basename(frame.scriptName)}:${frame.lineNumber} ${frame.functionName}`.trim() : "workspace_source";
}

function ownerDetails(scope: SourceLockScope) {
  return { holderId: scope.holderId, caller: scope.caller, stage: scope.stage };
}

function assertActive(scope: SourceLockScope) {
  if (!scope.active) throw scope.lost ?? new IsolatedRepositorySourceBusy("workspace_source_busy");
}

const gatesByDb = new WeakMap<Db, Map<string, Gate>>();

function gatesFor(db: Db) {
  let gates = gatesByDb.get(db);
  if (!gates) gatesByDb.set(db, gates = new Map());
  return gates;
}

function tryClaimGate(scope: SourceLockScope, key: string): Gate | null {
  // A detached nested waiter can wake after its parent released all gates.
  // Never attach another gate to a scope whose finally has already run.
  assertActive(scope);
  const gates = gatesFor(scope.db);
  const gate = gates.get(key);
  if (gate) return gate.owner === scope ? null : gate;
  const claimedAt = performance.now();
  const wake = new Set<() => void>();
  const warning = setInterval(() => {
    logger.warn({ key, ...ownerDetails(scope), heldMs: performance.now() - claimedAt, waiters: wake.size },
      "workspace source gate held for a long time");
  }, 5 * 60_000);
  warning.unref?.();
  gates.set(key, { owner: scope, wake, claimedAt, warning });
  logger.debug({ key, ...ownerDetails(scope) }, "workspace source gate claimed");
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

/** How many acquisitions are queued in this process for a source key held by
 * another scope. They wait without a database connection, so this is the
 * in-process counterpart of `wait_event = 'advisory'` sessions. */
export function workspaceSourceLockWaiters(db: Db): number {
  let waiting = 0;
  for (const gate of gatesFor(db).values()) waiting += gate.wake.size;
  return waiting;
}

/** One live gate per key on this server database. No historical label values. */
export function workspaceSourceGateStats(db: Db) {
  const now = performance.now();
  return Array.from(gatesFor(db), ([key, gate]) => ({
    key, ageSeconds: (now - gate.claimedAt) / 1000, waiters: gate.wake.size,
  }));
}

function releaseGates(scope: SourceLockScope) {
  const gates = gatesFor(scope.db);
  for (const key of scope.gates.splice(0)) {
    const gate = gates.get(key);
    if (gate?.owner !== scope) continue;
    gates.delete(key);
    clearInterval(gate.warning);
    logger.debug({ key, ...ownerDetails(scope), heldMs: performance.now() - gate.claimedAt }, "workspace source gate released");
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

/** Work running under a scope that lost its lease must not touch sources. */
function assertNotFenced() {
  const fenced = sourceLocks.getStore()?.lost ?? (sourceLockAncestry.getStore() ?? []).find(owner => owner.lost)?.lost;
  if (fenced) throw fenced;
}

/** Aborts when any source scope enclosing the current work loses its lease.
 * Pass it to subprocesses started under a source lock so they stop when the
 * lock is reclaimed. */
export function currentWorkspaceSourceSignal(): AbortSignal | undefined {
  const signals = [...new Set([sourceLocks.getStore(), ...(sourceLockAncestry.getStore() ?? [])])]
    .filter((owner): owner is SourceLockScope => Boolean(owner?.lease && (owner.active || owner.lost)))
    .map(owner => owner.lease!);
  return signals.length <= 1 ? signals[0] : AbortSignal.any(signals);
}

/** Acquires source locks in a new owner scope and ignores an inherited one.
 * Use it at the root of independent work, such as a run's workspace
 * preparation, that can start inside another operation's source scope.
 * Joining that scope would tie these locks to the other transaction. If the
 * inherited scope owns one of the keys, this fails with
 * `WorkspaceSourceReentrant` after a short wait rather than deadlocking. */
export function withIndependentWorkspaceSourceLocks<T>(db: Db,
  input: { companyId: string; issueIds?: readonly string[]; projectIds?: readonly string[] },
  action: (transaction: SourceTransaction) => Promise<T>, tryOnly = false, wait?: WorkspaceSourceLockWait): Promise<T> {
  return sourceLocks.exit(() => withWorkspaceSourceLocks(db, input, action, tryOnly, wait));
}

export function withIsolatedRepositorySourceLock<T>(db: Db, companyId: string, issueId: string,
  action: () => Promise<T>, tryOnly = false): Promise<T> {
  return withWorkspaceSourceLocks(db, { companyId, issueIds: [issueId] }, action, tryOnly);
}

export async function withWorkspaceSourceLocks<T>(db: Db,
  input: { companyId: string; issueIds?: readonly string[]; projectIds?: readonly string[] },
  action: (transaction: SourceTransaction) => Promise<T>, tryOnly = false, wait?: WorkspaceSourceLockWait): Promise<T> {
  if (wait && (!Number.isSafeInteger(wait.waitMs) || wait.waitMs < 1 || wait.waitMs > 2_147_483_647))
    throw new Error("workspace_source_wait_invalid");
  const keys = workspaceSourceLockKeys(input);
  if (keys.length > WORKSPACE_SOURCE_KEY_LIMIT) throw new Error("workspace_source_scope_limit");
  assertNotFenced();
  const held = heldScope();
  if (wait && held?.db === db) throw new Error("workspace_source_wait_requires_independent_scope");
  const startedAt = Date.now();
  const deadline = {
    busyAt: startedAt + (wait ? wait.waitMs : workspaceSourceLockWaitMs()),
    reentrantAt: startedAt + workspaceSourceReentrantWaitMs(),
  };
  const skipped = inWorkspaceSweep() ? sweepScope.getStore()?.busy : undefined;
  if (skipped && !wait) tryOnly = true;
  const busy = (key?: string) => {
    if (key) skipped?.add(key);
    return new IsolatedRepositorySourceBusy("workspace_source_busy");
  };
  if (skipped && keys.some(key => skipped.has(key))) throw busy();
  let reportedSlowWait = false;
  // Claims every missing key in process first, without a connection.
  const gate = async (scope: SourceLockScope, nonblocking: boolean) => {
    for (const key of keys) {
      if (scope.keys.has(key)) continue;
      if (nonblocking) { if (tryClaimGate(scope, key)) throw busy(key); }
      else await claimGate(scope, key, deadline);
    }
  };
  const acquire = async (scope: SourceLockScope, transaction: SourceTransaction, nonblocking: boolean) => {
    for (const key of keys) {
      if (scope.keys.has(key)) continue;
      if (nonblocking) {
        const rows = await transaction.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) as acquired`);
        if (!rows[0]?.acquired) throw busy(key);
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
      await claimHold(scope, key);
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
    if (new Set([...held.keys, ...keys]).size > WORKSPACE_SOURCE_KEY_LIMIT) throw new Error("workspace_source_scope_limit");
    if (held.companyId !== input.companyId) throw new Error("workspace_source_company_mismatch");
    const onlyProjectKeys = keys.filter(key => !held.keys.has(key)).every(key => key.startsWith("managed_project_source:"));
    const alreadyHasProject = [...held.keys].some(key => key.startsWith("managed_project_source:"));
    const nonblocking = tryOnly || !onlyProjectKeys || alreadyHasProject;
    const transaction = held.transaction;
    await waited(async () => { await gate(held, nonblocking); await acquire(held, transaction, nonblocking); });
    assertActive(held);
    return action(transaction);
  }
  const scope: SourceLockScope = {
    db, companyId: input.companyId, transaction: null, keys: new Set<string>(), active: true, gates: [], lease: null, lost: null, work: null,
    caller: sourceLockCaller(), stage: "gated", writes: { cancelled: false, pending: new Set() },
    holderId: randomUUID(), holds: [], markingLost: null,
  };
  beginWorkspaceSourceHolder(scope.holderId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await waited(() => gate(scope, tryOnly));
    // Charge checkout, BEGIN, all advisory locks, filesystem holds and session
    // setup to the original wait budget. Driver cancellation alone cannot
    // settle an unresponsive checkout, so fail the caller independently.
    const remaining = deadline.busyAt - Date.now();
    if (remaining <= 0) throw busy();
    scope.stage = "connecting";
    const connectionAbort = new AbortController();
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = busy();
        scope.active = false;
        logger.warn({ keys, ...ownerDetails(scope), waitedMs: Date.now() - startedAt }, "workspace source acquisition timed out");
        reject(error);
        // Do not drop the advisory lock underneath an already submitted
        // rename/unlink. A late filesystem completion could otherwise replace
        // or delete the next owner's fence. The gate itself releases at once.
        scope.writes.cancelled = true;
        if (scope.writes.pending.size) {
          void Promise.allSettled(scope.writes.pending).then(() => connectionAbort.abort(error));
        } else connectionAbort.abort(error);
      }, Math.min(remaining, 2_147_483_647));
    });
    const operation = withDedicatedDbConnection(db, connection => connection.transaction(async transaction => {
      assertActive(scope);
      scope.stage = "acquiring";
      scope.transaction = transaction;
      try {
        if (wait) {
          await waited(() => acquireQueuedSourceLocks(db, transaction, keys, wait));
          for (const key of keys) await claimHold(scope, key);
        } else {
          await waited(() => acquire(scope, transaction, tryOnly));
        }
        // Bound this session whatever the server defaults are: a statement
        // cannot outlast the hold, and the server ends the session if this
        // process stops probing it.
        const maxHoldMs = workspaceSourceLockMaxHoldMs();
        const [server] = await transaction.execute<{ idle_timeout_ms: string }>(
          sql`select setting::bigint as idle_timeout_ms from pg_settings where name = 'idle_in_transaction_session_timeout'`);
        const serverIdleMs = Number(server?.idle_timeout_ms);
        const idleTimeoutMs = Number.isFinite(serverIdleMs) && serverIdleMs > 0
          ? Math.min(serverIdleMs, workspaceSourceLockIdleTimeoutMs()) : workspaceSourceLockIdleTimeoutMs();
        await transaction.execute(sql`select set_config('idle_in_transaction_session_timeout', ${`${idleTimeoutMs}ms`}, true),
          set_config('statement_timeout', ${`${maxHoldMs}ms`}, true)`);
        assertActive(scope);
        if (Date.now() >= deadline.busyAt) throw busy();
        clearTimeout(timer);
        scope.stage = "leased";
        const ancestry = [...(sourceLockAncestry.getStore() ?? []).filter(owner => owner.active), scope];
        return await withBoundedLockLease(transaction, idleTimeoutMs, signal => {
          scope.lease = signal;
          return scope.work = sourceLockAncestry.run(ancestry, () => sourceLocks.run(scope, () => action(transaction)));
        }, {
          label: "workspace_source", details: { keys: [...scope.keys], ...ownerDetails(scope) }, maxHoldMs,
          onLost: async error => {
            // Fence first: nothing under this scope may join or assert it now.
            scope.lost = error;
            scope.stage = "lost";
            scope.active = false;
            // Closing the socket makes Postgres roll back and drop the advisory
            // locks; queries the abandoned work still sends then fail. Its hold
            // records stay, so no successor uses the source until it stops.
            scope.markingLost = markWorkspaceSourceHoldsLost(scope.holds, scope.holderId, error.reason);
            await connection.$client.end({ timeout: 0 });
          },
        });
      } finally {
        // The work has stopped (or never started) and the advisory locks are
        // still held: drop the hold records before they are released.
        scope.active = false;
        if (!scope.lost) await releaseWorkspaceSourceHolds(scope.holds, scope.holderId, scope.writes);
      }
    }), { applicationName: "paperclip-workspace-source-lock", signal: connectionAbort.signal });
    return await Promise.race([operation, expired]);
  } catch (error) {
    // Rolling back over the closed connection fails too; report the loss.
    if (scope.lost) throw scope.lost;
    throw error;
  } finally {
    clearTimeout(timer);
    scope.active = false;
    if (scope.lost && scope.work) settleWhenStopped(scope, scope.work);
    else {
      endWorkspaceSourceHolder(scope.holderId);
      releaseGates(scope);
    }
  }
}

/** A lost scope's work was aborted but may still be running: it cannot reach
 * the database or the lock API any more, but it could still touch files. Only
 * its stopping ends the quarantine, never a timeout. Until then in-process
 * waiters stay queued without a connection and fail at their own deadline,
 * and acquirers from other processes find the hold record and are refused. */
function settleWhenStopped(scope: SourceLockScope, work: Promise<unknown>) {
  const lostAt = Date.now();
  void work.then(() => undefined, () => undefined).then(async () => {
    await scope.markingLost;
    await releaseWorkspaceSourceHolds(scope.holds, scope.holderId);
    endWorkspaceSourceHolder(scope.holderId);
    releaseGates(scope);
    logger.warn({ keys: [...scope.keys], stoppedAfterMs: Date.now() - lostAt },
      "workspace source lock holder stopped after losing its lease; its sources are released");
  });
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
  assertNotFenced();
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
  assertNotFenced();
  const scope = heldScope();
  if (!scope) return;
  const identities = await workspaceSourceIdentities(scope.companyId, cwd);
  // Foreground preparation can wait for its first project while holding the
  // issue lock. The lock manager keeps sweeps and reverse ordering nonblocking.
  await withWorkspaceSourceLocks(scope.db, { companyId: scope.companyId, ...identities }, async () => undefined);
}

export async function assertCurrentWorkspaceSourceHeld(cwd: string): Promise<void> {
  assertNotFenced();
  const scope = heldScope();
  if (!scope) throw new Error("workspace_source_admission_scope_required");
  const identities = await workspaceSourceIdentities(scope.companyId, cwd);
  if (identities.projectIds.some(id => !scope.keys.has(`managed_project_source:${scope.companyId}:${id}`))
    || identities.issueIds.some(id => !scope.keys.has(`isolated_repository_source:${scope.companyId}:${id}`))) {
    throw new IsolatedRepositorySourceBusy("workspace_source_busy");
  }
}
