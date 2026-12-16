import { setTimeout } from "node:timers/promises";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";

const DEFAULT_MAX_KEEPALIVE_MS = 60 * 60_000;
const DEFAULT_SLOW_HOLD_WARN_MS = 15 * 60_000;

function envMs(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export interface WorkspaceLockKeepaliveOptions {
  /** Names the lock in diagnostics. */
  label?: string;
  details?: Record<string, unknown>;
  /** Stop probing after this long, so `idle_in_transaction_session_timeout`
   * can reclaim a holder whose work has hung. */
  maxKeepaliveMs?: number;
  /** Log once when the lock has been held this long. */
  slowHoldWarnMs?: number;
}

/** Keeps a lock transaction from being reclaimed as idle while its work runs.
 * Probing ends after a hard cap (default 60 minutes,
 * `PAPERCLIP_WORKSPACE_LOCK_KEEPALIVE_MAX_MS`): a holder whose work is still
 * running after that is treated as wedged and left to the server's idle
 * timeout. */
export async function withWorkspaceLockKeepalive<T>(
  lock: Pick<Db, "execute">,
  idleTimeoutMs: number,
  work: () => Promise<T>,
  options: WorkspaceLockKeepaliveOptions = {},
): Promise<T> {
  const label = options.label ?? "workspace_lock";
  const startedAt = Date.now();
  const slowHoldWarnMs = options.slowHoldWarnMs ?? DEFAULT_SLOW_HOLD_WARN_MS;
  const slowHold = globalThis.setTimeout(() => {
    logger.warn({ lock: label, ...options.details, heldMs: Date.now() - startedAt }, "workspace lock held for a long time");
  }, slowHoldWarnMs);
  slowHold.unref?.();
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
    try { return await work(); } finally { globalThis.clearTimeout(slowHold); }
  }
  const stop = new AbortController();
  const interval = Math.max(1, Math.min(30_000, Math.floor(idleTimeoutMs / 3)));
  const maxKeepaliveMs = options.maxKeepaliveMs ?? envMs("PAPERCLIP_WORKSPACE_LOCK_KEEPALIVE_MAX_MS", DEFAULT_MAX_KEEPALIVE_MS);
  const keeper = (async () => {
    while (!stop.signal.aborted) {
      await setTimeout(interval, undefined, { signal: stop.signal, ref: false });
      if (Date.now() - startedAt >= maxKeepaliveMs) {
        logger.warn({ lock: label, ...options.details, heldMs: Date.now() - startedAt, idleTimeoutMs },
          "workspace lock keepalive reached its cap; the idle timeout can now reclaim the holder");
        return;
      }
      await lock.execute(sql`select 1`);
    }
  })().catch(() => undefined);
  try {
    return await work();
  } finally {
    globalThis.clearTimeout(slowHold);
    stop.abort();
    await keeper;
  }
}

/** The holder of a lock lost it: its hold deadline passed or its connection
 * stopped answering. Its work has been told to stop and is fenced off. */
export class WorkspaceLockLeaseLost extends Error {
  constructor(readonly reason: "hold_deadline" | "connection_lost", options?: { cause?: unknown }) {
    super(`workspace_lock_lease_lost:${reason}`, options);
  }
}

export interface BoundedLockLeaseOptions extends Omit<WorkspaceLockKeepaliveOptions, "maxKeepaliveMs"> {
  /** The holder fails once it has held the lock this long. */
  maxHoldMs: number;
  /** Fences the work after the lease is lost. Close the lock's connection
   * here: the database then rolls back and releases the lock, and later
   * queries from work that ignores the abort signal fail. */
  onLost: (error: WorkspaceLockLeaseLost) => void | Promise<void>;
}

const ON_LOST_GRACE_MS = 5_000;

/** Runs `work` holding a lock transaction for at most `maxHoldMs`.
 *
 * Unlike `withWorkspaceLockKeepalive`, the holder's lifetime is bounded no
 * matter what the server's idle timeout is. Probes run for the whole hold, and
 * a failed probe means the database has ended the session (for example, its
 * idle timeout reclaimed it while the process was stalled). Either way the
 * lease is lost: `work`'s signal aborts, `onLost` fences it, and the returned
 * promise rejects with `WorkspaceLockLeaseLost` without waiting for `work`. */
export async function withBoundedLockLease<T>(
  lock: Pick<Db, "execute">,
  idleTimeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
  options: BoundedLockLeaseOptions,
): Promise<T> {
  const label = options.label ?? "workspace_lock";
  const startedAt = Date.now();
  const lease = new AbortController();
  const stop = new AbortController();
  let lost: WorkspaceLockLeaseLost | null = null;
  let reportLost!: (error: WorkspaceLockLeaseLost) => void;
  const lostPromise = new Promise<never>((_, reject) => { reportLost = reject; });
  lostPromise.catch(() => undefined);
  const lose = async (reason: WorkspaceLockLeaseLost["reason"], cause?: unknown) => {
    if (lost || stop.signal.aborted) return;
    lost = new WorkspaceLockLeaseLost(reason, { cause });
    logger.error({ lock: label, ...options.details, heldMs: Date.now() - startedAt, reason, err: cause },
      "workspace lock lease lost; aborting and fencing its holder");
    lease.abort(lost);
    let grace: ReturnType<typeof globalThis.setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => options.onLost(lost!)),
        new Promise(resolve => { grace = globalThis.setTimeout(resolve, ON_LOST_GRACE_MS); }),
      ]);
    } catch (error) {
      logger.error({ lock: label, ...options.details, err: error }, "workspace lock fencing failed");
    } finally {
      globalThis.clearTimeout(grace);
    }
    reportLost(lost);
  };
  const slowHold = globalThis.setTimeout(() => {
    logger.warn({ lock: label, ...options.details, heldMs: Date.now() - startedAt, maxHoldMs: options.maxHoldMs },
      "workspace lock held for a long time");
  }, Math.min(options.slowHoldWarnMs ?? DEFAULT_SLOW_HOLD_WARN_MS, options.maxHoldMs / 2));
  slowHold.unref?.();
  const deadline = globalThis.setTimeout(() => { void lose("hold_deadline"); }, options.maxHoldMs);
  const interval = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0
    ? Math.max(1, Math.min(30_000, Math.floor(idleTimeoutMs / 3))) : 30_000;
  const keeper = (async () => {
    while (!stop.signal.aborted && !lost) {
      await setTimeout(interval, undefined, { signal: stop.signal, ref: false });
      if (lost) return;
      try {
        await lock.execute(sql`select 1`);
      } catch (error) {
        if (!stop.signal.aborted) await lose("connection_lost", error);
        return;
      }
    }
  })().catch(() => undefined);
  const running = Promise.resolve().then(() => work(lease.signal));
  running.catch(error => {
    if (lost) logger.warn({ lock: label, ...options.details, err: error }, "fenced workspace lock holder settled after losing its lease");
  });
  try {
    const value = await Promise.race([running, lostPromise]);
    // The work finished while the lease was being fenced; its connection is
    // already closing, so its outcome cannot be committed.
    if (lost) throw lost;
    return value;
  } finally {
    globalThis.clearTimeout(slowHold);
    globalThis.clearTimeout(deadline);
    stop.abort();
    // Wait for an in-flight probe, so the transaction does not end under it.
    // After a loss the connection is closed and the probe has failed.
    if (!lost) await keeper;
  }
}
