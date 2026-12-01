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
