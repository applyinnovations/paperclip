import { logger } from "../middleware/logger.js";
import {
  ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
  isResolvedInteractionContinuationWakeContext,
} from "../modules/run-dispatch/domain/wake-context.js";
import { executionRetryAttemptCount } from "./execution-recovery-attempt.js";
import {
  ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE,
  type EnvironmentProviderUnavailableError,
} from "./environment-provider-unavailable-error.js";
import { environmentProviderWaitReason, recordEnvironmentProviderWait } from "./environment-provider-wait-metrics.js";

/**
 * The environment provider wait lane.
 *
 * A provider refusal before any agent work started (`environment_provider_unavailable`)
 * waits out a short provider outage, such as a single Kubernetes API server
 * restarting during an upgrade (about 45 s and 90 s on 2026-12-01). The wait
 * spends queued time, not the failure budget: 10 attempts 30 s apart cover
 * about 5 minutes. A longer outage exhausts the lane and the run fails as
 * before, with the agent in `error`.
 *
 * The upstream retry and run-completion modules call the helpers below from
 * one line each; the policy, the reporting and their tests live here.
 */
export { ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON };

export const ENVIRONMENT_PROVIDER_UNAVAILABLE_RETRY = {
  retryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
  wakeReason: "environment_provider_retry",
  maxAttempts: 10,
  delayMs: 30_000,
} as const;

export function isEnvironmentProviderWaitReason(retryReason: unknown): boolean {
  return retryReason === ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON;
}

/**
 * Whether a failed run's provider wait lane is used up, or `null` when the run
 * is not a provider refusal and the caller's own budget applies.
 */
export function environmentProviderWaitBudgetSpent(
  run: Parameters<typeof executionRetryAttemptCount>[0] & { errorCode?: string | null },
): boolean | null {
  if (run.errorCode !== ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE) return null;
  return executionRetryAttemptCount(run, ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON)
    >= ENVIRONMENT_PROVIDER_UNAVAILABLE_RETRY.maxAttempts;
}

/**
 * Retry options for a bounded retry: a provider refusal with no explicit lane
 * takes the provider wait lane; anything else keeps the caller's options.
 */
export function withEnvironmentProviderWaitRetry<T extends { retryReason?: string } | undefined>(
  run: { errorCode?: string | null },
  opts: T,
): T | (typeof ENVIRONMENT_PROVIDER_UNAVAILABLE_RETRY & NonNullable<T>) {
  if (opts?.retryReason || run.errorCode !== ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE) return opts;
  return { ...ENVIRONMENT_PROVIDER_UNAVAILABLE_RETRY, ...opts } as typeof ENVIRONMENT_PROVIDER_UNAVAILABLE_RETRY & NonNullable<T>;
}

/**
 * A provider wait that interrupted an accepted interaction (an answered
 * question or accepted confirmation) carries the interaction to its successor
 * and, once exhausted, escalates it exactly as the interaction's own
 * continuation retry would.
 */
export function isEnvironmentProviderWaitForInteraction(retryReason: unknown, contextSnapshot: unknown): boolean {
  return isEnvironmentProviderWaitReason(retryReason) && isResolvedInteractionContinuationWakeContext(contextSnapshot);
}

type WaitRun = { id: string; companyId: string; agentId: string; errorCode?: string | null };

export type EnvironmentProviderWaitRunEvent = {
  eventType: string;
  stream?: "system" | "stdout" | "stderr";
  level?: "info" | "warn" | "error";
  message?: string;
  payload?: Record<string, unknown>;
};

/**
 * Settle a setup failure's provider wait after its bounded retry was asked for.
 * Makes the wait visible while it lasts: the
 * `paperclip_environment_provider_unavailable_total` counter on /metrics is
 * what the platform alerts on, the structured log
 * (`event: "environment_provider_wait"`) names the run and attempt, and the
 * run event shows the wait on the run timeline.
 *
 * Returns `true` when a wait is scheduled. The caller then keeps the agent
 * idle: a provider outage the lane is riding out is not an agent fault. It
 * returns `false`, and does nothing, for any other failure.
 */
export async function settleEnvironmentProviderWait<TRun extends WaitRun>(input: {
  run: TRun;
  unavailable: EnvironmentProviderUnavailableError | null;
  retry: unknown;
  appendRunEvent: (run: TRun, event: EnvironmentProviderWaitRunEvent) => Promise<unknown>;
}): Promise<boolean> {
  const { run, unavailable, appendRunEvent } = input;
  if (!unavailable || run.errorCode !== ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE) return false;
  const retry = typeof input.retry === "object" && input.retry !== null ? input.retry as Record<string, unknown> : {};
  const scheduled = retry.outcome === "scheduled" ? retry : null;
  const attempt = typeof scheduled?.attempt === "number" ? scheduled.attempt : null;
  const maxAttempts = typeof scheduled?.maxAttempts === "number"
    ? scheduled.maxAttempts
    : ENVIRONMENT_PROVIDER_UNAVAILABLE_RETRY.maxAttempts;
  const dueAt = scheduled?.dueAt instanceof Date ? scheduled.dueAt.toISOString() : null;
  const cause = unavailable.httpStatus !== null ? `HTTP ${unavailable.httpStatus}` : unavailable.errorCode ?? "unknown";
  const fields = {
    event: "environment_provider_wait", runId: run.id, companyId: run.companyId, agentId: run.agentId,
    provider: unavailable.providerFailure.provider, httpStatus: unavailable.httpStatus, providerCode: unavailable.errorCode,
    retryScheduled: scheduled !== null, attempt, maxAttempts, retryAt: dueAt,
  };
  recordEnvironmentProviderWait(scheduled ? "requeued" : "exhausted", environmentProviderWaitReason(unavailable));
  if (scheduled) logger.warn(fields, "environment provider unavailable; run re-queued");
  else logger.error(fields, "environment provider unavailable; run not re-queued");
  await appendRunEvent(run, {
    eventType: "lifecycle", stream: "system", level: scheduled ? "warn" : "error",
    message: scheduled
      ? `The environment provider was unavailable (${cause}) before any agent work started. Retrying automatically (attempt ${attempt} of ${maxAttempts}).`
      : `The environment provider was unavailable (${cause}) before any agent work started, and no automatic retry is left.`,
    payload: fields,
  }).catch(() => undefined);
  return scheduled !== null;
}
