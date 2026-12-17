import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { runMcpRoutes } from "../routes/run-mcp.js";
import { publishLiveEvent } from "../services/live-events.js";
import {
  checkRunMcpServersConfigAtStartup,
  createRunMcpServersSource,
  createRunMcpTokenCache,
  parseRunMcpServersFile,
  readRunMcpServersConfig,
  requestRunMcpToken,
  RUN_MCP_COLD_TOKEN_WAIT_MS,
  RUN_MCP_STARTUP_TIMEOUT_SEC,
  runMcpServersForRun,
  type RunMcpServerConfig,
} from "../services/run-mcp-servers.js";

const APPLY = "a9d886a3-e526-461c-95d6-d2d0d6b6c722";
const OTHER_COMPANY = "0b6f3c0e-1c1d-4c39-9d43-6a3f9d1c2e01";
const AGENT = "7c2a5d4e-8f60-4b1a-a3c2-1d9e8f7a6b55";
const RUN = "1d9e8f7a-6b55-4b1a-a3c2-7c2a5d4e8f60";
const SECRET_FILE = "/var/run/paperclip-run-mcp/grafana/client-secret";
const SECRET = "synthetic client secret/with+reserved:chars";
const CONFIG_PATH = "/etc/paperclip-run-mcp-servers/servers.json";
const UPSTREAM = "http://grafana-mcp-agents.grafana-mcp.svc.cluster.local:8080/mcp";

const GRAFANA = {
  name: "grafana",
  url: UPSTREAM,
  companyIds: [APPLY],
  agents: ["engineer", "cycle-time-engineer"],
  tokenUrl: "https://id.example.invalid/realms/example/protocol/openid-connect/token",
  clientId: "paperclip-agents",
  clientSecretFile: SECRET_FILE,
  scope: "read:agent-telemetry",
};

function servers(entry: Record<string, unknown> = GRAFANA): readonly RunMcpServerConfig[] {
  const result = parseRunMcpServersFile({ servers: [entry] });
  if (result.status !== "enabled") throw new Error(result.status === "invalid" ? result.error : "disabled");
  return result.servers;
}

function tokenResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const readSecretFile = async () => `${SECRET}\n`;

describe("run MCP server configuration", () => {
  it("is disabled unless the file variable is set", () => {
    expect(readRunMcpServersConfig({})).toEqual({ status: "disabled" });
  });

  it("parses agent URL keys", () => {
    const [server] = servers();
    expect([...server.agentUrlKeys]).toEqual(["engineer", "cycle-time-engineer"]);
    expect(server.companyIds.has(APPLY)).toBe(true);
  });

  it.each([
    ["unknown key", { ...GRAFANA, clientSecret: SECRET }, "unknown key"],
    ["agent IDs instead of keys", { ...GRAFANA, agentIds: [AGENT] }, "unknown key"],
    ["missing allowlist", { ...GRAFANA, agents: undefined }, "agents"],
    ["empty allowlist", { ...GRAFANA, agents: [] }, "agents"],
    ["agent name instead of key", { ...GRAFANA, agents: ["Cycle Time Engineer"] }, "agents"],
    ["plaintext token endpoint", { ...GRAFANA, tokenUrl: "http://id.example.invalid/token" }, "tokenUrl"],
    ["credentials in URL", { ...GRAFANA, url: "http://user:pass@grafana.invalid/mcp" }, "url"],
    ["relative secret file", { ...GRAFANA, clientSecretFile: "client-secret" }, "clientSecretFile"],
    ["no companies", { ...GRAFANA, companyIds: [] }, "companyIds"],
    ["empty scope", { ...GRAFANA, scope: " " }, "scope"],
    ["bad name", { ...GRAFANA, name: "Grafana MCP" }, "name"],
  ])("rejects %s", (_label, entry, field) => {
    const result = parseRunMcpServersFile({ servers: [entry] });
    expect(result.status).toBe("invalid");
    expect(result.status === "invalid" && result.error).toContain(field);
  });

  it("fails startup on an invalid file or unreadable or empty secret, without printing the secret", async () => {
    const env = { PAPERCLIP_RUN_MCP_SERVERS_FILE: CONFIG_PATH };
    const readConfigFile = () => JSON.stringify({ servers: [GRAFANA] });
    await expect(checkRunMcpServersConfigAtStartup(env, { readConfigFile, readSecretFile }))
      .resolves.toEqual({ status: "enabled", servers: ["grafana"] });
    await expect(checkRunMcpServersConfigAtStartup(env, { readConfigFile: () => "{", readSecretFile })).rejects.toThrow("not valid JSON");
    await expect(checkRunMcpServersConfigAtStartup(env, { readConfigFile, readSecretFile: async () => "\n" })).rejects.toThrow("is empty");
    const failure = checkRunMcpServersConfigAtStartup(env, { readConfigFile, readSecretFile: async () => { throw new Error(SECRET); } });
    await expect(failure).rejects.toThrow(`cannot read ${SECRET_FILE}`);
    await expect(failure).rejects.not.toThrow(SECRET);
  });
});

