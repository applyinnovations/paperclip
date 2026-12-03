import { readProcessStartedAt } from "./hot-restart.js";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { hasNativeLocalProcessStop } from "./native-local-process-stop.js";
import { hasRemoteTerminationReceipt, resolveRemoteTerminationLease } from "./remote-execution-termination.js";
import { isCancelledNativeStartup } from "./cancelled-native-startup.js";
import { executionStartedEventPredicate } from "./pre-dispatch-execution-evidence.js";

/**
 * Legacy runs remain in `executionStage = "preparing"` until `controllerLease.assertOwned("dispatching")`
 * atomically promotes them to `"dispatching"` (requiring `status = "running"` and an unexpired lease)
 * right before entering `adapter.execute(...)`. Once a preparing run is cancelled with `finishedAt`,
 * its controller lease is cleared or expired, and no process, post-run session, native coordinator,
 * or execution-started event exists, no adapter or provider work could have started.
 */
async function isCancelledLegacyPreparation(
  db: Db,
  run: typeof heartbeatRuns.$inferSelect,
  coordinator: typeof nativeRunFinalizations.$inferSelect | undefined,
  now: Date,
): Promise<boolean> {
  if (
    run.status !== "cancelled" ||
    !run.finishedAt ||
    run.runtimeMode !== "legacy" ||
    run.executionStage !== "preparing" ||
    (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > now) ||
    run.processPid ||
    run.processGroupId ||
    run.processStartedAt ||
    run.sessionIdAfter ||
    coordinator
  ) {
    return false;
  }
  const [execution] = await db
    .select({ id: heartbeatRunEvents.id })
    .from(heartbeatRunEvents)
    .where(and(
      eq(heartbeatRunEvents.companyId, run.companyId),
      eq(heartbeatRunEvents.runId, run.id),
      executionStartedEventPredicate(),
    ))
    .limit(1);
  return !execution;
}

/** Why stopped execution cannot be proven yet. Ids and fixed reason codes only. */
export interface ExecutionStopBlocker {
  reason: "run_not_terminal" | "run_executing_in_this_process" | "run_cancellation_settling" | "controller_lease_held"
    | "environment_lease_unreleased" | "native_owner_lease_held" | "native_controller_alive" | "process_alive"
    | "remote_termination_unconfirmed" | "native_stop_unconfirmed" | "legacy_stop_unacknowledged" | "native_owner_release_raced";
  runId?: string;
  runStatus?: string;
  leaseId?: string;
}

/** Cancellation changes admission. Process and lease evidence controls cleanup.
 * `onBlocked` receives the first unmet condition whenever this returns false. */
