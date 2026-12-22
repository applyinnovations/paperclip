import { and, eq, inArray, or, sql } from "drizzle-orm";
import {
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  nativeHarnessBackups,
  nativeRunFinalizations,
  nativeRunnerCheckpoints,
  nativeRunResults,
  toolInvocations,
  type Db,
} from "@paperclipai/db";
import type { EnvironmentLease } from "@paperclipai/shared";
import { NATIVE_PRE_DISPATCH_FAILURE_KEY } from "../heartbeat/run-failure-cause.js";
import { executionStartedEventPredicate } from "../pre-dispatch-execution-evidence.js";

const TERMINAL_UNSTARTED_RUN_STATUSES = new Set([
  "failed",
  "cancelled",
  "interrupted",
  "timed_out",
]);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Prove that a reusable `paperclip_runner` sandbox lease never started native
 * daemon or provider work across its entire provider-lease lifetime.
 *
 * When a reusable sandbox expires on the provider after bootstrap-only failures
 * (for example a daemon-target mismatch or pre-launch setup failure), no
 * `nativeHarnessBackup` stamp can exist because no native session ever ran.
 * Refusing replacement in that state wedges every retry against the dead lease.
 *
 * This proof is strictly fail-closed:
 * - Every `environment_leases` row sharing `(companyId, providerLeaseId)` must
 *   be attributable to an existing `heartbeat_runs` row and must not carry a
 *   `nativeHarnessBackup` stamp (an unverified stamp stays fail-closed).
 * - Every run that ever held `providerLeaseId` must be terminal non-succeeded
 *   (or the same run's own `bootstrap_retry` currently re-acquiring), with zero
 *   recorded process identity, session checkpoint, execution/provider events,
 *   runner checkpoints, run results, tool invocations, or harness backups.
 * - Non-native runs must additionally carry explicit pre-work bootstrap proof
 *   (`executionRecovery: { kind: "bootstrap", providerWorkStarted: false }` or
 *   `nativePreDispatchFailure.providerWorkStarted === false`).
 * - Any earlier run on the same `providerLeaseId` that started native work
 *   disqualifies the lease even if a later run failed at bootstrap.
 */
export async function reusableSandboxNeverStartedNativeWork(input: {
  db: Db;
  lease: Pick<EnvironmentLease, "id" | "companyId" | "providerLeaseId" | "metadata">;
  currentRunId?: string | null;
}): Promise<boolean> {
  const { db, lease } = input;
  if (!lease.providerLeaseId) return false;
  if (lease.metadata?.nativeHarnessBackup != null) return false;

  const leaseRows = await db
    .select({
      id: environmentLeases.id,
      heartbeatRunId: environmentLeases.heartbeatRunId,
      metadata: environmentLeases.metadata,
    })
    .from(environmentLeases)
    .where(and(
      eq(environmentLeases.companyId, lease.companyId),
      eq(environmentLeases.providerLeaseId, lease.providerLeaseId),
    ));
  if (leaseRows.length === 0 || !leaseRows.some((row) => row.id === lease.id)) return false;

  const runIds = new Set<string>();
  for (const row of leaseRows) {
    if (row.metadata?.nativeHarnessBackup != null) return false;
    if (!row.heartbeatRunId) return false;
    runIds.add(row.heartbeatRunId);
  }
  const runIdList = [...runIds];

  const [runs, coordinators] = await Promise.all([
    db
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        finishedAt: heartbeatRuns.finishedAt,
        runtimeMode: heartbeatRuns.runtimeMode,
        processPid: heartbeatRuns.processPid,
        processGroupId: heartbeatRuns.processGroupId,
        processStartedAt: heartbeatRuns.processStartedAt,
        sessionIdAfter: heartbeatRuns.sessionIdAfter,
        resultJson: heartbeatRuns.resultJson,
        runnerProfileJson: heartbeatRuns.runnerProfileJson,
      })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, lease.companyId),
        inArray(heartbeatRuns.id, runIdList),
      )),
    db
      .select({
        runId: nativeRunFinalizations.runId,
        phase: nativeRunFinalizations.phase,
        attempt: nativeRunFinalizations.attempt,
        controllerGeneration: nativeRunFinalizations.controllerGeneration,
        leaseOwner: nativeRunFinalizations.leaseOwner,
        resultId: nativeRunFinalizations.resultId,
        failureDetail: nativeRunFinalizations.failureDetail,
      })
      .from(nativeRunFinalizations)
      .where(and(
        eq(nativeRunFinalizations.companyId, lease.companyId),
        inArray(nativeRunFinalizations.runId, runIdList),
      )),
  ]);
  if (runs.length !== runIdList.length) return false;

  const coordinatorByRunId = new Map(coordinators.map((row) => [row.runId, row]));
  for (const run of runs) {
    const coordinator = coordinatorByRunId.get(run.id);
    if (coordinator) {
      if (coordinator.resultId !== null || coordinator.leaseOwner !== null) return false;
      const detail = record(coordinator.failureDetail);
      if (
        detail.providerSessionEstablished === true ||
        detail.providerEventsExist === true ||
        detail.checkpointExists === true ||
        detail.recoveryMode === "exact_checkpoint_resume"
      ) {
        return false;
      }
      const settledCoordinatorPhase =
        coordinator.phase === "terminal_failure" ||
        (coordinator.phase === "retryable_failure" && detail.recoveryMode === "bootstrap_retry") ||
        (coordinator.phase === "observed" && coordinator.attempt === 0 && coordinator.controllerGeneration === 0);
      if (!settledCoordinatorPhase) return false;
    }

    const terminalNonSucceeded =
      TERMINAL_UNSTARTED_RUN_STATUSES.has(run.status) && run.finishedAt !== null;
    const sameRunBootstrapRetry =
      input.currentRunId != null &&
      run.id === input.currentRunId &&
      run.status === "running" &&
      run.runtimeMode === "native" &&
      coordinator?.phase === "retryable_failure" &&
      record(coordinator.failureDetail).recoveryMode === "bootstrap_retry";
    if (!terminalNonSucceeded && !sameRunBootstrapRetry) return false;

    if (
      run.processPid !== null ||
      run.processGroupId !== null ||
      run.processStartedAt !== null ||
      run.sessionIdAfter !== null
    ) {
      return false;
    }

    const profile = record(run.runnerProfileJson);
    if (profile.sessionCheckpoint != null) return false;

    const result = record(run.resultJson);
    const recovery = record(result.executionRecovery);
    if (recovery.providerWorkStarted === true) return false;

    if (run.runtimeMode !== "native") {
      const preDispatch = record(result[NATIVE_PRE_DISPATCH_FAILURE_KEY]);
      const provenPreNativeBootstrap =
        (recovery.kind === "bootstrap" && recovery.providerWorkStarted === false) ||
        (preDispatch.version === 1 && preDispatch.providerWorkStarted === false);
      if (!provenPreNativeBootstrap) return false;
    }
  }

  const [executionEvent, checkpoint, runResult, invocation, backup] = await Promise.all([
    db
      .select({ id: heartbeatRunEvents.id })
      .from(heartbeatRunEvents)
      .where(and(
        eq(heartbeatRunEvents.companyId, lease.companyId),
        inArray(heartbeatRunEvents.runId, runIdList),
        or(
          executionStartedEventPredicate(),
          sql`${heartbeatRunEvents.eventType} ~ '^(turn|item|tool|semantic_tool|run[.]result)[.]'`,
        ),
      ))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    db
      .select({ runId: nativeRunnerCheckpoints.runId })
      .from(nativeRunnerCheckpoints)
      .where(and(
        eq(nativeRunnerCheckpoints.companyId, lease.companyId),
        inArray(nativeRunnerCheckpoints.runId, runIdList),
      ))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    db
      .select({ id: nativeRunResults.id })
      .from(nativeRunResults)
      .where(and(
        eq(nativeRunResults.companyId, lease.companyId),
        inArray(nativeRunResults.runId, runIdList),
      ))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    db
      .select({ id: toolInvocations.id })
      .from(toolInvocations)
      .where(and(
        eq(toolInvocations.companyId, lease.companyId),
        inArray(toolInvocations.runId, runIdList),
      ))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    db
      .select({ id: nativeHarnessBackups.id })
      .from(nativeHarnessBackups)
      .where(and(
        eq(nativeHarnessBackups.companyId, lease.companyId),
        inArray(nativeHarnessBackups.runId, runIdList),
      ))
      .limit(1)
      .then((rows) => rows[0] ?? null),
  ]);

  return !executionEvent && !checkpoint && !runResult && !invocation && !backup;
}