describe("run MCP server file changes", () => {
  function fileSource() {
    const file = { signature: "1", text: JSON.stringify({ servers: [GRAFANA] }) };
    const readConfigFile = vi.fn(() => file.text);
    const logError = vi.fn();
    const source = createRunMcpServersSource(
      { PAPERCLIP_RUN_MCP_SERVERS_FILE: CONFIG_PATH },
      { statConfigFile: () => file.signature, readConfigFile, logError },
    );
    return { file, source, readConfigFile, logError };
  }

  it("re-reads the file only when it changes, so an allowlist edit applies without a restart", () => {
    const { file, source, readConfigFile } = fileSource();
    expect(source()[0].companyIds.has(OTHER_COMPANY)).toBe(false);
    source();
    expect(readConfigFile).toHaveBeenCalledTimes(1);
    file.signature = "2";
    file.text = JSON.stringify({ servers: [{ ...GRAFANA, companyIds: [APPLY, OTHER_COMPANY] }] });
    expect(source()[0].companyIds.has(OTHER_COMPANY)).toBe(true);
    file.text = JSON.stringify({ servers: [{ ...GRAFANA, agents: ["engineer"] }] });
    file.signature = "3";
    expect(source()[0].agentUrlKeys.has("cycle-time-engineer")).toBe(false);
    expect(readConfigFile).toHaveBeenCalledTimes(3);
  });

  it("keeps the last good servers when a change is invalid or unreadable, and logs it once", () => {
    const { file, source, logError } = fileSource();
    const good = source();
    file.signature = "2";
    file.text = "{ not json";
    expect(source()).toBe(good);
    expect(source()).toBe(good);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError.mock.calls[0][0]).toContain("not valid JSON");
    file.signature = null as unknown as string;
    expect(source()).toBe(good);
    expect(logError).toHaveBeenCalledTimes(2);
  });

  it("serves no servers when the variable is unset", () => {
    expect(createRunMcpServersSource({}, { statConfigFile: () => "1", readConfigFile: () => "{}" })()).toEqual([]);
  });
});

describe("run MCP servers for a run", () => {
  it("points allowed agents at the proxy with the run token, never an upstream token", () => {
    const result = runMcpServersForRun(servers(), { companyId: APPLY, agentUrlKey: "cycle-time-engineer", runToken: "run-jwt", apiBaseUrl: "http://paperclip:3100/" });
    expect(result).toEqual([{ name: "grafana", url: "http://paperclip:3100/api/run-mcp/grafana", token: "run-jwt", connectionId: "run-mcp:grafana", startupTimeoutSec: RUN_MCP_STARTUP_TIMEOUT_SEC }]);
  });

  it.each([
    ["other company", { companyId: OTHER_COMPANY, agentUrlKey: "engineer" }],
    ["agent not allowlisted", { companyId: APPLY, agentUrlKey: "ceo" }],
  ])("adds nothing for %s", (_label, input) => {
    expect(runMcpServersForRun(servers(), { ...input, runToken: "run-jwt", apiBaseUrl: "http://paperclip:3100" })).toEqual([]);
  });

  it("adds nothing without a run token or API URL", () => {
    const input = { companyId: APPLY, agentUrlKey: "engineer" };
    expect(runMcpServersForRun(servers(), { ...input, runToken: null, apiBaseUrl: "http://paperclip:3100" })).toEqual([]);
    expect(runMcpServersForRun(servers(), { ...input, runToken: "run-jwt", apiBaseUrl: null })).toEqual([]);
  });
});

