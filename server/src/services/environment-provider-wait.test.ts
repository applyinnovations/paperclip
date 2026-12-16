import { describe, expect, it, vi } from "vitest";
import { EnvironmentProviderUnavailableError } from "./environment-provider-unavailable-error.js";
import {
  environmentProviderWaitCounts,
  resetEnvironmentProviderWaitCounts,
} from "./environment-provider-wait-metrics.js";
import {
  ENVIRONMENT_PROVIDER_WAIT,
  ENVIRONMENT_PROVIDER_WAIT_KEY,
  ENVIRONMENT_PROVIDER_WAIT_POLICIES,
  ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
  environmentProviderWaitBudgetSpent,
  environmentProviderWaitEntersImmediately,
  environmentProviderWaitFor,
  environmentProviderWaitMessage,
  environmentProviderWaitPolicy,
  environmentProviderWaitRetry,
  recordEnvironmentProviderWaitSettlement,
} from "./environment-provider-wait.js";

const environmentId = "6f1c1e8a-3f5b-4b55-9a2e-6f0f6b1b8f11";
const now = new Date("2026-11-17T19:45:00.000Z");
const failed = { errorCode: "environment_provider_unavailable",
  resultJson: { environmentProvider: { environmentId, environmentName: "Daytona" } } };

function waiting(attempt: number, waitedMs: number) {
  return { ...failed, scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON, scheduledRetryAttempt: attempt,
    contextSnapshot: { [ENVIRONMENT_PROVIDER_WAIT_KEY]: { environmentId, environmentName: "Daytona",
      waitingSince: new Date(now.getTime() - waitedMs).toISOString() } } };
}

