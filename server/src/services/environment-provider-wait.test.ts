import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../middleware/logger.js";
import { isResolvedInteractionContinuationWakeContext } from "../modules/run-dispatch/index.js";
import { executionFailureRetryCount } from "./execution-recovery-attempt.js";
import { EnvironmentProviderUnavailableError } from "./environment-provider-unavailable-error.js";
import {
  ENVIRONMENT_PROVIDER_UNAVAILABLE_RETRY,
  environmentProviderWaitBudgetSpent,
  isEnvironmentProviderWaitForInteraction,
  settleEnvironmentProviderWait,
  withEnvironmentProviderWaitRetry,
} from "./environment-provider-wait.js";
import { environmentProviderWaitCounts, resetEnvironmentProviderWaitCounts } from "./environment-provider-wait-metrics.js";

const refused = "environment_provider_unavailable";

describe("environment provider wait lane policy", () => {
  it("sizes the lane for a short provider outage: 10 waits, 30 s apart", () => {
    expect(ENVIRONMENT_PROVIDER_UNAVAILABLE_RETRY).toEqual({ retryReason: "environment_provider_wait",
      wakeReason: "environment_provider_retry", maxAttempts: 10, delayMs: 30_000 });
  });

  it("puts a provider refusal without an explicit lane on the wait lane", () => {
    expect(withEnvironmentProviderWaitRetry({ errorCode: refused }, undefined)).toEqual(ENVIRONMENT_PROVIDER_UNAVAILABLE_RETRY);
    const opts: { retryReason?: string; now: Date } = { now: new Date(0) };
    expect(withEnvironmentProviderWaitRetry({ errorCode: refused }, opts))
      .toEqual({ ...ENVIRONMENT_PROVIDER_UNAVAILABLE_RETRY, now: new Date(0) });
  });

  it("keeps an explicit lane and any other failure's options", () => {
    const explicit = { retryReason: "transient_failure" };
    expect(withEnvironmentProviderWaitRetry({ errorCode: refused }, explicit)).toBe(explicit);
    expect(withEnvironmentProviderWaitRetry({ errorCode: "codex_transient_upstream" }, undefined)).toBeUndefined();
  });

  it.each([
    { errorCode: "codex_transient_upstream", attempt: 10, spent: null },
    { errorCode: refused, attempt: 0, spent: false },
    { errorCode: refused, attempt: 9, spent: false },
    { errorCode: refused, attempt: 10, spent: true },
  ])("counts the lane, not failures, for $errorCode after $attempt waits", ({ errorCode, attempt, spent }) => {
    expect(environmentProviderWaitBudgetSpent({ errorCode, scheduledRetryReason: "environment_provider_wait",
      scheduledRetryAttempt: attempt,
      contextSnapshot: { executionRetryAccounting: { version: 1, failureRetries: 2, maxTurnContinuations: 0 } } })).toBe(spent);
  });

  it("never spends or erases failure retries", () => {
    expect(executionFailureRetryCount({ scheduledRetryReason: "environment_provider_wait", scheduledRetryAttempt: 20,
      contextSnapshot: { executionRetryAccounting: { version: 1, failureRetries: 2, maxTurnContinuations: 1 } } })).toBe(2);
  });

  it("carries only an accepted interaction through the wait", () => {
    const interaction = { interactionId: "interaction-1", interactionStatus: "answered", mutation: "interaction" };
    // A wait's successor is still the interaction's continuation.
    expect(isResolvedInteractionContinuationWakeContext({ ...interaction, wakeReason: "environment_provider_retry",
      retryReason: "environment_provider_wait" })).toBe(true);
    expect(isEnvironmentProviderWaitForInteraction("environment_provider_wait", { ...interaction, wakeReason: "issue_commented" })).toBe(true);
    expect(isEnvironmentProviderWaitForInteraction("environment_provider_wait", { wakeReason: "timer" })).toBe(false);
    expect(isEnvironmentProviderWaitForInteraction("transient_failure", { ...interaction, wakeReason: "issue_commented" })).toBe(false);
  });
});

describe("settleEnvironmentProviderWait", () => {
  const run = { id: "run-1", companyId: "company-1", agentId: "agent-1", errorCode: refused };
  // The kubernetes Service refused the connection, as recorded on run 5b4d9b40.
  const unavailable = new EnvironmentProviderUnavailableError({ environmentName: "Kubernetes Sandbox", driver: "kubernetes",
    evidence: { errorCode: "ECONNREFUSED" }, cause: new Error("connect ECONNREFUSED 10.96.0.1:443") });

  beforeEach(() => resetEnvironmentProviderWaitCounts());
  afterEach(() => vi.restoreAllMocks());

  it("reports a scheduled wait as a warning, on /metrics and on the run timeline", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const appendRunEvent = vi.fn(async () => undefined);
    const dueAt = new Date("2026-12-01T12:40:45.000Z");
    await expect(settleEnvironmentProviderWait({ run, unavailable, appendRunEvent,
      retry: { outcome: "scheduled", attempt: 3, maxAttempts: 10, dueAt } })).resolves.toBe(true);
    const fields = { event: "environment_provider_wait", runId: "run-1", companyId: "company-1", agentId: "agent-1",
      provider: "kubernetes", httpStatus: null, providerCode: "ECONNREFUSED", retryScheduled: true, attempt: 3, maxAttempts: 10,
      retryAt: dueAt.toISOString() };
    expect(warn).toHaveBeenCalledWith(fields, "environment provider unavailable; run re-queued");
    expect(appendRunEvent).toHaveBeenCalledWith(run, { eventType: "lifecycle", stream: "system", level: "warn",
      message: "The environment provider was unavailable (ECONNREFUSED) before any agent work started. Retrying automatically (attempt 3 of 10).",
      payload: fields });
    expect(environmentProviderWaitCounts()).toEqual([{ outcome: "requeued", reason: "ECONNREFUSED", count: 1 }]);
  });

  it.each([
    { label: "exhausted", retry: { outcome: "retry_exhausted", attempt: 11, maxAttempts: 10 } },
    { label: "unscheduled", retry: undefined },
  ])("reports an $label wait as an error and lets the agent fail", async ({ retry }) => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const appendRunEvent = vi.fn(async () => { throw new Error("event store down"); });
    await expect(settleEnvironmentProviderWait({ run, unavailable, appendRunEvent, retry })).resolves.toBe(false);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ retryScheduled: false, attempt: null, maxAttempts: 10 }),
      "environment provider unavailable; run not re-queued");
    expect(appendRunEvent).toHaveBeenCalledWith(run, expect.objectContaining({ level: "error",
      message: expect.stringContaining("no automatic retry is left") }));
    expect(environmentProviderWaitCounts()).toEqual([{ outcome: "exhausted", reason: "ECONNREFUSED", count: 1 }]);
  });

  it("leaves every other setup failure alone", async () => {
    const appendRunEvent = vi.fn(async () => undefined);
    await expect(settleEnvironmentProviderWait({ run: { ...run, errorCode: "setup_failed" }, unavailable, appendRunEvent,
      retry: { outcome: "scheduled" } })).resolves.toBe(false);
    await expect(settleEnvironmentProviderWait({ run, unavailable: null, appendRunEvent,
      retry: { outcome: "scheduled" } })).resolves.toBe(false);
    expect(appendRunEvent).not.toHaveBeenCalled();
    expect(environmentProviderWaitCounts()).toEqual([]);
  });
});
