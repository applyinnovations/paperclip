import { isEnvironmentCapacityWaitReason } from "@paperclipai/plugin-sdk";
import {
  ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE,
  type EnvironmentProviderUnavailableError,
} from "./environment-provider-unavailable-error.js";
import {
  environmentProviderWaitReason,
  recordEnvironmentProviderWait,
} from "./environment-provider-wait-metrics.js";

export const ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON = "environment_provider_wait";

export type EnvironmentProviderWaitCause = "provider_unavailable" | "capacity_wait";

export interface EnvironmentProviderWaitPolicy {
  /** Backoff schedule between wait-lane attempts; the last entry repeats. */
  readonly delaysMs: readonly number[];
  /** Total wall-clock ceiling from `waitingSince`, or null for no ceiling. */
  readonly ceilingMs: number | null;
  /** Maximum attempts in the wait lane for this cause, or null for no attempt limit. */
  readonly maxAttempts: number | null;
  /**
   * When true, failures with this cause enter the uncharged
   * `environment_provider_wait` lane on the first failure instead of spending
   * fast `transient_failure` retries first.
   */
  readonly enterImmediately: boolean;
}

/**
 * Per-cause policies for the shared `environment_provider_wait` lane.
 * Existing provider refusals keep the 30 min / 12-attempt bound after fast
 * retries; capacity waits enter immediately with fast <= 1 min re-acquire
 * backoff and no ceiling while every attempt stays a capacity wait. Future
 * wait causes (such as Sandbox not Ready or tenant quota full) add a row here.
 */
export const ENVIRONMENT_PROVIDER_WAIT_POLICIES: Record<EnvironmentProviderWaitCause, EnvironmentProviderWaitPolicy> = {
  provider_unavailable: {
    delaysMs: [60_000, 2 * 60_000, 5 * 60_000],
    ceilingMs: 30 * 60_000,
    maxAttempts: 12,
    enterImmediately: false,
  },
  capacity_wait: {
    delaysMs: [15_000, 30_000, 60_000],
    ceilingMs: null,
    maxAttempts: null,
    enterImmediately: true,
  },
};

export const ENVIRONMENT_PROVIDER_WAIT = {
  delaysMs: ENVIRONMENT_PROVIDER_WAIT_POLICIES.provider_unavailable.delaysMs,
  ceilingMs: ENVIRONMENT_PROVIDER_WAIT_POLICIES.provider_unavailable.ceilingMs!,
  maxAttempts: ENVIRONMENT_PROVIDER_WAIT_POLICIES.provider_unavailable.maxAttempts!,
  parkedRecheckMs: 30_000,
  probeStartGraceMs: 60_000,
  probeRunningBoundMs: 10 * 60_000,
  wakeReason: "transient_failure_retry",
} as const;

export const ENVIRONMENT_PROVIDER_WAIT_KEY = "environmentProviderWait";

export type EnvironmentProviderWait = {
  environmentId: string;
  environmentName: string | null;
  waitingSince: string;
  cause?: EnvironmentProviderWaitCause;
  waitReason?: string;
  /** Attempt count at which the current wait cause started, when cause changed mid-lane. */
  causeStartAttempt?: number;
};

