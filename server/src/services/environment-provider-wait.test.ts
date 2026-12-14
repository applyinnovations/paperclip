import { describe, expect, it } from "vitest";
import {
  ENVIRONMENT_PROVIDER_WAIT,
  ENVIRONMENT_PROVIDER_WAIT_KEY,
  ENVIRONMENT_PROVIDER_WAIT_POLICIES,
  ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
  environmentProviderWaitBudgetSpent,
  environmentProviderWaitEntersImmediately,
  environmentProviderWaitFor,
  environmentProviderWaitMessage,
  environmentProviderWaitRetry,
} from "./environment-provider-wait.js";
import { buildStrandedRecoveryEscalationNotice } from "./recovery/stranded-notice.js";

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

  it("gives sandbox_not_ready an immediate ~1 h policy with backoff up to 15 min in the same table", () => {
    const notReadyFailed = {
      errorCode: "environment_provider_unavailable",
      resultJson: {
        environmentProvider: {
          environmentId,
          environmentName: "Kubernetes Sandbox",
          waitCause: "sandbox_not_ready",
          notReadyReason: "crash_loop",
          notReadyDetail: "seed-nix CrashLoopBackOff",
        },
      },
    };
    const notReadyWaiting = (attempt: number, waitedMs: number) => ({
      ...notReadyFailed,
      scheduledRetryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      scheduledRetryAttempt: attempt,
      contextSnapshot: {
        [ENVIRONMENT_PROVIDER_WAIT_KEY]: {
          environmentId,
          environmentName: "Kubernetes Sandbox",
          waitingSince: new Date(now.getTime() - waitedMs).toISOString(),
          cause: "sandbox_not_ready",
          notReadyReason: "crash_loop",
          notReadyDetail: "seed-nix CrashLoopBackOff",
        },
      },
    });

    expect(environmentProviderWaitEntersImmediately(failed)).toBe(false);
    expect(environmentProviderWaitEntersImmediately(notReadyFailed)).toBe(true);
    expect(ENVIRONMENT_PROVIDER_WAIT_POLICIES.sandbox_not_ready.ceilingMs).toBe(60 * 60_000);
    expect(ENVIRONMENT_PROVIDER_WAIT_POLICIES.provider_unavailable.ceilingMs).toBe(30 * 60_000);

    // First failure enters immediately with 1 min delay, then backs off 2m -> 5m -> 10m -> 15m.
    expect(environmentProviderWaitRetry(notReadyFailed, now)).toEqual({
      retryReason: ENVIRONMENT_PROVIDER_WAIT_RETRY_REASON,
      wakeReason: "transient_failure_retry",
      maxAttempts: 12,
      delayMs: 60_000,
    });
    expect(environmentProviderWaitRetry(notReadyWaiting(1, 60_000), now)?.delayMs).toBe(2 * 60_000);
    expect(environmentProviderWaitRetry(notReadyWaiting(2, 3 * 60_000), now)?.delayMs).toBe(5 * 60_000);
    expect(environmentProviderWaitRetry(notReadyWaiting(3, 8 * 60_000), now)?.delayMs).toBe(10 * 60_000);
    expect(environmentProviderWaitRetry(notReadyWaiting(4, 18 * 60_000), now)?.delayMs).toBe(15 * 60_000);
    expect(environmentProviderWaitRetry(notReadyWaiting(5, 33 * 60_000), now)?.delayMs).toBe(15 * 60_000);

    // Clamps to the remaining 1 h window and exhausts once 1 h elapses.
    expect(environmentProviderWaitRetry(notReadyWaiting(5, 55 * 60_000), now)).toMatchObject({
      delayMs: 5 * 60_000,
      maxAttempts: 12,
    });
    expect(environmentProviderWaitBudgetSpent(notReadyWaiting(5, 55 * 60_000), now)).toBe(false);
    expect(environmentProviderWaitRetry(notReadyWaiting(6, 60 * 60_000), now)).toMatchObject({
      delayMs: 0,
      maxAttempts: 6,
    });
    expect(environmentProviderWaitBudgetSpent(notReadyWaiting(6, 60 * 60_000), now)).toBe(true);

    expect(
      environmentProviderWaitMessage("Kubernetes Sandbox", {
        notReadyReason: "crash_loop",
        notReadyDetail: "seed-nix CrashLoopBackOff",
      }),
    ).toBe(
      'Waiting for "Kubernetes Sandbox" sandbox to become Ready (container crash loop: seed-nix CrashLoopBackOff). Paperclip continues this task automatically when it does.',
    );
  });

  it("names the last sandbox-not-ready cause in the stranded escalation notice", () => {
    const notice = buildStrandedRecoveryEscalationNotice({
      recoveryCause: "environment_provider_unavailable",
      recoveryActionId: "action-1",
      recoveryOwner: null,
      sourceRun: {
        id: "run-1",
        status: "failed",
        errorCode: "environment_provider_unavailable",
        sandboxNotReady: {
          reason: "admission_denied",
          detail: "sandbox-memory-limit-contract denied pod",
        },
      },
    });
    expect(notice.presentation.title).toBe("Sandbox did not become Ready");
    expect(notice.body).toContain("Sandbox did not become Ready for 1 h: admission denied: sandbox-memory-limit-contract denied pod");
  });
});
