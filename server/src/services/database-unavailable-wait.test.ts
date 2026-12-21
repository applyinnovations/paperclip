import { describe, expect, it } from "vitest";
import {
  classifyDatabaseUnavailableError,
  DATABASE_UNAVAILABLE_CODE,
  DATABASE_UNAVAILABLE_EXHAUSTED_REASON,
  DATABASE_UNAVAILABLE_WAIT,
  DATABASE_UNAVAILABLE_WAIT_KEY,
  DATABASE_UNAVAILABLE_WAIT_RETRY_REASON,
  databaseUnavailableExhaustedEventMessage,
  databaseUnavailableRetryBudgetSpent,
  databaseUnavailableWaitRetry,
  withDatabaseUnavailableWaitRetry,
} from "./database-unavailable-wait.js";
import { ENVIRONMENT_PROVIDER_WAIT } from "./environment-provider-wait.js";
import {
  accountingForScheduledRetry,
  executionFailureRetryCount,
  executionRetryAttemptCount,
} from "./execution-recovery-attempt.js";
import {
  DATABASE_UNAVAILABLE_WAIT_RETRY_REASON as DISPATCH_DATABASE_UNAVAILABLE_WAIT_RETRY_REASON,
  isPreparationWaitRetryReason,
  isResolvedInteractionContinuationWakeContext,
} from "../modules/run-dispatch/index.js";
import { continuesAutomatically, isSystemOwnedFailureCode } from "./continuation-cause.js";
import { failedPreparationOwnsBoundedRetry } from "./failed-preparation-retry.js";
import { legacyExecutionNeedsReconciliation } from "./legacy-execution-recovery.js";