type WaitRun = {
  errorCode?: string | null;
  scheduledRetryReason?: string | null;
  scheduledRetryAttempt?: number | null;
  contextSnapshot?: Record<string, unknown> | null;
  resultJson?: Record<string, unknown> | null;
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isEnvironmentProviderWaitCause(value: unknown): value is EnvironmentProviderWaitCause {
  return value === "provider_unavailable" || value === "capacity_wait";
}

export function environmentProviderWaitPolicy(cause?: EnvironmentProviderWaitCause | string | null): EnvironmentProviderWaitPolicy {
  return ENVIRONMENT_PROVIDER_WAIT_POLICIES[isEnvironmentProviderWaitCause(cause) ? cause : "provider_unavailable"];
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function readEnvironmentProviderWait(contextSnapshot: unknown): EnvironmentProviderWait | null {
  const wait = record(record(contextSnapshot)[ENVIRONMENT_PROVIDER_WAIT_KEY]);
  const { environmentId, environmentName, waitingSince, cause, waitReason, causeStartAttempt } = wait;
  if (typeof environmentId !== "string" || !UUID.test(environmentId)) return null;
  if (typeof waitingSince !== "string" || !Number.isFinite(Date.parse(waitingSince))) return null;
  const resolvedCause = isEnvironmentProviderWaitCause(cause) && cause !== "provider_unavailable" ? cause : undefined;
  const resolvedReason = isEnvironmentCapacityWaitReason(waitReason) ? waitReason : undefined;
  const resolvedStartAttempt = nonNegativeInt(causeStartAttempt);
  return {
    environmentId,
    environmentName: typeof environmentName === "string" && environmentName.trim() ? environmentName : null,
    waitingSince,
    ...(resolvedCause ? { cause: resolvedCause } : {}),
    ...(resolvedReason ? { waitReason: resolvedReason } : {}),
    ...(resolvedStartAttempt !== undefined ? { causeStartAttempt: resolvedStartAttempt } : {}),
  };
}

function failedEnvironment(run: WaitRun): {
  environmentId: string;
  environmentName: string | null;
  cause: EnvironmentProviderWaitCause;
  waitReason?: string;
} | null {
  const provider = record(record(run.resultJson).environmentProvider);
  if (typeof provider.environmentId !== "string" || !UUID.test(provider.environmentId)) return null;
  const cause: EnvironmentProviderWaitCause = isEnvironmentProviderWaitCause(provider.waitCause)
    ? provider.waitCause
    : "provider_unavailable";
  const waitReason = cause === "capacity_wait" && isEnvironmentCapacityWaitReason(provider.waitReason)
    ? provider.waitReason
    : undefined;
  return {
    environmentId: provider.environmentId,
    environmentName: typeof provider.environmentName === "string" && provider.environmentName.trim() ? provider.environmentName : null,
    cause,
    ...(waitReason ? { waitReason } : {}),
  };
}

export function environmentProviderWaitEntersImmediately(run: WaitRun): boolean {
  const environment = failedEnvironment(run);
  return environment !== null && environmentProviderWaitPolicy(environment.cause).enterImmediately;
}

export function environmentProviderWaitFor(run: WaitRun, now: Date): EnvironmentProviderWait | null {
  const environment = failedEnvironment(run);
  if (!environment) return null;
  const inWaitLane = run.scheduledRetryReason === ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON;
  const saved = inWaitLane ? readEnvironmentProviderWait(run.contextSnapshot) : null;
  const consumed = inWaitLane ? run.scheduledRetryAttempt ?? 0 : 0;
  const sameEnvironmentAndCause = saved !== null
    && saved.environmentId === environment.environmentId
    && (saved.cause ?? "provider_unavailable") === environment.cause;
  const waitingSince = sameEnvironmentAndCause ? saved.waitingSince : now.toISOString();
  const causeStartAttempt = sameEnvironmentAndCause
    ? saved.causeStartAttempt
    : consumed > 0
      ? consumed
      : undefined;
  return {
    environmentId: environment.environmentId,
    environmentName: environment.environmentName,
    waitingSince,
    ...(environment.cause !== "provider_unavailable" ? { cause: environment.cause } : {}),
    ...(environment.waitReason ? { waitReason: environment.waitReason } : {}),
    ...(causeStartAttempt !== undefined ? { causeStartAttempt } : {}),
  };
}

export function environmentProviderWaitRetry(run: WaitRun, now: Date) {
  const wait = environmentProviderWaitFor(run, now);
  if (!wait) return null;
  const policy = environmentProviderWaitPolicy(wait.cause);
  const consumed = run.scheduledRetryReason === ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON ? run.scheduledRetryAttempt ?? 0 : 0;
  const causeStartAttempt = wait.causeStartAttempt ?? 0;
  const causeConsumed = Math.max(0, consumed - causeStartAttempt);
  const delays = policy.delaysMs;
  const baseDelayMs = delays[Math.min(causeConsumed, delays.length - 1)]!;
  const unboundedMaxAttempts = consumed + 1;
  const policyMaxAttempts = policy.maxAttempts === null ? unboundedMaxAttempts : causeStartAttempt + policy.maxAttempts;
  if (policy.ceilingMs === null) {
    return {
      retryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      wakeReason: ENVIRONMENT_PROVIDER_WAIT.wakeReason,
      maxAttempts: policyMaxAttempts,
      delayMs: baseDelayMs,
    };
  }
  const remainingMs = Date.parse(wait.waitingSince) + policy.ceilingMs - now.getTime();
  const delayMs = Math.min(baseDelayMs, Math.max(0, remainingMs));
  return {
    retryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
    wakeReason: ENVIRONMENT_PROVIDER_WAIT.wakeReason,
    maxAttempts: remainingMs > 0 ? policyMaxAttempts : consumed,
    delayMs,
  };
}

/**
 * True when an `environment_provider_unavailable` run has spent its provider-wait
 * budget; false while the wait lane still has time/attempts left; null when the
 * run does not carry provider-wait metadata and should fall back to standard
 * retry-budget accounting.
 */
export function environmentProviderWaitBudgetSpent(run: WaitRun, now: Date): boolean | null {
  if (run.errorCode !== ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE) return null;
  const retry = environmentProviderWaitRetry(run, now);
  if (!retry) return null;
  const consumed = run.scheduledRetryReason === ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON ? run.scheduledRetryAttempt ?? 0 : 0;
  return consumed >= retry.maxAttempts;
}

export function environmentProviderWaitMessage(
  environmentName: string | null,
  details?: { cause?: EnvironmentProviderWaitCause | string | null; waitReason?: string | null } | null,
): string {
  const trimmed = environmentName?.trim();
  if (details?.cause === "capacity_wait") {
    const target = trimmed ? `"${trimmed}"` : "sandbox capacity";
    const reason = isEnvironmentCapacityWaitReason(details.waitReason) ? ` (${details.waitReason})` : "";
    return `Waiting for ${target}${reason}. Paperclip continues this task automatically.`;
  }
  const name = trimmed ? `"${trimmed}"` : "the sandbox provider";
  return `Waiting for ${name} to come back. Paperclip continues this task automatically when it does.`;
}

/**
 * Count, log, and emit a run timeline event when an `environment_provider_unavailable`
 * setup failure enters or exhausts the `environment_provider_wait` lane.
 */
export async function recordEnvironmentProviderWaitSettlement<
  TRun extends { id: string; errorCode?: string | null },
>(input: {
  run: TRun;
  issueId: string | null;
  providerError: EnvironmentProviderUnavailableError | null;
  retry: {
    outcome: string;
    reusedExisting?: boolean;
    run?: {
      id?: string;
      scheduledRetryReason?: string | null;
      scheduledRetryAttempt?: number | null;
      scheduledRetryAt?: Date | null;
    };
  } | null | undefined;
  logger: { warn: (obj: Record<string, unknown>, msg: string) => void };
  appendRunEvent: (
    run: TRun,
    event: {
      eventType: string;
      stream?: "stderr" | "stdout" | "system";
      level?: "error" | "info" | "warn";
      message?: string;
      payload?: Record<string, unknown>;
    },
  ) => Promise<unknown>;
}): Promise<void> {
  const { run, issueId, providerError, retry, logger, appendRunEvent } = input;
  if (!providerError || run.errorCode !== ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE) return;
  const isRequeuedWait = retry?.outcome === "scheduled"
    && retry.reusedExisting !== true
    && retry.run?.scheduledRetryReason === ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON;
  const isExhausted = retry?.outcome === "retry_exhausted";
  if (!isRequeuedWait && !isExhausted) return;

  const outcome = isRequeuedWait ? "requeued" : "exhausted";
  const cause = providerError.waitCause;
  const reason = environmentProviderWaitReason({
    httpStatus: providerError.httpStatus,
    errorCode: providerError.errorCode,
    waitReason: providerError.waitReason,
    cause,
  });
  recordEnvironmentProviderWait(outcome, reason);

  const payload: Record<string, unknown> = {
    event: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
    outcome,
    cause,
    reason,
    ...(isRequeuedWait ? {
      retryRunId: retry.run?.id ?? null,
      retryReason: retry.run?.scheduledRetryReason ?? null,
      attempt: retry.run?.scheduledRetryAttempt ?? null,
      scheduledRetryAt: retry.run?.scheduledRetryAt?.toISOString() ?? null,
    } : {}),
  };

  logger.warn(
    {
      ...payload,
      runId: run.id,
      ...(issueId ? { issueId } : {}),
      environmentId: providerError.environmentId,
      environmentName: providerError.environmentName,
    },
    outcome === "requeued"
      ? cause === "capacity_wait"
        ? "environment_provider_wait: re-queued run while waiting for environment capacity"
        : "environment_provider_wait: re-queued run after environment provider failure"
      : "environment_provider_wait: provider wait exhausted",
  );

  const eventMessage = outcome === "requeued"
    ? environmentProviderWaitMessage(providerError.environmentName, { cause, waitReason: providerError.waitReason })
    : `Environment provider wait exhausted (${cause}: ${reason})`;

  await appendRunEvent(run, {
    eventType: "lifecycle",
    stream: "system",
    level: outcome === "requeued" ? "info" : "warn",
    message: eventMessage,
    payload,
  }).catch(() => undefined);
}