export async function agentExecutionsHaveStopped(db: Db, agentIds: string[], onBlocked?: (blocker: ExecutionStopBlocker) => void) {
  const blocked = (blocker: ExecutionStopBlocker) => { onBlocked?.(blocker); return false; };
  if (!agentIds.length) return true;
  const runs = await db.select().from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds));
  const runIds = db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds));
  const leases = await db.select().from(environmentLeases).where(or(
    inArray(environmentLeases.heartbeatRunId, runIds),
    inArray(sql`${environmentLeases.metadata}->>'agentId'`, agentIds),
  ));
  const unreleased = leases.find(lease => (!lease.releasedAt && !(lease.status === "retained" && lease.cleanupStatus === "success")) || lease.status === "pending_cleanup" || lease.cleanupStatus === "failed");
  if (unreleased) return blocked({ reason: "environment_lease_unreleased", leaseId: unreleased.id, runId: unreleased.heartbeatRunId ?? undefined });
  const coordinators = await db.select().from(nativeRunFinalizations)
    .where(inArray(nativeRunFinalizations.runId, runIds));
  const now = new Date();
  const abandoned = coordinators.filter(row => row.leaseOwner);
  const heldOwner = abandoned.find(row => !row.leaseExpiresAt || row.leaseExpiresAt > now || row.resultId ||
      runs.find(run => run.id === row.runId)?.status !== "cancelled");
  if (heldOwner) return blocked({ reason: "native_owner_lease_held", runId: heldOwner.runId });
  const absent = (pid: number) => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  for (const coordinator of abandoned) {
    if (!coordinator.controllerPid || absent(coordinator.controllerPid)) continue;
    const observed = await readProcessStartedAt(coordinator.controllerPid).catch(() => null);
    if (!observed || !coordinator.controllerProcessStartedAt ||
        new Date(observed).getTime() === coordinator.controllerProcessStartedAt.getTime()) {
      return blocked({ reason: "native_controller_alive", runId: coordinator.runId });
    }
  }
  for (const run of runs) {
    const checkNow = new Date();
    const at = { runId: run.id, runStatus: run.status };
    if (!["succeeded", "failed", "cancelled", "timed_out", "interrupted"].includes(run.status)) return blocked({ reason: "run_not_terminal", ...at });
    if (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > checkNow) return blocked({ reason: "controller_lease_held", ...at });
    const runLeases = leases.filter(lease => lease.heartbeatRunId === run.id);
    const remoteRunLeases = runLeases.filter(lease => lease.provider && lease.provider !== "local");
    if (remoteRunLeases.length > 0) {
      if (run.status === "cancelled") {
        const resolved = await Promise.all(remoteRunLeases.map(lease => resolveRemoteTerminationLease(db, lease)));
        if (!resolved.every(hasRemoteTerminationReceipt)) return blocked({ reason: "remote_termination_unconfirmed", ...at });
      }
      continue;
    }
    let processAlive = Boolean(run.processPid && !absent(run.processPid));
    let groupAlive = Boolean(run.processGroupId && !absent(-run.processGroupId));
    if (processAlive && run.processStartedAt) {
      const observed = await readProcessStartedAt(run.processPid!).catch(() => null);
      if (observed && new Date(observed).getTime() !== run.processStartedAt.getTime()) {
        processAlive = false;
        if (run.processGroupId === run.processPid) groupAlive = false;
      }
    }
    if (processAlive || groupAlive) return blocked({ reason: "process_alive", ...at });
    if (run.status !== "cancelled" || !run.startedAt) continue;
    const coordinator = coordinators.find(row => row.runId === run.id);
    if (run.runtimeMode === "native" && !run.processPid && !run.processGroupId &&
        !await hasNativeLocalProcessStop(db, run.companyId, run.id) &&
        !await isCancelledNativeStartup(db, run, coordinator)) return blocked({ reason: "native_stop_unconfirmed", ...at });
    if (run.runtimeMode === "legacy" && !run.processPid && !run.processGroupId &&
        (run.resultJson?.executionCancellation as Record<string, unknown> | undefined)?.state !== "acknowledged" &&
        run.executionStage !== "settled" &&
        !await isCancelledLegacyPreparation(db, run, coordinator, checkNow) &&
        !await isCancelledNativeStartup(db, run, coordinator)) return blocked({ reason: "legacy_stop_unacknowledged", ...at });
  }
  // Release an expired owner only after its cancelled execution has stop proof.
  for (const coordinator of abandoned) {
    const [cleared] = await db.update(nativeRunFinalizations).set({ leaseOwner: null, leaseExpiresAt: null, updatedAt: now })
      .where(and(eq(nativeRunFinalizations.runId, coordinator.runId),
        eq(nativeRunFinalizations.leaseOwner, coordinator.leaseOwner!),
        sql`date_trunc('milliseconds', ${nativeRunFinalizations.leaseExpiresAt}) = ${coordinator.leaseExpiresAt!.toISOString()}::timestamptz`,
        eq(nativeRunFinalizations.controllerGeneration, coordinator.controllerGeneration),
        eq(nativeRunFinalizations.phase, coordinator.phase), isNull(nativeRunFinalizations.resultId)))
      .returning({ runId: nativeRunFinalizations.runId });
    if (!cleared) return blocked({ reason: "native_owner_release_raced", runId: coordinator.runId });
  }
  return true;
}