describe("classifyDatabaseUnavailableError", () => {
  it("classifies SQLSTATE 53300 directly, through cause chains, and through AggregateError", () => {
    const direct = Object.assign(new Error('too many connections for role "paperclip"'), { code: "53300" });
    expect(classifyDatabaseUnavailableError(direct)).toEqual({ code: "53300", cause: "connection_limit" });

    const drizzleWrapped = new Error("Failed query: select id from heartbeat_runs", { cause: direct });
    expect(classifyDatabaseUnavailableError(drizzleWrapped)).toEqual({ code: "53300", cause: "connection_limit" });

    const aggregated = new AggregateError([new Error("other error"), direct], "multiple errors");
    expect(classifyDatabaseUnavailableError(aggregated)).toEqual({ code: "53300", cause: "connection_limit" });
  });

  it("classifies SQLSTATE 57P03 directly and through wrapped causes", () => {
    const starting = Object.assign(new Error("the database system is starting up"), { code: "57P03" });
    expect(classifyDatabaseUnavailableError(starting)).toEqual({
      code: "57P03",
      cause: "database_starting_or_shutting_down",
    });

    const wrapped = new Error("Failed query: select 1", { cause: starting });
    expect(classifyDatabaseUnavailableError(wrapped)).toEqual({
      code: "57P03",
      cause: "database_starting_or_shutting_down",
    });
  });

  it("prefers SQLSTATE code over message text on outer wrappers", () => {
    const inner = Object.assign(new Error("cannot connect now"), { code: "57P03" });
    const outer = new Error("too many connections while wrapping query", { cause: inner });
    expect(classifyDatabaseUnavailableError(outer)).toEqual({
      code: "57P03",
      cause: "database_starting_or_shutting_down",
    });
  });

  it("falls back to message text for connection limit and shutdown/startup errors", () => {
    expect(classifyDatabaseUnavailableError(new Error('too many connections for role "paperclip"')))
      .toEqual({ code: null, cause: "connection_limit" });
    expect(classifyDatabaseUnavailableError(new Error("FATAL: sorry, too many clients already")))
      .toEqual({ code: null, cause: "connection_limit" });
    expect(classifyDatabaseUnavailableError(new Error("FATAL: the database system is shutting down")))
      .toEqual({ code: null, cause: "database_starting_or_shutting_down" });
    expect(classifyDatabaseUnavailableError(new Error("FATAL: the database system is starting up")))
      .toEqual({ code: null, cause: "database_starting_or_shutting_down" });
    expect(classifyDatabaseUnavailableError(new Error("FATAL: the database system is in recovery mode")))
      .toEqual({ code: null, cause: "database_starting_or_shutting_down" });
  });

  it("classifies ECONNREFUSED, ETIMEDOUT, and EHOSTUNREACH targeting Postgres port 5432 or configured DB port", () => {
    const refused5432 = Object.assign(new Error("connect ECONNREFUSED 10.98.117.124:5432"), {
      code: "ECONNREFUSED",
      address: "10.98.117.124",
      port: 5432,
    });
    expect(classifyDatabaseUnavailableError(refused5432, { databaseUrl: null }))
      .toEqual({ code: "ECONNREFUSED", cause: "unreachable" });

    const timedOutIpv6 = Object.assign(new Error("connect ETIMEDOUT [::1]:5432"), { code: "ETIMEDOUT" });
    expect(classifyDatabaseUnavailableError(timedOutIpv6, { databaseUrl: null }))
      .toEqual({ code: "ETIMEDOUT", cause: "unreachable" });

    const hostUnreachCustomPort = Object.assign(new Error("connect EHOSTUNREACH 127.0.0.1:54329"), {
      code: "EHOSTUNREACH",
      address: "127.0.0.1",
      port: 54329,
    });
    expect(classifyDatabaseUnavailableError(hostUnreachCustomPort, {
      databaseUrl: "postgres://paperclip:secret@127.0.0.1:54329/paperclip",
    })).toEqual({ code: "EHOSTUNREACH", cause: "unreachable" });

    const aggregateSocket = new AggregateError([
      Object.assign(new Error("connect ECONNREFUSED ::1:5432"), { code: "ECONNREFUSED", address: "::1", port: 5432 }),
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED", address: "127.0.0.1", port: 5432 }),
    ], "connect ECONNREFUSED");
    expect(classifyDatabaseUnavailableError(new Error("Failed query: select 1", { cause: aggregateSocket }), { databaseUrl: null }))
      .toEqual({ code: "ECONNREFUSED", cause: "unreachable" });
  });

  it("does not classify ECONNREFUSED/ETIMEDOUT to non-DB hosts/ports or unrelated DB errors", () => {
    // Non-DB service (e.g. Kubernetes API server on :443 or local HTTP service on :8080)
    const kubeRefused = Object.assign(new Error("connect ECONNREFUSED 10.96.0.1:443"), {
      code: "ECONNREFUSED",
      address: "10.96.0.1",
      port: 443,
    });
    expect(classifyDatabaseUnavailableError(kubeRefused, {
      databaseUrl: "postgres://paperclip:secret@postgres.internal:5432/paperclip",
    })).toBeNull();

    const httpRefused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8080"), {
      code: "ECONNREFUSED",
      address: "127.0.0.1",
      port: 8080,
    });
    expect(classifyDatabaseUnavailableError(httpRefused, { databaseUrl: null })).toBeNull();

    // Explicit non-DB hostname even on 5432 when DATABASE_URL names another host
    const otherHost5432 = Object.assign(new Error("connect ECONNREFUSED other-service.internal:5432"), {
      code: "ECONNREFUSED",
      hostname: "other-service.internal",
      port: 5432,
    });
    expect(classifyDatabaseUnavailableError(otherHost5432, {
      databaseUrl: "postgres://paperclip:secret@postgres.internal:5432/paperclip",
    })).toBeNull();

    // Bare ECONNREFUSED without a DB host/port must not be claimed
    const bareRefused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    expect(classifyDatabaseUnavailableError(bareRefused, { databaseUrl: null })).toBeNull();

    // Other driver/SQL errors stay on their existing path
    const connClosed = Object.assign(new Error("write CONNECTION_CLOSED 127.0.0.1:5432"), { code: "CONNECTION_CLOSED" });
    expect(classifyDatabaseUnavailableError(new Error("Failed query: select 1", { cause: connClosed }), { databaseUrl: null })).toBeNull();

    const uniqueViolation = Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
    expect(classifyDatabaseUnavailableError(uniqueViolation, { databaseUrl: null })).toBeNull();
  });
});