describe("upstream token", () => {
  it("uses client credentials with Basic auth", async () => {
    const fetch = vi.fn(async () => tokenResponse({ access_token: "up-token", token_type: "Bearer", scope: "read:agent-telemetry", expires_in: 900 }));
    expect(await requestRunMcpToken(servers()[0], { fetch, readSecretFile })).toEqual({ token: "up-token", expiresInSeconds: 900 });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(GRAFANA.tokenUrl);
    expect(init.redirect).toBe("error");
    expect(new URLSearchParams(String(init.body))).toEqual(new URLSearchParams({ grant_type: "client_credentials", scope: "read:agent-telemetry" }));
    const basic = Buffer.from(String((init.headers as Record<string, string>).Authorization).slice(6), "base64").toString();
    expect(basic.split(":").map((part) => decodeURIComponent(part.replace(/\+/g, " ")))).toEqual(["paperclip-agents", SECRET]);
  });

  it.each([
    ["unreachable endpoint", async () => { throw new TypeError("fetch failed"); }, "token_endpoint_unreachable"],
    ["rejected client", async () => tokenResponse({ error: "unauthorized_client", error_description: SECRET }, 401), "token_endpoint_status_401"],
    ["not JSON", async () => new Response("<html>", { status: 200 }), "token_response_invalid"],
    ["not a bearer token", async () => tokenResponse({ access_token: "x", token_type: "DPoP" }), "token_response_invalid"],
    ["scope not granted", async () => tokenResponse({ access_token: "x", token_type: "Bearer", scope: "profile" }), "scope_not_granted"],
  ])("reports a reason code when %s", async (_label, fetch, reason) => {
    const result = await requestRunMcpToken(servers()[0], { fetch: fetch as typeof globalThis.fetch, readSecretFile });
    expect(result).toEqual({ reason });
  });

  /** The work scheduler, fired by hand: deadlines are absolute times on the fake clock. */
  function manualScheduler() {
    const tasks = new Map<string, { at: number; run: () => void }>();
    let stopped = false;
    return {
      schedule: (key: string, at: number, run: () => void) => { if (!stopped) tasks.set(key, { at, run }); },
      cancel: (key: string) => { tasks.delete(key); },
      stop: () => { stopped = true; tasks.clear(); },
      /** Deadlines still registered. */
      armed: () => [...tasks.values()].map((t) => t.at),
      /** Fire every registered deadline once, early or not. */
      fire: () => { const due = [...tasks.values()]; tasks.clear(); for (const t of due) t.run(); },
    };
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it("is cached, renewed at half-life in the background, requested once at a time, and dropped when rejected", async () => {
    let now = 0;
    let n = 0;
    const fetch = vi.fn(async () => tokenResponse({ access_token: `up-${++n}`, token_type: "Bearer", expires_in: 900 }));
    const timers = manualScheduler();
    const cache = createRunMcpTokenCache({ fetch, readSecretFile, now: () => now, scheduler: timers });
    const [server] = servers();
    const both = await Promise.all([cache.get(server, RUN), cache.get(server, RUN)]);
    expect(both.map((r) => "token" in r && r.token)).toEqual(["up-1", "up-1"]);
    expect(timers.armed()).toEqual([450_000]);
    now = 449_000;
    expect(await cache.get(server, RUN)).toMatchObject({ token: "up-1" });
    expect(fetch).toHaveBeenCalledTimes(1);
    now = 451_000; // past half-life: this request keeps up-1, renewal runs behind it
    expect(await cache.get(server, RUN)).toMatchObject({ token: "up-1" });
    await settle();
    expect(await cache.get(server, RUN)).toMatchObject({ token: "up-2" });
    cache.invalidate(server, "up-2");
    expect(await cache.get(server, RUN)).toMatchObject({ token: "up-3" });
    expect(fetch).toHaveBeenCalledTimes(3);
    cache.stop();
  });

  it("rides through an identity provider restart: serves the cached token while renewal fails, then renews", async () => {
    let now = 0;
    let keycloakUp = true;
    let n = 0;
    const attempts: number[] = [];
    const fetch = vi.fn(async () => {
      attempts.push(now);
      return keycloakUp
        ? tokenResponse({ access_token: `up-${++n}`, token_type: "Bearer", expires_in: 900 })
        : new Response("", { status: 503 });
    });
    const failures: Array<[string, boolean]> = [];
    const timers = manualScheduler();
    const cache = createRunMcpTokenCache({
      fetch, readSecretFile, now: () => now, scheduler: timers,
      onRefreshFailed: (_server, reason, serving) => failures.push([reason, serving]),
    });
    const [server] = servers();
    expect(await cache.get(server, RUN)).toMatchObject({ token: "up-1" });

    // No traffic for 7.5 min: the timer renews on its own.
    now = 450_000;
    timers.fire();
    await settle();
    expect(fetch).toHaveBeenCalledTimes(2);

    // Keycloak goes down at the next renewal and stays down for the whole
    // guaranteed budget: token up-2 (issued at 450 s) is usable until 1290 s,
    // 390 s after renewal was due at 900 s.
    keycloakUp = false;
    now = 900_000;
    timers.fire();
    await settle();
    expect(failures).toEqual([["token_endpoint_status_503", true]]);
    expect(timers.armed()).toEqual([901_000]);
    for (now = 905_000; now < 1_290_000; now += 5_000) {
      expect(await cache.get(server, RUN)).toMatchObject({ token: "up-2" });
      await settle();
    }
    // Requests every 5 s retried no faster than the backoff: 1, 2, 4, 8, then 10 s apart.
    const gaps = attempts.slice(2).map((at, i, outage) => (i === 0 ? null : at - outage[i - 1])).slice(1);
    gaps.forEach((gap, i) => expect(gap).toBeGreaterThanOrEqual(Math.min(1_000 * 2 ** i, 10_000)));
    expect(failures.every(([, serving]) => serving)).toBe(true);

    keycloakUp = true;
    now += 10_000;
    timers.fire();
    await settle();
    expect(await cache.get(server, RUN)).toMatchObject({ token: "up-3" });
    expect(timers.armed()).toEqual([1_750_000]);
    cache.stop();
  });

  it("does not request tokens faster than the backoff, however busy the client", async () => {
    let now = 0;
    let keycloakUp = true;
    let n = 0;
    const fetch = vi.fn(async () => (keycloakUp
      ? tokenResponse({ access_token: `up-${++n}`, token_type: "Bearer", expires_in: 900 })
      : new Response("", { status: 503 })));
    const failures: string[] = [];
    const timers = manualScheduler();
    const cache = createRunMcpTokenCache({
      fetch, readSecretFile, now: () => now, scheduler: timers,
      onRefreshFailed: (_server, reason) => failures.push(reason),
    });
    const [server] = servers();
    await cache.get(server, RUN);
    keycloakUp = false;
    now = 450_000; // renewal due; the first request triggers it and fails
    await cache.get(server, RUN);
    await settle();
    expect(fetch).toHaveBeenCalledTimes(2);
    // 100 sequential requests before the 1 s retry deadline add no token requests.
    for (let i = 0; i < 100; i += 1) {
      now += 9;
      expect(await cache.get(server, RUN)).toMatchObject({ token: "up-1" });
      await settle();
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    // Past the deadline the next request retries once, then waits 2 s.
    now = 451_000;
    await cache.get(server, RUN);
    await settle();
    await cache.get(server, RUN);
    await settle();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(failures).toHaveLength(2);
    // The timer also honours the deadline: firing early re-arms for the remainder.
    now = 452_500;
    timers.fire();
    await settle();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(timers.armed()).toEqual([453_000]);
    cache.stop();
  });

  it("renews only while a run that used it is live; the run's end settles it and the next request reactivates it", async () => {
    let now = 0;
    let n = 0;
    const fetch = vi.fn(async () => tokenResponse({ access_token: `up-${++n}`, token_type: "Bearer", expires_in: 900 }));
    const timers = manualScheduler();
    const cache = createRunMcpTokenCache({ fetch, readSecretFile, now: () => now, scheduler: timers });
    const [server] = servers();
    // Configured, never used: no token request and no deadline.
    expect(fetch).not.toHaveBeenCalled();
    expect(timers.armed()).toEqual([]);

    await cache.get(server, "run-a");
    await cache.get(server, "run-b");
    expect(timers.armed()).toEqual([450_000]);
    cache.release("run-a");
    expect(timers.armed()).toEqual([450_000]); // run-b is still live
    cache.release("run-b");
    expect(timers.armed()).toEqual([]);

    // Idle for a day: nothing is scheduled, so no token request is made.
    now = 86_400_000;
    timers.fire();
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);

    // The next run's first request reactivates it (the old token has expired).
    expect(await cache.get(server, "run-c")).toMatchObject({ token: "up-2" });
    expect(timers.armed()).toEqual([86_400_000 + 450_000]);
    now = 86_400_000 + 450_000;
    timers.fire();
    await settle();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(timers.armed()).toEqual([86_400_000 + 900_000]);
    cache.stop();
  });

  it("a deadline that finds no live run (its end was missed) makes no token request and stays quiet", async () => {
    let now = 0;
    const fetch = vi.fn(async () => tokenResponse({ access_token: "up-1", token_type: "Bearer", expires_in: 900 }));
    const timers = manualScheduler();
    const isRunLive = vi.fn(async () => false);
    const cache = createRunMcpTokenCache({ fetch, readSecretFile, now: () => now, scheduler: timers, isRunLive });
    const [server] = servers();
    await cache.get(server, RUN);
    now = 450_000;
    timers.fire();
    await settle();
    expect(isRunLive).toHaveBeenCalledWith(RUN);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(timers.armed()).toEqual([]);
    // Settled: later deadlines do not exist, so no further reads either.
    now = 900_000;
    timers.fire();
    await settle();
    expect(isRunLive).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    cache.stop();
  });

  it("a run's end during an outage cancels the pending retry", async () => {
    let now = 0;
    let keycloakUp = true;
    const fetch = vi.fn(async () => (keycloakUp
      ? tokenResponse({ access_token: "up-1", token_type: "Bearer", expires_in: 900 })
      : new Response("", { status: 503 })));
    const timers = manualScheduler();
    const cache = createRunMcpTokenCache({ fetch, readSecretFile, now: () => now, scheduler: timers });
    const [server] = servers();
    await cache.get(server, RUN);
    keycloakUp = false;
    now = 450_000;
    timers.fire();
    await settle();
    expect(timers.armed()).toEqual([451_000]);
    cache.release(RUN);
    expect(timers.armed()).toEqual([]);
    now = 600_000;
    timers.fire();
    await settle();
    expect(fetch).toHaveBeenCalledTimes(2);
    cache.stop();
  });

  it("shutdown with a retry pending cancels it, and later requests do not schedule renewal", async () => {
    let now = 0;
    let keycloakUp = true;
    const fetch = vi.fn(async () => (keycloakUp
      ? tokenResponse({ access_token: "up-1", token_type: "Bearer", expires_in: 900 })
      : new Response("", { status: 503 })));
    const timers = manualScheduler();
    const stopScheduler = vi.spyOn(timers, "stop");
    const cache = createRunMcpTokenCache({ fetch, readSecretFile, now: () => now, scheduler: timers });
    const [server] = servers();
    await cache.get(server, RUN);
    keycloakUp = false;
    now = 450_000;
    timers.fire();
    await settle();
    expect(timers.armed()).toEqual([451_000]);

    cache.stop();
    expect(stopScheduler).toHaveBeenCalledTimes(1);
    expect(timers.armed()).toEqual([]);
    now = 451_000;
    timers.fire();
    await settle();
    expect(fetch).toHaveBeenCalledTimes(2);
    // A request still in flight during teardown is served, without new deadlines.
    expect(await cache.get(server, RUN)).toMatchObject({ token: "up-1" });
    await settle();
    expect(timers.armed()).toEqual([]);
  });

  /** sleep() that advances the fake clock, so a waiting request runs instantly. */
  function fakeClock() {
    const clock = { now: 0, sleep: async (ms: number) => { clock.now += ms; } };
    return clock;
  }

  it("a first-ever request during an outage waits for the token endpoint to recover", async () => {
    const clock = fakeClock();
    const recoversAt = 62_000; // the 2026-12-04 restart: 62 s of 503s
    let n = 0;
    const fetch = vi.fn(async () => (clock.now >= recoversAt
      ? tokenResponse({ access_token: `up-${++n}`, token_type: "Bearer", expires_in: 900 })
      : new Response("", { status: 503 })));
    const failures: Array<[string, boolean]> = [];
    const timers = manualScheduler();
    const cache = createRunMcpTokenCache({
      fetch, readSecretFile, now: () => clock.now, scheduler: timers, sleep: clock.sleep,
      onRefreshFailed: (_server, reason, serving) => failures.push([reason, serving]),
    });
    const [server] = servers();
    // Two runs' MCP clients start at once on a new process, with Keycloak down.
    const results = await Promise.all([cache.get(server), cache.get(server)]);
    expect(results.map((r) => "token" in r && r.token)).toEqual(["up-1", "up-1"]);
    // Attempts at 0, 1, 3, 7, 15, 25, 35, 45, 55 and 65 s: shared, not per request.
    expect(fetch).toHaveBeenCalledTimes(10);
    expect(failures).toHaveLength(9);
    expect(failures.every(([reason, serving]) => reason === "token_endpoint_status_503" && !serving)).toBe(true);
    expect(clock.now).toBe(65_000);
    expect(clock.now).toBeLessThan(RUN_MCP_COLD_TOKEN_WAIT_MS);
    expect(RUN_MCP_COLD_TOKEN_WAIT_MS / 1000 + 10).toBeLessThan(RUN_MCP_STARTUP_TIMEOUT_SEC);
    cache.stop();
  });

  it("answers with the reason once the wait is used up", async () => {
    const clock = fakeClock();
    const fetch = vi.fn(async () => new Response("", { status: 503 }));
    const timers = manualScheduler();
    const cache = createRunMcpTokenCache({ fetch, readSecretFile, now: () => clock.now, scheduler: timers, sleep: clock.sleep });
    expect(await cache.get(servers()[0])).toEqual({ reason: "token_endpoint_status_503" });
    expect(clock.now).toBeLessThanOrEqual(RUN_MCP_COLD_TOKEN_WAIT_MS);
    // 0, 1, 3, 7, 15, 25, ... 85 s
    expect(fetch).toHaveBeenCalledTimes(12);
    cache.stop();
  });

  it("mints a new token when a reloaded entry changes its client or scope", async () => {
    let n = 0;
    const fetch = vi.fn(async () => tokenResponse({ access_token: `up-${++n}`, token_type: "Bearer", expires_in: 900 }));
    const cache = createRunMcpTokenCache({ fetch: fetch as unknown as typeof globalThis.fetch, readSecretFile, now: () => 0 });
    const [before] = servers();
    const [after] = servers({ ...GRAFANA, scope: "read:agent-telemetry read:logs" });
    expect(await cache.get(before)).toMatchObject({ token: "up-1" });
    expect(await cache.get(after)).toMatchObject({ token: "up-2" });
    const [newClient] = servers({ ...GRAFANA, clientId: "new-client" });
    expect(await cache.get(newClient)).toMatchObject({ token: "up-3" });
    cache.invalidate(after, "up-2");
    expect(await cache.get(after)).toMatchObject({ token: "up-4" });
    expect(await cache.get(before)).toMatchObject({ token: "up-1" });
  });
});

describe("run MCP proxy route", () => {
  function app(options: {
    actor?: Record<string, unknown>;
    run?: { status: string; agentName: string } | null;
    upstream?: (url: string, init: RequestInit) => Promise<Response>;
    token?: { token: string; expiresInSeconds: number } | { reason: string };
  } = {}) {
    const upstream = vi.fn(options.upstream ?? (async () => new Response('{"jsonrpc":"2.0","id":1,"result":{}}', { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s1" } })));
    const invalidate = vi.fn();
    const tokens = { get: vi.fn(async () => options.token ?? { token: "up-token", expiresInSeconds: 600 }), invalidate, release: vi.fn(), stop: vi.fn() };
    const lookupRun = vi.fn(async () => (options.run === undefined ? { status: "running", agentName: "Cycle Time Engineer" } : options.run));
    const server = express();
    server.use(express.json({ verify: (req, _res, buf) => { (req as unknown as { rawBody: Buffer }).rawBody = buf; } }));
    server.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = options.actor ?? { type: "agent", source: "agent_jwt", agentId: AGENT, companyId: APPLY, runId: RUN };
      next();
    });
    const routes = runMcpRoutes({} as never, { servers: () => servers(), tokens, lookupRun, fetch: upstream as unknown as typeof fetch });
    server.use("/api", routes);
    return { server, upstream, tokens, lookupRun, routes };
  }
  const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };

  it("forwards an allowed run's request with the server's token and only MCP headers", async () => {
    const { server, upstream } = app();
    const res = await request(server).post("/api/run-mcp/grafana")
      .set("Authorization", "Bearer run-jwt").set("Origin", "https://evil.invalid").set("Cookie", "session=x")
      .set("mcp-session-id", "s1").set("x-grafana-url", "http://attacker.invalid").set("Accept", "application/json, text/event-stream")
      .send(body);
    expect(res.status).toBe(200);
    expect(res.headers["mcp-session-id"]).toBe("s1");
    expect(res.body).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    const [url, init] = upstream.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(UPSTREAM);
    expect(init.headers).toEqual({ Authorization: "Bearer up-token", accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-session-id": "s1" });
    expect(JSON.parse(String(init.body))).toEqual(body);
  });

  it("streams event-stream responses", async () => {
    const { server } = app({
      upstream: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("event: message\ndata: {\"id\":1}\n\n"));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }),
    });
    const res = await request(server).get("/api/run-mcp/grafana").set("Accept", "text/event-stream").buffer(true).parse((r, done) => {
      let text = ""; r.on("data", (c: Buffer) => { text += c; }); r.on("end", () => done(null, text));
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.body).toBe("event: message\ndata: {\"id\":1}\n\n");
  });

  it.each([
    ["a board user", { actor: { type: "board", userId: "u" } }, 401],
    ["an agent API key", { actor: { type: "agent", source: "agent_key", agentId: AGENT, companyId: APPLY } }, 401],
    ["a finished run", { run: { status: "succeeded", agentName: "Cycle Time Engineer" } }, 403],
    ["another company's run", { run: null }, 403],
    ["an agent not on the allowlist", { run: { status: "running", agentName: "CEO" } }, 403],
  ])("refuses %s without contacting upstream", async (_label, options, status) => {
    const { server, upstream, tokens } = app(options as never);
    expect((await request(server).post("/api/run-mcp/grafana").send(body)).status).toBe(status);
    expect(upstream).not.toHaveBeenCalled();
    expect(tokens.get).not.toHaveBeenCalled();
  });

  it("returns 404 for an unconfigured server and 503 when the upstream credential is unavailable", async () => {
    expect((await request(app().server).post("/api/run-mcp/other").send(body)).status).toBe(404);
    const { server, upstream } = app({ token: { reason: "token_endpoint_unreachable" } });
    const res = await request(server).post("/api/run-mcp/grafana").send(body);
    expect(res.status).toBe(503);
    expect(res.body.error).toContain("token_endpoint_unreachable");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("answers the run-start probe with the proxy's checks and without contacting upstream", async () => {
    const { server, upstream, tokens } = app();
    const res = await request(server).get("/api/run-mcp/grafana/probe");
    expect(res.status).toBe(204);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(tokens.get).toHaveBeenCalledOnce();
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    ["an agent API key", { actor: { type: "agent", source: "agent_key", agentId: AGENT, companyId: APPLY } }, 401],
    ["a finished run", { run: { status: "succeeded", agentName: "Cycle Time Engineer" } }, 403],
    ["an agent not on the allowlist", { run: { status: "running", agentName: "CEO" } }, 403],
    ["an unavailable upstream credential", { token: { reason: "token_endpoint_unreachable" } }, 503],
  ])("fails the run-start probe for %s", async (_label, options, status) => {
    const { server, upstream } = app(options as never);
    expect((await request(server).get("/api/run-mcp/grafana/probe")).status).toBe(status);
    expect((await request(server).get("/api/run-mcp/other/probe")).status).toBe(status === 401 ? 401 : 404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("names the run when asking for a token, releases it on the run's terminal event, and stops on shutdown", async () => {
    const { server, tokens, routes } = app();
    await request(server).post("/api/run-mcp/grafana").send(body).expect(200);
    expect(tokens.get).toHaveBeenCalledWith(expect.objectContaining({ name: "grafana" }), RUN);
    publishLiveEvent({ companyId: APPLY, type: "heartbeat.run.status", payload: { runId: RUN, status: "running" } });
    expect(tokens.release).not.toHaveBeenCalled();
    publishLiveEvent({ companyId: APPLY, type: "heartbeat.run.status", payload: { runId: RUN, status: "succeeded" } });
    expect(tokens.release).toHaveBeenCalledWith(RUN);
    routes.stop();
    expect(tokens.stop).toHaveBeenCalledTimes(1);
    publishLiveEvent({ companyId: APPLY, type: "heartbeat.run.status", payload: { runId: RUN, status: "failed" } });
    expect(tokens.release).toHaveBeenCalledTimes(1);
  });

  it("drops a token the upstream rejects", async () => {
    const { server, tokens } = app({ upstream: async () => new Response("", { status: 401 }) });
    expect((await request(server).post("/api/run-mcp/grafana").send(body)).status).toBe(401);
    expect(tokens.invalidate).toHaveBeenCalledWith(expect.objectContaining({ name: "grafana" }), "up-token");
  });
});
