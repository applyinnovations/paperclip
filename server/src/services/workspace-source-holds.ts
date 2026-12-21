import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import { resolvePaperclipInstanceRoot } from "../home-paths.js";
import { logger } from "../middleware/logger.js";
import { currentControllerBootId, currentProcessStartedAtMs } from "./controller-process-identity.js";
import { currentLocalOwnerStamp, currentProcessProbe, proveOwnerGone, type LocalOwnerStamp, type OwnerProof } from "./owner-proof.js";
import { currentSingleReplicaLeaseBoot, verifySingleReplicaLeaseHeld } from "./single-replica-lease.js";

/**
 * Durable fence for workspace source locks.
 *
 * The advisory lock can be released while its holder's work still runs: the
 * holder's lease expires, or Postgres ends its session (for example its idle
 * timeout fires while the process is stalled). Aborting that work only stops
 * cooperative steps; plain filesystem calls already in flight cannot be
 * cancelled. So the holder also writes a hold record next to the sources,
 * outside the lock transaction, and removes it only after its work has
 * stopped. The next owner takes the advisory lock and then reads the record:
 * while the previous holder may still be running, the source stays
 * quarantined and the acquisition fails instead of sharing the source.
 *
 * "Stopped" is proven, never assumed from elapsed time: in this process the
 * holder's work has settled; in another process the owner-proof rules apply
 * (`proveOwnerGone`) or an exclusive replacement proves a prior boot stopped.
 */
export type WorkspaceSourceHoldRecord = {
  version: 1;
  key: string;
  holderId: string;
  owner: LocalOwnerStamp;
  serverBootEpoch?: number | null;
  acquiredAt: string;
  lostAt?: string | null;
  lostReason?: string | null;
};

type HoldProof = OwnerProof | {
  reason: "single_replica_lease";
  bootId: string;
  epoch: number;
  priorBootId: string | null;
  priorHostname: string | null;
  priorServerBootEpoch: number | null;
};

export type WorkspaceSourceHoldClaim =
  | { claimed: true; recoveredReason?: "hold_record_unreadable"; tookOverFrom?: WorkspaceSourceHoldRecord; proof?: HoldProof }
  | { claimed: false; previous: WorkspaceSourceHoldRecord | null; reason: string };

/** Keep keys until work stops, even if the file can no longer identify its holder. */
const runningHolders = new Map<string, Set<string>>();

export function beginWorkspaceSourceHolder(holderId: string) { runningHolders.set(holderId, new Set()); }
export function endWorkspaceSourceHolder(holderId: string) { runningHolders.delete(holderId); }

export function workspaceSourceHoldsDirectory(): string {
  return path.join(resolvePaperclipInstanceRoot(), "workspace-source-holds");
}

function holdPath(key: string): string {
  return path.join(workspaceSourceHoldsDirectory(), `${createHash("sha256").update(key).digest("hex")}.json`);
}

type ReadHold = { record: WorkspaceSourceHoldRecord } | { record: null; corrupt: boolean };

async function readHold(key: string): Promise<ReadHold> {
  let text: string;
  try {
    text = await fs.readFile(holdPath(key), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { record: null, corrupt: false };
    throw error;
  }
  try {
    const record = JSON.parse(text) as WorkspaceSourceHoldRecord;
    if (record?.version === 1 && record.key === key && typeof record.holderId === "string"
      && record.owner?.kind === "local") return { record };
  } catch { /* fall through */ }
  return { record: null, corrupt: true };
}

/** Only the final filesystem operations can alter a successor's record. */
export type WorkspaceSourceHoldWrites = { cancelled: boolean; pending: Set<Promise<void>> };

async function trackWrite(writes: WorkspaceSourceHoldWrites | undefined, operation: Promise<void>) {
  writes?.pending.add(operation);
  try { await operation; } finally { writes?.pending.delete(operation); }
}

async function writeHold(record: WorkspaceSourceHoldRecord, writes?: WorkspaceSourceHoldWrites): Promise<void> {
  const target = holdPath(record.key);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${record.holderId}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(record));
  if (writes?.cancelled) {
    await fs.rm(temporary, { force: true });
    return;
  }
  await trackWrite(writes, fs.rename(temporary, target));
}

