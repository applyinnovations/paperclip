import { describe, expect, it } from "vitest";
import { SANDBOX_LOST_CODE, SANDBOX_LOST_RETRY, SANDBOX_LOST_WAIT_RETRY_REASON } from "../sandbox-lost.js";
import { failedRunRetryBudgetSpent } from "./retries.js";
import { sandboxLostRetryBudgetSpent, withSandboxLostRetry } from "./sandbox-lost-retry.js";

const spentTransientFailures = { executionRetryAccounting: { version: 1, failureRetries: 2, maxTurnContinuations: 0 } };
const lost = (scheduledRetryAttempt: number) => ({ errorCode: SANDBOX_LOST_CODE, scheduledRetryReason: SANDBOX_LOST_WAIT_RETRY_REASON,
  scheduledRetryAttempt, contextSnapshot: spentTransientFailures });

describe("sandbox loss retry lane selection", () => {
  it("puts a lost sandbox on its own lane when the caller chose none", () => {
    expect(withSandboxLostRetry({ errorCode: SANDBOX_LOST_CODE }, undefined)).toEqual(SANDBOX_LOST_RETRY);
    expect(withSandboxLostRetry({ errorCode: SANDBOX_LOST_CODE }, { now: new Date(0) } as { now?: Date; retryReason?: string }))
      .toMatchObject({ ...SANDBOX_LOST_RETRY, now: new Date(0) });
  });

  it("leaves a caller's chosen lane and other failures alone", () => {
    const chosen = { retryReason: "max_turns_continuation", maxAttempts: 3 };
    expect(withSandboxLostRetry({ errorCode: SANDBOX_LOST_CODE }, chosen)).toBe(chosen);
    expect(withSandboxLostRetry({ errorCode: "adapter_failed" }, undefined)).toBeUndefined();
  });
});

describe("sandbox loss retry budget", () => {
  it("is spent only when its own lane is exhausted, not by spent transient failures", () => {
    expect(sandboxLostRetryBudgetSpent(lost(SANDBOX_LOST_RETRY.maxAttempts - 1))).toBe(false);
    expect(sandboxLostRetryBudgetSpent(lost(SANDBOX_LOST_RETRY.maxAttempts))).toBe(true);
    expect(sandboxLostRetryBudgetSpent({ ...lost(0), errorCode: "adapter_failed" })).toBeNull();
  });

  it("is what the failed-run budget check reports for a lost sandbox", () => {
    expect(failedRunRetryBudgetSpent(lost(SANDBOX_LOST_RETRY.maxAttempts - 1))).toBe(false);
    expect(failedRunRetryBudgetSpent(lost(SANDBOX_LOST_RETRY.maxAttempts))).toBe(true);
    expect(failedRunRetryBudgetSpent({ ...lost(0), errorCode: "adapter_failed" })).toBe(true);
  });
});
