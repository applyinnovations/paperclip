import { and, eq } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, type Db } from "@paperclipai/db";
import { remoteExecutionHasStopped } from "../remote-execution-termination.js";
import { KUBERNETES_API_UNAVAILABLE_CODE, KubernetesApiUnavailableError } from "../kubernetes-api-unavailable-error.js";
import { legacyExecutionNeedsReconciliationWithEvidence } from "../legacy-execution-recovery.js";
import { isResolvedInteractionContinuationWakeContext } from "../../modules/run-dispatch/index.js";
import { logger } from "../../middleware/logger.js";

type Run = typeof heartbeatRuns.$inferSelect;

// A retry chain is bounded by the transient schedule (two attempts); the cap
// only guards against a malformed retryOfRunId cycle.
const MAX_PREDECESSOR_DEPTH = 8;

export interface KubernetesApiRetryGuardDependencies {
  /** Retry the predecessor's own lease release (stop or destroy, with receipt). */
  releaseEnvironmentLeasesForRun: (input: {
    runId: string;
    companyId: string;
    agentId: string;
    status: string | null | undefined;
    failureReason?: string | null;
  }) => Promise<void>;
  /**
   * Re-confirm the termination of the predecessor's sandbox leases that were
   * released without a provider receipt (the provider accepted the release
   * but could not yet confirm the sandbox gone). Records any receipt returned.
   */
  confirmReleasedRunLeaseTermination: (input: { runId: string; companyId: string }) => Promise<number>;
}

async function runHasLeases(db: Db, run: Pick<Run, "id" | "companyId">) {
  const [lease] = await db.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
    eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id),
  )).limit(1);
  return Boolean(lease);
}

/**
 * Two agents must never write to one workspace. A run that failed because its
 * sandbox exec lost the Kubernetes API connection may have left its agent
 * process running in the pod: the exec stream was cut, not the process. Before
 * a retry of such a run starts any provider work, every predecessor in its
 * chain that failed this way must have a provider termination receipt (its
 * sandbox stopped or destroyed). A release that failed while the API was down
 * leaves the lease for the cleanup sweep, and dispatch already waits for that
 * cleanup. A release the provider accepted without confirming the sandbox gone
 * settles the lease with no receipt, and nothing retries it; dispatch would
 * not wait. So retry the release here, then re-confirm a settled lease
 * through the provider teardown. If the API is still unreachable the receipt
 * stays missing, and this retry fails with the same code before dispatch,
 * spending the next bounded attempt.
 */
export async function assertKubernetesApiRetryPredecessorsStopped(
  db: Db,
  run: Pick<Run, "id" | "companyId" | "retryOfRunId">,
  dependencies: KubernetesApiRetryGuardDependencies,
): Promise<void> {
  const seen = new Set<string>([run.id]);
  let predecessorId = run.retryOfRunId;
  for (let depth = 0; predecessorId && depth < MAX_PREDECESSOR_DEPTH && !seen.has(predecessorId); depth++) {
    seen.add(predecessorId);
    const [predecessor] = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, predecessorId),
    ));
    if (!predecessor || predecessor.errorCode !== KUBERNETES_API_UNAVAILABLE_CODE) return;
    // A predecessor that failed before acquiring a sandbox (for example in this
    // guard) owns no process; keep walking to the run that did.
    if (await runHasLeases(db, predecessor) && !(await remoteExecutionHasStopped(db, run.companyId, predecessor.id))) {
      await dependencies.releaseEnvironmentLeasesForRun({
        runId: predecessor.id,
        companyId: predecessor.companyId,
        agentId: predecessor.agentId,
        status: predecessor.status,
        failureReason: predecessor.error,
      });
      if (!(await remoteExecutionHasStopped(db, run.companyId, predecessor.id))) {
        await dependencies.confirmReleasedRunLeaseTermination({ runId: predecessor.id, companyId: predecessor.companyId });
      }
      if (!(await remoteExecutionHasStopped(db, run.companyId, predecessor.id))) {
        throw new KubernetesApiUnavailableError({
          message: `Kubernetes API server unavailable: the sandbox of the interrupted run ${predecessor.id} ` +
            "could not be confirmed stopped, so this retry did not start provider work.",
        });
      }
    }
    predecessorId = predecessor.retryOfRunId;
  }
}

/**
 * Run completion's decision for an execution that failed with
 * `kubernetes_api_unavailable`: retry it like a lost process, on the bounded
 * transient schedule, resuming the saved session on the same workspace. The
 * retry's preparation first proves the original sandbox stopped
 * (assertKubernetesApiRetryPredecessorsStopped). Returns null when the run does
 * not qualify (another code, native runtime, an accepted interaction that keeps
 * its own continuation retry, or provider actions that still need
 * reconciliation) or when scheduling threw; the caller then falls back to its
 * usual retries.
 */
export async function scheduleKubernetesApiUnavailableRetry<T>(
  db: Db,
  run: Run,
  scheduleBoundedRetry: () => Promise<T>,
): Promise<T | null> {
  if (run.errorCode !== KUBERNETES_API_UNAVAILABLE_CODE || run.runtimeMode === "native"
    || isResolvedInteractionContinuationWakeContext(run.contextSnapshot)
    || await legacyExecutionNeedsReconciliationWithEvidence(db, run)) return null;
  return await scheduleBoundedRetry().catch((err) => {
    logger.warn({ err, runId: run.id }, "failed to schedule a retry after the Kubernetes API became unavailable");
    return null;
  });
}
