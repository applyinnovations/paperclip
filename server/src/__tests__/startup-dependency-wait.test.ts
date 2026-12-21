import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { discoverOidc, OidcDiscoveryUnavailableError } from "../auth/oidc.js";
import type { OidcConfig } from "../auth/oidc-config.js";
import {
  createStartupDeadline,
  describeErrorCause,
  isTransientNetworkError,
  STARTUP_DEPENDENCY_WAIT_MESSAGE,
  startupDependencyMaxWaitMs,
  waitForStartupDependency,
} from "../startup-dependency-wait.js";

function errno(message: string, code: string) {
  return Object.assign(new Error(message), { code });
}

// What Node's fetch throws when nothing listens on the port.
const refused = () => new TypeError("fetch failed", { cause: errno("connect ECONNREFUSED 10.0.0.5:443", "ECONNREFUSED") });

function harness() {
  let clock = 0;
  const sleeps: number[] = [];
  const warn = vi.fn();
  return {
    sleeps,
    warn,
    options: {
      maxWaitMs: 60_000,
      now: () => clock,
      sleep: async (ms: number) => { sleeps.push(ms); clock += ms; },
      logger: { warn },
    },
  };
}

describe("waitForStartupDependency", () => {
  it("retries a transient failure with capped backoff and logs each attempt with its cause", async () => {
    const { sleeps, warn, options } = harness();
    let calls = 0;
    const result = await waitForStartupDependency("database", async () => {
      if (++calls < 7) throw errno("connect ECONNREFUSED 10.98.117.124:5432", "ECONNREFUSED");
      return "ready";
    }, options);
    expect(result).toBe("ready");
    expect(sleeps).toEqual([1000, 2000, 4000, 8000, 15000, 15000]);
    expect(warn).toHaveBeenCalledTimes(6);
    expect(warn.mock.calls[0]).toEqual([
      expect.objectContaining({ dependency: "database", attempt: 1, retryInMs: 1000,
        cause: "connect ECONNREFUSED 10.98.117.124:5432", err: expect.any(Error) }),
      STARTUP_DEPENDENCY_WAIT_MESSAGE,
    ]);
  });

  it("throws a non-transient error at once", async () => {
    const { sleeps, warn, options } = harness();
    const error = Object.assign(new Error('password authentication failed for user "paperclip"'), { code: "28P01" });
    await expect(waitForStartupDependency("database", async () => { throw error; }, options)).rejects.toBe(error);
    expect(sleeps).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("gives up with the last error once the next retry would pass the bound", async () => {
    const { sleeps, options } = harness();
    let calls = 0;
    await expect(waitForStartupDependency("oidc", async () => { throw errno(`attempt ${++calls}`, "ETIMEDOUT"); },
      { ...options, maxWaitMs: 10_000 })).rejects.toThrow("attempt 4");
    expect(sleeps).toEqual([1000, 2000, 4000]);
  });

  it("does not retry when the bound is 0", async () => {
    const { options } = harness();
    const attempt = vi.fn(async () => { throw refused(); });
    await expect(waitForStartupDependency("oidc", attempt, { ...options, maxWaitMs: 0 })).rejects.toThrow("fetch failed");
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("reads the bound from PAPERCLIP_STARTUP_DEPENDENCY_WAIT_MS", () => {
    expect(startupDependencyMaxWaitMs({})).toBe(300_000);
    expect(startupDependencyMaxWaitMs({ PAPERCLIP_STARTUP_DEPENDENCY_WAIT_MS: "0" })).toBe(0);
    expect(() => startupDependencyMaxWaitMs({ PAPERCLIP_STARTUP_DEPENDENCY_WAIT_MS: "soon" })).toThrow("non-negative");
  });
});

describe("shared startup deadline", () => {
  it("bounds a late database recovery followed by an OIDC outage by one allowance, not one per dependency", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const warn = vi.fn();
    const shared = {
      now: () => clock,
      sleep: async (ms: number) => { sleeps.push(ms); clock += ms; },
      logger: { warn },
    };
    const deadline = createStartupDeadline(300_000, shared.now);

    // PostgreSQL refuses connections for 280 s, then recovers.
    await waitForStartupDependency("database", async () => {
      if (clock < 280_000) throw errno("connect ECONNREFUSED 10.98.117.124:5432", "ECONNREFUSED");
      return "migrated";
    }, { ...shared, deadline });
    const databaseReadyAt = clock;
    expect(databaseReadyAt).toBeGreaterThanOrEqual(280_000);

    // Then the identity provider never answers; each attempt takes its 5 s timeout.
    const oidcAttempt = vi.fn(async () => {
      clock += 5_000;
      throw new TypeError("fetch failed", { cause: errno("Connect Timeout Error", "UND_ERR_CONNECT_TIMEOUT") });
    });
    await expect(waitForStartupDependency("oidc", oidcAttempt, { ...shared, deadline, attemptTimeoutMs: 5_000 }))
      .rejects.toThrow("fetch failed");

    // Both waits together, including the final in-flight attempt, stay inside the one allowance.
    expect(clock).toBeLessThanOrEqual(300_000);
    expect(oidcAttempt.mock.calls.length).toBeGreaterThan(1);
    const oidcLogs = warn.mock.calls.filter(([fields]) => fields.dependency === "oidc").map(([fields]) => fields);
    expect(oidcLogs[0]).toMatchObject({ attempt: 1, elapsedMs: 5_000, startupElapsedMs: databaseReadyAt + 5_000, maxWaitMs: 300_000 });
  });

  it("gives the second dependency only one attempt when the first used the whole allowance", async () => {
    let clock = 0;
    const options = { now: () => clock, sleep: async (ms: number) => { clock += ms; }, logger: { warn: vi.fn() } };
    const deadline = createStartupDeadline(10_000, options.now);
    clock = 10_000;
    const attempt = vi.fn(async () => { throw refused(); });
    await expect(waitForStartupDependency("oidc", attempt, { ...options, deadline })).rejects.toThrow("fetch failed");
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it("reserves the longest attempt seen so far before starting another", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const options = { now: () => clock, sleep: async (ms: number) => { sleeps.push(ms); clock += ms; }, logger: { warn: vi.fn() } };
    // Attempts take 4 s each: 0-4, sleep 1 -> 5-9, sleep 2 -> 11-15, then 15 + 4 + 4 > 20 stops.
    await expect(waitForStartupDependency("database", async () => { clock += 4_000; throw errno("timeout", "CONNECT_TIMEOUT"); },
      { ...options, maxWaitMs: 20_000 })).rejects.toThrow("timeout");
    expect(sleeps).toEqual([1000, 2000]);
    expect(clock).toBeLessThanOrEqual(20_000);
  });
});

describe("transient error classification", () => {
  it("treats connection, timeout and server-starting errors as transient", () => {
    expect(isTransientNetworkError(refused())).toBe(true);
    expect(isTransientNetworkError(new AggregateError([errno("connect ECONNREFUSED ::1:5432", "ECONNREFUSED")]))).toBe(true);
    expect(isTransientNetworkError(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe(true);
    expect(isTransientNetworkError(errno("getaddrinfo EAI_AGAIN postgres", "EAI_AGAIN"))).toBe(true);
    expect(isTransientNetworkError(errno("the database system is starting up", "57P03"))).toBe(true);
  });

  it("treats configuration errors as permanent", () => {
    expect(isTransientNetworkError(errno("getaddrinfo ENOTFOUND id.example.test", "ENOTFOUND"))).toBe(false);
    expect(isTransientNetworkError(errno("password authentication failed", "28P01"))).toBe(false);
    expect(isTransientNetworkError(new TypeError("fetch failed", { cause: new Error("unexpected redirect") }))).toBe(false);
    expect(isTransientNetworkError(new Error("OIDC discovery issuer does not match configuration."))).toBe(false);
  });

  it("describes the whole cause chain", () => {
    expect(describeErrorCause(refused())).toBe("fetch failed: connect ECONNREFUSED 10.0.0.5:443");
    expect(describeErrorCause(new TypeError("fetch failed", { cause: errno("socket hang up", "ECONNRESET") })))
      .toBe("fetch failed: socket hang up (ECONNRESET)");
    expect(describeErrorCause("plain")).toBe("plain");
  });
});

describe("discoverOidc failures", () => {
  const config = (issuer: string) => ({ issuer, tokenEndpointAuth: "client_secret_basic" }) as OidcConfig;

  it("reports an unreachable provider as unavailable, with the connection error", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const error = await discoverOidc(config(`http://127.0.0.1:${port}`)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OidcDiscoveryUnavailableError);
    expect((error as Error).message).toContain(`http://127.0.0.1:${port}/.well-known/openid-configuration`);
    expect((error as Error).message).toContain("ECONNREFUSED");
  });
});