describe("database_unavailable_wait policy and uncharged accounting", () => {
  it("uses exponential backoff spanning 1 hour without changing environment_provider_wait's budget", () => {
    expect(ENVIRONMENT_PROVIDER_WAIT).toMatchObject({
      delaysMs: [60_000, 2 * 60_000, 5 * 60_000],
      ceilingMs: 30 * 60_000,
      maxAttempts: 12,
    });
    expect(DATABASE_UNAVAILABLE_WAIT.ceilingMs).toBe(60 * 60_000);

    const start = new Date("2026-12-01T09:22:00.000Z");
    let now = new Date(start.getTime());
    let run: {
      errorCode: string;
      scheduledRetryReason: string | null;
      scheduledRetryAttempt: number | null;
      contextSnapshot: Record<string, unknown>;
      resultJson: Record<string, unknown>;
    } = {
      errorCode: DATABASE_UNAVAILABLE_CODE,
      scheduledRetryReason: null,
      scheduledRetryAttempt: null,
      contextSnapshot: {},
      resultJson: { databaseUnavailable: { code: "53300", cause: "connection_limit" } },
    };

    const scheduledDelays: number[] = [];
    for (let attempt = 1; attempt <= 20; attempt++) {
      const decision = databaseUnavailableWaitRetry(run, now);
      if (attempt > decision.maxAttempts) break;
      scheduledDelays.push(decision.delayMs);
      expect(decision.retryReason).toBe(DATABASE_UNAVAILABLE_WAIT_RETRY_REASON);
      const accounting = accountingForScheduledRetry(run, DATABASE_UNAVAILABLE_WAIT_RETRY_REASON, attempt, now);
      expect(accounting.failureRetries).toBe(0);
      expect(accounting.databaseWaits).toBe(attempt);
      now = new Date(now.getTime() + decision.delayMs);
      run = {
        ...run,
        scheduledRetryReason: DATABASE_UNAVAILABLE_WAIT_RETRY_REASON,
        scheduledRetryAttempt: attempt,
        contextSnapshot: {
          [DATABASE_UNAVAILABLE_WAIT_KEY]: { waitingSince: start.toISOString(), cause: "connection_limit" },
          executionRetryAccounting: accounting,
        },
      };
    }

    // Exponential ramp up to 10m cap, covering the 48m 09:22-10:10 UTC burst and finishing at exactly 60m.
    expect(scheduledDelays.slice(0, 6)).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 600_000]);
    const totalWaitMs = scheduledDelays.reduce((sum, ms) => sum + ms, 0);
    expect(totalWaitMs).toBe(60 * 60_000);
    expect(totalWaitMs).toBeGreaterThan(48 * 60_000);
    expect(databaseUnavailableRetryBudgetSpent(run, now)).toBe(true);
    expect(databaseUnavailableExhaustedEventMessage(scheduledDelays.length).toLowerCase()).toContain(DATABASE_UNAVAILABLE_EXHAUSTED_REASON);
  });

  it("keeps database waits independent of regular failureRetries and integrates with preparation-wait guards", () => {
    const now = new Date("2026-12-01T09:30:00.000Z");
    const runWithPriorFailures = {
      errorCode: DATABASE_UNAVAILABLE_CODE,
      scheduledRetryReason: "transient_failure",
      scheduledRetryAttempt: 2,
      contextSnapshot: {
        executionRetryAccounting: { version: 1, failureRetries: 2, maxTurnContinuations: 0 },
      },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    };

    expect(executionFailureRetryCount(runWithPriorFailures)).toBe(2);
    expect(executionRetryAttemptCount(runWithPriorFailures, DATABASE_UNAVAILABLE_WAIT_RETRY_REASON)).toBe(0);
    expect(databaseUnavailableRetryBudgetSpent(runWithPriorFailures, now)).toBe(false);
    expect(withDatabaseUnavailableWaitRetry(runWithPriorFailures, { now })).toMatchObject({
      retryReason: DATABASE_UNAVAILABLE_WAIT_RETRY_REASON,
      delayMs: 30_000,
      maxAttempts: DATABASE_UNAVAILABLE_WAIT.maxAttempts,
    });

    // Accounting preserves existing failureRetries without adding to them.
    const nextAccounting = accountingForScheduledRetry(runWithPriorFailures, DATABASE_UNAVAILABLE_WAIT_RETRY_REASON, 1, now);
    expect(nextAccounting).toEqual({ version: 1, failureRetries: 2, maxTurnContinuations: 0, databaseWaits: 1 });

    // Preparation-wait, legacy-reconciliation, and dedicated-wait-lane invariants hold.
    expect(DATABASE_UNAVAILABLE_WAIT_RETRY_REASON).toBe(DISPATCH_DATABASE_UNAVAILABLE_WAIT_RETRY_REASON);
    expect(isPreparationWaitRetryReason(DATABASE_UNAVAILABLE_WAIT_RETRY_REASON)).toBe(true);
    expect(isResolvedInteractionContinuationWakeContext({
      mutation: "interaction",
      interactionId: "int-1",
      interactionStatus: "accepted",
      retryReason: DATABASE_UNAVAILABLE_WAIT_RETRY_REASON,
    })).toBe(true);
    expect(failedPreparationOwnsBoundedRetry({
      status: "failed",
      runtimeMode: "legacy",
      nativeSessionId: null,
      runnerInstanceId: null,
      errorCode: DATABASE_UNAVAILABLE_CODE,
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      contextSnapshot: {},
    })).toBe(true);
    expect(legacyExecutionNeedsReconciliation({
      runtimeMode: "legacy",
      status: "failed",
      errorCode: DATABASE_UNAVAILABLE_CODE,
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
      contextSnapshot: runWithPriorFailures.contextSnapshot,
    })).toBe(false);
    expect(isSystemOwnedFailureCode(DATABASE_UNAVAILABLE_CODE)).toBe(false);
    expect(continuesAutomatically({
      status: "failed",
      errorCode: DATABASE_UNAVAILABLE_CODE,
      error: "too many connections",
      retryOfRunId: "11111111-1111-4111-8111-111111111111",
      scheduledRetryReason: DATABASE_UNAVAILABLE_WAIT_RETRY_REASON,
      contextSnapshot: { retryReason: DATABASE_UNAVAILABLE_WAIT_RETRY_REASON },
      resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } },
    })).toBe(false);
  });
});
