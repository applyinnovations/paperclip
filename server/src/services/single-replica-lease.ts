import { setTimeout as delay } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { closeSingleReplicaLeaseDb, singleReplicaLeaseDb, type Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { currentControllerBootId, currentProcessSpaceHash } from "./controller-process-identity.js";
import { CONTROLLER_LEASE_TTL_MS } from "./controller-instance-lease.js";

const key = sql`hashtextextended('paperclip:single-replica-writer', 0)`;
type Boot = { bootId: string; epoch: number };
type Writer = { db: Db; session: Db; boot: Boot; lose: () => void };
let writer: Writer | undefined;

function selfFence() {
  logger.fatal("Single-replica writer session lost. Stopping to prevent concurrent workspace writes.");
  process.exit(1);
}

async function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("single_replica_lock_timeout")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

/** Acquire once before any recovery or admission. Only the startup contender retries. */
export async function acquireSingleReplicaLease(db: Db, options: { bootId?: string; onLost?: () => void } = {}): Promise<Boot | null> {
  if (process.env.PAPERCLIP_SINGLE_REPLICA !== "true") return null;
  const bootId = options.bootId ?? currentControllerBootId();
  const configured = Number(process.env.PAPERCLIP_SINGLE_REPLICA_LOCK_TIMEOUT_MS);
  const timeout = Number.isSafeInteger(configured) && configured > 0 && configured <= 2_147_483_647 ? configured : 30_000;
  let closed = false;
  const stop = () => {
    closed = true;
    if (writer?.session === session) writer = undefined;
  };
  const lose = () => {
    const active = writer?.session === session;
    stop();
    if (active) (options.onLost ?? selfFence)();
  };
  const session = singleReplicaLeaseDb(db, lose, stop);
  const deadline = performance.now() + timeout;
  try {
    for (;;) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error("single_replica_lock_timeout");
      if (closed) throw new Error("single_replica_session_closed");
      // The transaction pins acquisition and fencing to one backend. The
      // session lock survives commit, with no long-lived idle transaction.
      const boot = await bounded(session.transaction(async tx => {
        const [lock] = await tx.execute(sql`select pg_try_advisory_lock(${key}) as acquired`);
        if (lock.acquired !== true) return null;
        const [row] = await tx.execute(sql`
          insert into controller_instances (boot_id, process_space, pid, lease_expires_at)
          values (${bootId}, ${currentProcessSpaceHash()}, ${process.pid},
            now() + ${CONTROLLER_LEASE_TTL_MS} * interval '1 millisecond')
          returning epoch`);
        const epoch = Number(row.epoch);
        if (!Number.isSafeInteger(epoch)) throw new Error("single_replica_invalid_epoch");
        await tx.execute(sql`update controller_instances set fenced_at = now(), fenced_by_epoch = ${epoch}
          where epoch < ${epoch} and fenced_at is null and stopped_at is null`);
        return { bootId, epoch };
      }), remaining);
      if (closed) throw new Error("single_replica_session_closed");
      if (boot) {
        writer = { db, session, boot, lose };
        return boot;
      }
      await delay(Math.min(250, Math.max(0, deadline - performance.now())));
    }
  } catch (error) {
    await closeSingleReplicaLeaseDb(db, 0);
    throw error;
  }
}

function activeWriter(db?: Db) {
  return process.env.PAPERCLIP_SINGLE_REPLICA === "true" && (!db || db === writer?.db) ? writer : undefined;
}

/** Cached identity for new records only. Takeover requires a live session check. */
export function currentSingleReplicaLeaseBoot(db: Db): Readonly<Boot> | undefined {
  return activeWriter(db)?.boot;
}

/** Never reacquire on a reconnected session. pg_locks splits a bigint key into two unsigned halves. */
export async function verifySingleReplicaLeaseHeld(db?: Db): Promise<({ held: true } & Boot) | { held: false }> {
  const current = activeWriter(db);
  if (!current) return { held: false };
  try {
    const [lock] = await bounded(current.session.execute(sql`select 1 from pg_locks
      where locktype = 'advisory' and pid = pg_backend_pid() and granted and mode = 'ExclusiveLock'
        and objsubid = 1 and classid = ((${key} >> 32) & 4294967295)::oid
        and objid = (${key} & 4294967295)::oid`), 5000);
    if (lock && writer === current) return { held: true, ...current.boot };
  } catch { /* Unreachable sessions cannot authorize a writer. */ }
  current.lose();
  return { held: false };
}
