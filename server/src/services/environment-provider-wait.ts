import type { SandboxNotReadyReason } from "@paperclipai/plugin-sdk";
import {
  ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE,
  formatSandboxNotReadyCause,
  isSandboxNotReadyReason,
  type EnvironmentProviderUnavailableError,
} from "./environment-provider-unavailable-error.js";
import {
  environmentProviderWaitReason,
  recordEnvironmentProviderWait,
} from "./environment-provider-wait-metrics.js";

export const ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON = "environment_provider_wait";

export type EnvironmentProviderWaitCause = "provider_unavailable" | "sandbox_not_ready";

export interface EnvironmentProviderWaitPolicy {
  /** Backoff schedule between wait-lane attempts; the last entry repeats. */
  readonly delaysMs: readonly number[];
  /** Total wall-clock ceiling from `waitingSince`, or null for no ceiling. */
  readonly ceilingMs: number | null;
  /** Maximum attempts in the wait lane, or null for no attempt limit. */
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
 * Existing provider refusals keep the 30 min bound after fast retries;
 * Kubernetes Sandbox-not-Ready waits enter immediately with a ~1 h bound and
 * exponential backoff up to 15 min. Future wait causes add a row here.
 */
export const ENVIRONMENT_PROVIDER_WAIT_POLICIES: Record<EnvironmentProviderWaitCause, EnvironmentProviderWaitPolicy> = {
  provider_unavailable: {
    delaysMs: [60_000, 2 * 60_000, 5 * 60_000],
    ceilingMs: 30 * 60_000,
    maxAttempts: 12,
    enterImmediately: false,
  },
  sandbox_not_ready: {
    delaysMs: [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000],
    ceilingMs: 60 * 60_000,
    maxAttempts: 12,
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
  notReadyReason?: SandboxNotReadyReason;
  notReadyDetail?: string;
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

function isWaitCause(value: unknown): value is EnvironmentProviderWaitCause {
  return value === "provider_unavailable" || value === "sandbox_not_ready";
}

export function environmentProviderWaitPolicy(cause?: EnvironmentProviderWaitCause | null): EnvironmentProviderWaitPolicy {
  return ENVIRONMENT_PROVIDER_WAIT_POLICIES[cause && isWaitCause(cause) ? cause : "provider_unavailable"];
}

export function readEnvironmentProviderWait(contextSnapshot: unknown): EnvironmentProviderWait | null {
  const wait = record(record(contextSnapshot)[ENVIRONMENT_PROVIDER_WAIT_KEY]);
  const { environmentId, environmentName, waitingSince, cause, notReadyReason, notReadyDetail } = wait;
  if (typeof environmentId !== "string" || !UUID.test(environmentId)) return null;
  if (typeof waitingSince !== "string" || !Number.isFinite(Date.parse(waitingSince))) return null;
  const resolvedCause = isWaitCause(cause) && cause !== "provider_unavailable" ? cause : undefined;
  const resolvedNotReadyReason = isSandboxNotReadyReason(notReadyReason) ? notReadyReason : undefined;
  const resolvedNotReadyDetail = resolvedNotReadyReason && typeof notReadyDetail === "string" && notReadyDetail.trim()
    ? notReadyDetail.trim()
    : undefined;
  return {
    environmentId,
    environmentName: typeof environmentName === "string" && environmentName.trim() ? environmentName : null,
    waitingSince,
    ...(resolvedCause ? { cause: resolvedCause } : {}),
    ...(resolvedNotReadyReason ? { notReadyReason: resolvedNotReadyReason } : {}),
    ...(resolvedNotReadyDetail ? { notReadyDetail: resolvedNotReadyDetail } : {}),
  };
}

function failedEnvironment(run: WaitRun): {
  environmentId: string;
  environmentName: string | null;
  cause?: EnvironmentProviderWaitCause;
  notReadyReason?: SandboxNotReadyReason;
  notReadyDetail?: string;
} | null {
  const provider = record(record(run.resultJson).environmentProvider);
  if (typeof provider.environmentId !== "string" || !UUID.test(provider.environmentId)) return null;
  const notReadyReason = isSandboxNotReadyReason(provider.notReadyReason) ? provider.notReadyReason : undefined;
  const waitCause = isWaitCause(provider.waitCause)
    ? provider.waitCause
    : notReadyReason ? "sandbox_not_ready" : undefined;
  const resolvedCause = waitCause && waitCause !== "provider_unavailable" ? waitCause : undefined;
  const notReadyDetail = notReadyReason && typeof provider.notReadyDetail === "string" && provider.notReadyDetail.trim()
    ? provider.notReadyDetail.trim()
    : undefined;
  return {
    environmentId: provider.environmentId,
    environmentName: typeof provider.environmentName === "string" && provider.environmentName.trim() ? provider.environmentName : null,
    ...(resolvedCause ? { cause: resolvedCause } : {}),
    ...(notReadyReason ? { notReadyReason } : {}),
    ...(notReadyDetail ? { notReadyDetail } : {}),
  };
}

export function environmentProviderWaitCause(run: WaitRun): EnvironmentProviderWaitCause {
  const environment = failedEnvironment(run);
  if (environment?.cause) return environment.cause;
  const saved = run.scheduledRetryReason === ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON
    ? readEnvironmentProviderWait(run.contextSnapshot) : null;
  return saved?.cause ?? "provider_unavailable";
}

export function environmentProviderWaitEntersImmediately(run: WaitRun): boolean {
  return environmentProviderWaitPolicy(environmentProviderWaitCause(run)).enterImmediately;
}

export function environmentProviderWaitFor(run: WaitRun, now: Date): EnvironmentProviderWait | null {
  const environment = failedEnvironment(run);
  if (!environment) return null;
  const saved = run.scheduledRetryReason === ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON
    ? readEnvironmentProviderWait(run.contextSnapshot) : null;
  const waitingSince = saved && saved.environmentId === environment.environmentId ? saved.waitingSince : now.toISOString();
  return { ...environment, waitingSince };
}

export function environmentProviderWaitRetry(run: WaitRun, now: Date) {
  const wait = environmentProviderWaitFor(run, now);
  if (!wait) return null;
  const policy = environmentProviderWaitPolicy(wait.cause);
  const consumed = run.scheduledRetryReason === ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON ? run.scheduledRetryAttempt ?? 0 : 0;
  const remainingMs = policy.ceilingMs === null
    ? Number.POSITIVE_INFINITY
    : Date.parse(wait.waitingSince) + policy.ceilingMs - now.getTime();
  const delays = policy.delaysMs;
  const baseDelayMs = delays[Math.min(consumed, delays.length - 1)]!;
  const delayMs = policy.ceilingMs === null
    ? baseDelayMs
    : Math.min(baseDelayMs, Math.max(0, remainingMs));
  const maxAttempts = remainingMs > 0
    ? (policy.maxAttempts ?? consumed + 1)
    : consumed;
  return {
    retryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
    wakeReason: ENVIRONMENT_PROVIDER_WAIT.wakeReason,
    maxAttempts,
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
  notReady?: { notReadyReason?: string | null; notReadyDetail?: string | null } | null,
): string {
  const name = environmentName?.trim() ? `"${environmentName.trim()}"` : "the sandbox provider";
  if (notReady?.notReadyReason && isSandboxNotReadyReason(notReady.notReadyReason)) {
    const cause = formatSandboxNotReadyCause(notReady.notReadyReason, notReady.notReadyDetail);
    return `Waiting for ${name} sandbox to become Ready (${cause}). Paperclip continues this task automatically when it does.`;
  }
  return `Waiting for ${name} to come back. Paperclip continues this task automatically when it does.`;
}

/**
 * Record metrics, structured log line, and run-timeline event for an
 * `environment_provider_unavailable` setup failure after retry scheduling.
 */
export async function recordEnvironmentProviderWaitSettlement<
  TRun extends { id: string; errorCode?: string | null },
>(input: {
  run: TRun;
  issueId: string | null;
  providerError: EnvironmentProviderUnavailableError | null;
  retry: {
    outcome: string;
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
  if (retry?.outcome !== "scheduled" && retry?.outcome !== "retry_exhausted") return;

  const outcome = retry.outcome === "scheduled" ? "requeued" : "exhausted";
  const reason = environmentProviderWaitReason({
    httpStatus: providerError.httpStatus,
    errorCode: providerError.errorCode,
    notReadyReason: providerError.notReadyReason,
  });
  recordEnvironmentProviderWait(outcome, reason);

  const notReadyCause = providerError.notReadyReason
    ? formatSandboxNotReadyCause(providerError.notReadyReason, providerError.notReadyDetail)
    : null;
  const payload: Record<string, unknown> = {
    event: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
    outcome,
    reason,
    ...(providerError.notReadyDetail ? { detail: providerError.notReadyDetail } : {}),
    ...(retry.outcome === "scheduled" ? {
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
      ? "environment_provider_wait: re-queued run after environment provider failure"
      : "environment_provider_wait: provider wait exhausted",
  );

  const eventMessage = outcome === "requeued"
    ? notReadyCause
      ? `Sandbox did not become Ready (${notReadyCause}); re-queued in ${ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON}`
      : `Environment provider unavailable (${reason}); re-queued for retry`
    : notReadyCause
      ? `Sandbox did not become Ready for 1 h: ${notReadyCause}; wait exhausted`
      : `Environment provider wait exhausted (${reason})`;

  await appendRunEvent(run, {
    eventType: "lifecycle",
    stream: "system",
    level: outcome === "requeued" ? "info" : "warn",
    message: eventMessage,
    payload,
  }).catch(() => undefined);
}
