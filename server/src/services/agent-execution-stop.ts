import { readProcessStartedAt } from "./hot-restart.js";
import { readLeaseReleaseDeferral } from "./environment-lease-release-deferral.js";
import { runUsedConversationAdapter } from "./conversation-continuation.js";
import { hasRequiredWorkspaceRecovery } from "./workspace-restore-recovery-state.js";
import { and, eq, gt, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { HEARTBEAT_RUN_TERMINAL_STATUSES } from "./heartbeat/recovery.js";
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
 *
 * Only the shape this was written for is accepted: a control-plane cancellation
 * that was requested and never acknowledged, with no environment lease, no
 * outstanding workspace-restore obligation, and nothing that records native or
 * remote execution or started provider work. Any other cancelled preparing run
 * is left to upstream's evidence-based proof (`isCancelledNativeStartup`).
 */
async function isCancelledLegacyPreparation(
  db: Db,
  run: typeof heartbeatRuns.$inferSelect,
  coordinator: typeof nativeRunFinalizations.$inferSelect | undefined,
  now: Date,
  hasLeases: boolean,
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
    coordinator ||
    hasLeases ||
    run.runtimeModeResolvedAt ||
    run.nativeIssueId ||
    run.nativeSessionId ||
    (run.resultJson?.executionCancellation as Record<string, unknown> | undefined)?.state !== "requested" ||
    (run.resultJson?.executionRecovery as Record<string, unknown> | undefined)?.providerWorkStarted === true ||
    hasRequiredWorkspaceRecovery(run.resultJson) ||
    run.runnerProfileJson?.nativeExecutionInput != null ||
    run.runnerProfileJson?.remoteWorkspace != null ||
    run.runnerProfileJson?.nativeWorkspaceSync != null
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

/** Cancellation changes admission. Process and lease evidence controls cleanup. */
export async function agentExecutionsHaveStopped(db: Db, agentIds: string[]) {
  return (await agentExecutionStopBlocker(db, agentIds)) === null;
}

export async function agentExecutionStopBlocker(db: Db, agentIds: string[]): Promise<string | null> {
  if (!agentIds.length) return null;
  const runIds = db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds));
  const leases = await db.select().from(environmentLeases).where(or(
    inArray(environmentLeases.heartbeatRunId, runIds),
    inArray(sql`${environmentLeases.metadata}->>'agentId'`, agentIds),
  ));
  const deferred = leases.find(lease => lease.status === "active" && readLeaseReleaseDeferral(lease.metadata));
  if (deferred) return `environment_lease_release_deferred:${readLeaseReleaseDeferral(deferred.metadata)!.reason}`;
  if (leases.some(lease => (!lease.releasedAt && !(lease.status === "retained" && lease.cleanupStatus === "success")) || lease.status === "pending_cleanup" || lease.cleanupStatus === "failed")) return "environment_lease_unreleased";
  const coordinators = await db.select().from(nativeRunFinalizations)
    .where(inArray(nativeRunFinalizations.runId, runIds));
  const now = new Date();
  const abandoned = coordinators.filter(row => row.leaseOwner);
  const abandonedRunIds = abandoned.map(row => row.runId);
  const runConditions = [
    notInArray(heartbeatRuns.status, [...HEARTBEAT_RUN_TERMINAL_STATUSES]),
    gt(heartbeatRuns.controllerLeaseExpiresAt, now),
    eq(heartbeatRuns.status, "cancelled"),
    isNotNull(heartbeatRuns.processPid),
    isNotNull(heartbeatRuns.processGroupId),
    ...(abandonedRunIds.length > 0 ? [inArray(heartbeatRuns.id, abandonedRunIds)] : []),
  ];
  const runs = await db.select({
    id: heartbeatRuns.id,
    companyId: heartbeatRuns.companyId,
    status: heartbeatRuns.status,
    startedAt: heartbeatRuns.startedAt,
    runtimeMode: heartbeatRuns.runtimeMode,
    executionStage: heartbeatRuns.executionStage,
    controllerLeaseExpiresAt: heartbeatRuns.controllerLeaseExpiresAt,
    processPid: heartbeatRuns.processPid,
    processGroupId: heartbeatRuns.processGroupId,
    processStartedAt: heartbeatRuns.processStartedAt,
  }).from(heartbeatRuns).where(and(
    inArray(heartbeatRuns.agentId, agentIds),
    or(...runConditions),
  ));
  if (abandoned.some(row => !row.leaseExpiresAt || row.leaseExpiresAt > now || row.resultId ||
      runs.find(run => run.id === row.runId)?.status !== "cancelled")) return "native_finalization_owned";
  const absent = (pid: number) => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  for (const coordinator of abandoned) {
    if (!coordinator.controllerPid || absent(coordinator.controllerPid)) continue;
    const observed = await readProcessStartedAt(coordinator.controllerPid).catch(() => null);
    if (!observed || !coordinator.controllerProcessStartedAt ||
        new Date(observed).getTime() === coordinator.controllerProcessStartedAt.getTime()) return "native_controller_alive";
  }
  for (const run of runs) {
    const checkNow = new Date();
    if (!["succeeded", "failed", "cancelled", "timed_out", "interrupted"].includes(run.status)) return "run_not_terminal";
    if (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > checkNow) return "run_controller_lease_held";
    const runLeases = leases.filter(lease => lease.heartbeatRunId === run.id);
    const remoteRunLeases = runLeases.filter(lease => lease.provider && lease.provider !== "local");
    if (remoteRunLeases.length > 0) {
      if (run.status === "cancelled") {
        const resolved = await Promise.all(remoteRunLeases.map(lease => resolveRemoteTerminationLease(db, lease)));
        if (!resolved.every(hasRemoteTerminationReceipt)) return "remote_stop_unconfirmed";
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
    if (processAlive || groupAlive) return "run_process_alive";
    if (run.status !== "cancelled" || !run.startedAt) continue;
    if (run.processPid || run.processGroupId) continue;
    const coordinator = coordinators.find(row => row.runId === run.id);
    if (run.runtimeMode === "native") {
      if (await hasNativeLocalProcessStop(db, run.companyId, run.id)) continue;
      const [fullRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)).limit(1);
      if (!fullRun || !await isCancelledNativeStartup(db, fullRun, coordinator)) return "native_stop_unproven";
      continue;
    }
    if (run.runtimeMode === "legacy") {
      const [fullRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)).limit(1);
      if (!fullRun) return "legacy_stop_unproven";
      if ((fullRun.resultJson?.executionCancellation as Record<string, unknown> | undefined)?.state !== "acknowledged" &&
          !(fullRun.executionStage === "settled" && !await runUsedConversationAdapter(db, fullRun)) &&
          !await isCancelledLegacyPreparation(db, fullRun, coordinator, checkNow, runLeases.length > 0) &&
          !await isCancelledNativeStartup(db, fullRun, coordinator)) return "legacy_stop_unproven";
    }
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
    if (!cleared) return "native_finalization_release_raced";
  }
  return null;
}