/** Whether the holder that wrote `record` is proven to have stopped. */
async function holderStopped(record: WorkspaceSourceHoldRecord, db?: Db): Promise<{ stopped: boolean; reason: string; proof?: HoldProof }> {
  const priorBootId = record.owner.bootId;
  if (typeof priorBootId !== "string" || !priorBootId) return { stopped: false, reason: "missing_identity" };
  if (priorBootId === currentControllerBootId()) {
    return runningHolders.has(record.holderId)
      ? { stopped: false, reason: "holder_running" } : { stopped: true, reason: "holder_stopped" };
  }
  // A controller lease can be fenced or closed while filesystem work is
  // still in flight. Never use that fence to take over a durable hold.
  const probe = currentProcessProbe();
  delete probe.controllerInstance;
  const proof = await proveOwnerGone(record.owner, probe);
  if (proof.verdict === "gone") return { stopped: true, reason: proof.reason, proof };

  // Only exclusive deployments guarantee the previous container and its
  // children stopped before replacement. Pre-rollout records have no epoch.
  if (db) {
    const lease = await verifySingleReplicaLeaseHeld(db);
    const epoch = record.serverBootEpoch;
    if (lease.held && lease.bootId === currentControllerBootId()
      && (epoch == null || (Number.isSafeInteger(epoch) && epoch > 0 && epoch < lease.epoch))) {
      const reason = "single_replica_lease";
      return { stopped: true, reason, proof: {
        reason, bootId: lease.bootId, epoch: lease.epoch, priorBootId,
        priorHostname: record.owner.host, priorServerBootEpoch: epoch ?? null,
      } };
    }
  }
  return { stopped: false, reason: proof.reason, proof };
}

/**
 * Records `holderId` as the holder of `key`. Call it only while holding the
 * key's advisory lock. Refuses when an earlier holder may still be running.
 */
export async function claimWorkspaceSourceHold(
  key: string, holderId: string, writes?: WorkspaceSourceHoldWrites, db?: Db,
): Promise<WorkspaceSourceHoldClaim> {
  const existing = await readHold(key);
  let tookOverFrom: WorkspaceSourceHoldRecord | undefined;
  let proof: HoldProof | undefined;
  let recoveredReason: "hold_record_unreadable" | undefined;
  if (existing.record && existing.record.holderId !== holderId) {
    const verdict = await holderStopped(existing.record, db);
    if (!verdict.stopped) return { claimed: false, previous: existing.record, reason: verdict.reason };
    tookOverFrom = existing.record;
    proof = verdict.proof;
  } else if (!existing.record && "corrupt" in existing && existing.corrupt) {
    // An exclusive writer excludes other boots, but lost local work can outlive its lock.
    for (const [other, keys] of runningHolders) {
      if (other !== holderId && keys.has(key)) return { claimed: false, previous: null, reason: "holder_running" };
    }
    const lease = db && await verifySingleReplicaLeaseHeld(db);
    if (!lease?.held || lease.bootId !== currentControllerBootId()) {
      return { claimed: false, previous: null, reason: "hold_record_unreadable" };
    }
    recoveredReason = "hold_record_unreadable";
    proof = {
      reason: "single_replica_lease", bootId: lease.bootId, epoch: lease.epoch,
      priorBootId: null, priorHostname: null, priorServerBootEpoch: null,
    };
  }
  runningHolders.get(holderId)?.add(key);
  if (existing.record?.holderId !== holderId) {
    // The start time makes the stamp provable from another process.
    await currentProcessStartedAtMs().catch(() => null);
    const boot = db && currentSingleReplicaLeaseBoot(db);
    await writeHold({
      version: 1, key, holderId, owner: { ...currentLocalOwnerStamp("workspace_source_hold"), touchedAt: new Date().toISOString() },
      serverBootEpoch: boot?.bootId === currentControllerBootId() ? boot.epoch : undefined,
      acquiredAt: new Date().toISOString(),
    }, writes);
  }
  if (recoveredReason) return { claimed: true, recoveredReason, proof };
  return { claimed: true, ...(tookOverFrom ? { tookOverFrom } : {}), ...(proof ? { proof } : {}) };
}

/** Notes on the holder's records that it lost its lock. Diagnostic only. */
export async function markWorkspaceSourceHoldsLost(keys: Iterable<string>, holderId: string, reason: string): Promise<void> {
  const lostAt = new Date().toISOString();
  await Promise.all([...keys].map(async key => {
    try {
      const { record } = await readHold(key);
      if (record?.holderId === holderId) await writeHold({ ...record, lostAt, lostReason: reason });
    } catch (error) {
      logger.warn({ key, holderId, err: error }, "could not mark workspace source hold as lost");
    }
  }));
}

/**
 * Removes the holder's records. Call it only once the holder's work has
 * stopped, and while the holder still counts as running in this process, so
 * no successor can have replaced a record that this then deletes.
 */
export async function releaseWorkspaceSourceHolds(keys: Iterable<string>, holderId: string, writes?: WorkspaceSourceHoldWrites): Promise<void> {
  await Promise.all([...keys].map(async key => {
    try {
      const { record } = await readHold(key);
      if (!writes?.cancelled && record?.holderId === holderId) await trackWrite(writes, fs.rm(holdPath(key), { force: true }));
    } catch (error) {
      // The record stays: a successor in this process sees the holder stopped
      // and takes over; another process keeps the source quarantined until
      // this process is proven gone.
      logger.error({ key, holderId, err: error }, "could not release workspace source hold");
    }
  }));
}

/** The hold record for `key`, for diagnostics and tests. */
export async function readWorkspaceSourceHold(key: string): Promise<WorkspaceSourceHoldRecord | null> {
  return (await readHold(key)).record;
}