describe("environment provider outage wait", () => {
  it("starts the wait when the fast retries are spent", () => {
    expect(environmentProviderWaitFor({ ...failed, scheduledRetryReason: "transient_failure", scheduledRetryAttempt: 2 }, now))
      .toEqual({ environmentId, environmentName: "Daytona", waitingSince: now.toISOString() });
    expect(environmentProviderWaitRetry(failed, now)).toEqual({ retryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      wakeReason: "transient_failure_retry", maxAttempts: ENVIRONMENT_PROVIDER_WAIT.maxAttempts, delayMs: 60_000 });
  });

  it("backs off from one minute to two and then five, keeping the original start", () => {
    expect(environmentProviderWaitRetry(waiting(1, 60_000), now)?.delayMs).toBe(2 * 60_000);
    expect(environmentProviderWaitRetry(waiting(2, 3 * 60_000), now)?.delayMs).toBe(5 * 60_000);
    expect(environmentProviderWaitRetry(waiting(5, 18 * 60_000), now)?.delayMs).toBe(5 * 60_000);
    expect(environmentProviderWaitFor(waiting(3, 8 * 60_000), now)?.waitingSince)
      .toBe(new Date(now.getTime() - 8 * 60_000).toISOString());
  });

  it("never waits past the ceiling and stops at it", () => {
    expect(environmentProviderWaitRetry(waiting(6, 28 * 60_000), now)).toMatchObject({ delayMs: 2 * 60_000,
      maxAttempts: ENVIRONMENT_PROVIDER_WAIT.maxAttempts });
    expect(environmentProviderWaitRetry(waiting(7, ENVIRONMENT_PROVIDER_WAIT.ceilingMs), now)).toMatchObject({ maxAttempts: 7 });
  });

  it("needs the failed environment and names it in the wait", () => {
    expect(environmentProviderWaitRetry({ errorCode: "environment_provider_unavailable", resultJson: {} }, now)).toBeNull();
    expect(environmentProviderWaitMessage("Daytona"))
      .toBe("Waiting for \"Daytona\" to come back. Paperclip continues this task automatically when it does.");
    expect(environmentProviderWaitMessage(null)).toContain("the sandbox provider");
  });

  it("defines per-cause policy with immediate fast-backoff unbounded capacity waits", () => {
    expect(ENVIRONMENT_PROVIDER_WAIT_POLICIES.provider_unavailable).toEqual({
      delaysMs: [60_000, 2 * 60_000, 5 * 60_000],
      ceilingMs: 30 * 60_000,
      maxAttempts: 12,
      enterImmediately: false,
    });
    expect(ENVIRONMENT_PROVIDER_WAIT_POLICIES.capacity_wait).toEqual({
      delaysMs: [15_000, 30_000, 60_000],
      ceilingMs: null,
      maxAttempts: null,
      enterImmediately: true,
    });
    expect(environmentProviderWaitPolicy("capacity_wait")).toBe(ENVIRONMENT_PROVIDER_WAIT_POLICIES.capacity_wait);
    expect(environmentProviderWaitPolicy(null)).toBe(ENVIRONMENT_PROVIDER_WAIT_POLICIES.provider_unavailable);

    const capacityFailed = {
      errorCode: "environment_provider_unavailable",
      resultJson: {
        environmentProvider: {
          environmentId,
          environmentName: "Mac (mac-lanes)",
          waitCause: "capacity_wait",
          waitReason: "cold_start_limit",
        },
      },
    };
    expect(environmentProviderWaitEntersImmediately(capacityFailed)).toBe(true);
    expect(environmentProviderWaitEntersImmediately(failed)).toBe(false);

    expect(environmentProviderWaitFor(capacityFailed, now)).toEqual({
      environmentId,
      environmentName: "Mac (mac-lanes)",
      waitingSince: now.toISOString(),
      cause: "capacity_wait",
      waitReason: "cold_start_limit",
    });
    expect(environmentProviderWaitRetry(capacityFailed, now)).toEqual({
      retryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      wakeReason: "transient_failure_retry",
      maxAttempts: 1,
      delayMs: 15_000,
    });

    const capacityWaiting = (attempt: number, waitedMs: number) => ({
      ...capacityFailed,
      scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      scheduledRetryAttempt: attempt,
      contextSnapshot: {
        [ENVIRONMENT_PROVIDER_WAIT_KEY]: {
          environmentId,
          environmentName: "Mac (mac-lanes)",
          waitingSince: new Date(now.getTime() - waitedMs).toISOString(),
          cause: "capacity_wait",
          waitReason: "cold_start_limit",
        },
      },
    });

    expect(environmentProviderWaitRetry(capacityWaiting(1, 15_000), now)).toMatchObject({ delayMs: 30_000, maxAttempts: 2 });
    expect(environmentProviderWaitRetry(capacityWaiting(2, 45_000), now)).toMatchObject({ delayMs: 60_000, maxAttempts: 3 });
    // Past the default 30 min ceiling (e.g., 3 hours and 40 attempts): still re-queues at <= 1 min backoff.
    expect(environmentProviderWaitRetry(capacityWaiting(40, 3 * 60 * 60_000), now)).toMatchObject({
      delayMs: 60_000,
      maxAttempts: 41,
    });
    expect(environmentProviderWaitBudgetSpent(capacityWaiting(40, 3 * 60 * 60_000), now)).toBe(false);
    // Existing provider_unavailable cause still exhausts at the 30 min ceiling.
    expect(environmentProviderWaitBudgetSpent(waiting(7, ENVIRONMENT_PROVIDER_WAIT.ceilingMs), now)).toBe(true);
  });

  it("resets to bounded outage policy when a capacity wait switches to a provider refusal", () => {
    const switchedToOutage = {
      ...failed,
      scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      scheduledRetryAttempt: 20,
      contextSnapshot: {
        [ENVIRONMENT_PROVIDER_WAIT_KEY]: {
          environmentId,
          environmentName: "Daytona",
          waitingSince: new Date(now.getTime() - 45 * 60_000).toISOString(),
          cause: "capacity_wait",
          waitReason: "cold_start_limit",
        },
      },
    };
    const nextWait = environmentProviderWaitFor(switchedToOutage, now);
    expect(nextWait).toEqual({
      environmentId,
      environmentName: "Daytona",
      waitingSince: now.toISOString(),
      causeStartAttempt: 20,
    });
    expect(environmentProviderWaitRetry(switchedToOutage, now)).toEqual({
      retryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      wakeReason: "transient_failure_retry",
      maxAttempts: 32,
      delayMs: 60_000,
    });
    // Exhausts normally once 30 min elapses under provider_unavailable.
    const exhaustedOutage = {
      ...failed,
      scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      scheduledRetryAttempt: 25,
      contextSnapshot: {
        [ENVIRONMENT_PROVIDER_WAIT_KEY]: {
          environmentId,
          environmentName: "Daytona",
          waitingSince: new Date(now.getTime() - 30 * 60_000).toISOString(),
          causeStartAttempt: 20,
        },
      },
    };
    expect(environmentProviderWaitBudgetSpent(exhaustedOutage, now)).toBe(true);
  });

  it("formats visible capacity-wait messages and counts/logs settlement with cause and reason", async () => {
    expect(environmentProviderWaitMessage("Mac (mac-lanes)", { cause: "capacity_wait", waitReason: "cold_start_limit" }))
      .toBe('Waiting for "Mac (mac-lanes)" (cold_start_limit). Paperclip continues this task automatically.');
    expect(environmentProviderWaitMessage(null, { cause: "capacity_wait", waitReason: "lanes" }))
      .toBe("Waiting for sandbox capacity (lanes). Paperclip continues this task automatically.");

    resetEnvironmentProviderWaitCounts();
    const warn = vi.fn();
    const appendRunEvent = vi.fn(async () => undefined);
    const providerError = new EnvironmentProviderUnavailableError({
      environmentId,
      environmentName: "Mac (mac-lanes)",
      driver: "mac-lanes",
      evidence: { capacityWait: true, waitReason: "cold_start_limit" },
      cause: null,
    });
    await recordEnvironmentProviderWaitSettlement({
      run: { id: "run-1", errorCode: "environment_provider_unavailable" },
      issueId: "issue-1",
      providerError,
      retry: {
        outcome: "scheduled",
        reusedExisting: false,
        run: {
          id: "run-2",
          scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
          scheduledRetryAttempt: 1,
          scheduledRetryAt: new Date(now.getTime() + 15_000),
        },
      },
      logger: { warn },
      appendRunEvent,
    });
    // Reused retry does not double-count.
    await recordEnvironmentProviderWaitSettlement({
      run: { id: "run-1", errorCode: "environment_provider_unavailable" },
      issueId: "issue-1",
      providerError,
      retry: {
        outcome: "scheduled",
        reusedExisting: true,
        run: {
          id: "run-2",
          scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
          scheduledRetryAttempt: 1,
        },
      },
      logger: { warn },
      appendRunEvent,
    });

    expect(environmentProviderWaitCounts()).toEqual([
      { outcome: "requeued", reason: "cold_start_limit", count: 1 },
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
        outcome: "requeued",
        cause: "capacity_wait",
        reason: "cold_start_limit",
        runId: "run-1",
        issueId: "issue-1",
        environmentName: "Mac (mac-lanes)",
      }),
      expect.stringContaining("capacity"),
    );
    expect(appendRunEvent).toHaveBeenCalledTimes(1);
    expect(appendRunEvent).toHaveBeenCalledWith(
      expect.objectContaining({ id: "run-1" }),
      expect.objectContaining({
        eventType: "lifecycle",
        message: 'Waiting for "Mac (mac-lanes)" (cold_start_limit). Paperclip continues this task automatically.',
        payload: expect.objectContaining({ cause: "capacity_wait", reason: "cold_start_limit" }),
      }),
    );
    resetEnvironmentProviderWaitCounts();
  });
});
