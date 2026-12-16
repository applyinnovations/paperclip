import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { normalizeAgentUrlKey } from "@paperclipai/shared";
import type { AdapterRuntimeMcpServer } from "../adapters/index.js";
import { logger } from "../middleware/logger.js";
import { createWorkScheduler } from "./work-scheduler.js";

/**
 * Operator-run MCP servers that agent runs reach through this server.
 *
 * PAPERCLIP_RUN_MCP_SERVERS_FILE names a JSON file:
 *   { "servers": [ { "name", "url", "companyIds", "agents", "tokenUrl",
 *                    "clientId", "clientSecretFile", "scope" } ] }
 *
 * A run of a listed company whose agent URL key is in `agents` gets an MCP
 * server `name` at /api/run-mcp/<name>, authenticated with the run's own agent
 * JWT. The server checks the run, company and agent on every request, then
 * forwards it to `url` with an OAuth access token it obtains with client
 * credentials and refreshes before expiry. Agents never hold the client
 * secret or the upstream access token, and access ends with the run.
 *
 * `agents` are URL keys (the agent name, lowercased, non-alphanumerics as
 * dashes: "Cycle Time Engineer" is "cycle-time-engineer"), so the list can be
 * written before the agents exist. Renaming an agent changes its key.
 * An invalid file refuses startup.
 */
export const RUN_MCP_SERVERS_FILE_ENV = "PAPERCLIP_RUN_MCP_SERVERS_FILE";
export const RUN_MCP_ROUTE_PREFIX = "/api/run-mcp/";
/**
 * MCP startup time clients allow these servers (Codex defaults to 10 s). Covers
 * the proxy's wait for a token (RUN_MCP_COLD_TOKEN_WAIT_MS), the last token
 * request (10 s timeout) and the upstream's own answer.
 */
export const RUN_MCP_STARTUP_TIMEOUT_SEC = 120;

export type RunMcpServerConfig = {
  name: string;
  url: string;
  companyIds: ReadonlySet<string>;
  agentUrlKeys: ReadonlySet<string>;
  tokenUrl: string;
  clientId: string;
  clientSecretFile: string;
  scopes: readonly string[];
};

export type RunMcpServersConfigResult =
  | { status: "disabled" }
  | { status: "invalid"; error: string }
  | { status: "enabled"; servers: readonly RunMcpServerConfig[] };

const ENTRY_KEYS = new Set(["name", "url", "companyIds", "agents", "tokenUrl", "clientId", "clientSecretFile", "scope"]);
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCOPE_TOKEN = /^[\x21\x23-\x5b\x5d-\x7e]+$/;
const TOKEN_TIMEOUT_MS = 10_000;
/** Refresh this long before expiry, so a forwarded request never carries a token about to lapse. */
const REFRESH_MARGIN_SECONDS = 60;
/** Used when the token response omits expires_in. */
const DEFAULT_EXPIRES_IN_SECONDS = 300;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function plainUrl(value: unknown, protocols: readonly string[]): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (!protocols.includes(url.protocol) || url.username || url.password || url.hash || url.search) return null;
  return url.toString();
}

/** Validate the parsed contents of PAPERCLIP_RUN_MCP_SERVERS_FILE. */
export function parseRunMcpServersFile(document: unknown): RunMcpServersConfigResult {
  const invalid = (error: string): RunMcpServersConfigResult => ({
    status: "invalid",
    error: `${RUN_MCP_SERVERS_FILE_ENV}: ${error}`,
  });
  if (!isRecord(document) || !Array.isArray(document.servers)) {
    return invalid('expected an object with a "servers" array');
  }
  const extraRootKeys = Object.keys(document).filter((key) => key !== "servers");
  if (extraRootKeys.length > 0) return invalid(`unknown key "${extraRootKeys[0]}"`);
  if (document.servers.length === 0) return invalid("list at least one server, or unset the variable");

  const servers: RunMcpServerConfig[] = [];
  const names = new Set<string>();
  for (const [index, entry] of document.servers.entries()) {
    const at = `servers[${index}]`;
    if (!isRecord(entry)) return invalid(`${at} must be an object`);
    const unknown = Object.keys(entry).find((key) => !ENTRY_KEYS.has(key));
    if (unknown) return invalid(`${at} has unknown key "${unknown}"`);
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!NAME.test(name)) return invalid(`${at}.name must be lowercase letters, digits and dashes`);
    if (names.has(name)) return invalid(`server name "${name}" is listed more than once`);
    names.add(name);
    const url = plainUrl(entry.url, ["http:", "https:"]);
    if (!url) return invalid(`${at}.url must be an http(s) URL without credentials, query or fragment`);
    const companyIds = Array.isArray(entry.companyIds)
      ? entry.companyIds.map((id) => (typeof id === "string" ? id.trim().toLowerCase() : ""))
      : [];
    if (companyIds.length === 0 || !companyIds.every((id) => UUID.test(id))) {
      return invalid(`${at}.companyIds must list company UUIDs`);
    }
    // Explicit allowlist: an empty or missing list is an error, not "everyone".
    const agents = Array.isArray(entry.agents) ? entry.agents : [];
    const agentUrlKeys = agents.map((key) => (typeof key === "string" ? normalizeAgentUrlKey(key) : null));
    if (agents.length === 0 || agentUrlKeys.some((key, i) => key === null || key !== agents[i])) {
      return invalid(`${at}.agents must list agent URL keys (lowercase, dashes), for example "cycle-time-engineer"`);
    }
    // The client secret travels to the token endpoint, so only over TLS.
    const tokenUrl = plainUrl(entry.tokenUrl, ["https:"]);
    if (!tokenUrl) return invalid(`${at}.tokenUrl must be an https URL without credentials, query or fragment`);
    const clientId = typeof entry.clientId === "string" ? entry.clientId.trim() : "";
    if (!clientId) return invalid(`${at}.clientId is required`);
    const clientSecretFile = typeof entry.clientSecretFile === "string" ? entry.clientSecretFile.trim() : "";
    if (!clientSecretFile || !path.isAbsolute(clientSecretFile)) {
      return invalid(`${at}.clientSecretFile must be an absolute file path`);
    }
    const scopes = typeof entry.scope === "string" ? entry.scope.trim().split(/\s+/).filter(Boolean) : [];
    if (scopes.length === 0 || !scopes.every((scope) => SCOPE_TOKEN.test(scope))) {
      return invalid(`${at}.scope must list one or more OAuth scopes`);
    }
    servers.push({
      name, url, companyIds: new Set(companyIds), agentUrlKeys: new Set(agentUrlKeys as string[]),
      tokenUrl, clientId, clientSecretFile, scopes,
    });
  }
  return { status: "enabled", servers };
}

export function readRunMcpServersConfig(
  env: NodeJS.ProcessEnv = process.env,
  readConfigFile: (file: string) => string = (file) => readFileSync(file, "utf8"),
): RunMcpServersConfigResult {
  const file = env[RUN_MCP_SERVERS_FILE_ENV]?.trim() ?? "";
  if (!file) return { status: "disabled" };
  let text: string;
  try {
    text = readConfigFile(file);
  } catch {
    return { status: "invalid", error: `${RUN_MCP_SERVERS_FILE_ENV}: cannot read ${file}` };
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return { status: "invalid", error: `${RUN_MCP_SERVERS_FILE_ENV}: ${file} is not valid JSON` };
  }
  return parseRunMcpServersFile(document);
}

/**
 * Fail closed before serving: an invalid file, or an unreadable or empty client
 * secret, throws. Messages name files, never their contents.
 */
export async function checkRunMcpServersConfigAtStartup(
  env: NodeJS.ProcessEnv = process.env,
  deps: {
    readConfigFile?: (file: string) => string;
    readSecretFile?: (file: string) => Promise<string>;
  } = {},
): Promise<{ status: "disabled" } | { status: "enabled"; servers: string[] }> {
  const readSecretFile = deps.readSecretFile ?? ((file: string) => readFile(file, "utf8"));
  const result = readRunMcpServersConfig(env, deps.readConfigFile);
  if (result.status === "disabled") return result;
  if (result.status === "invalid") throw new Error(`Run MCP server configuration is invalid: ${result.error}`);
  for (const server of result.servers) {
    let secret: string;
    try {
      secret = await readSecretFile(server.clientSecretFile);
    } catch {
      throw new Error(`${RUN_MCP_SERVERS_FILE_ENV} server "${server.name}": cannot read ${server.clientSecretFile}`);
    }
    if (secret.trim() === "") {
      throw new Error(`${RUN_MCP_SERVERS_FILE_ENV} server "${server.name}": ${server.clientSecretFile} is empty`);
    }
  }
  return { status: "enabled", servers: result.servers.map((server) => server.name) };
}

export function runMcpServerApplies(
  server: RunMcpServerConfig,
  input: { companyId: string; agentUrlKey: string },
): boolean {
  return server.companyIds.has(input.companyId.trim().toLowerCase()) && server.agentUrlKeys.has(input.agentUrlKey);
}

/**
 * The run's MCP servers: this server's proxy route for each applicable entry,
 * with the run's own agent JWT as bearer. No upstream token is involved here.
 */
export function runMcpServersForRun(
  servers: readonly RunMcpServerConfig[],
  input: { companyId: string; agentUrlKey: string; runToken: string | null; apiBaseUrl: string | null },
): AdapterRuntimeMcpServer[] {
  if (!input.runToken || !input.apiBaseUrl) return [];
  const base = input.apiBaseUrl.replace(/\/+$/, "");
  return servers
    .filter((server) => runMcpServerApplies(server, input))
    .map((server) => ({
      name: server.name,
      url: `${base}${RUN_MCP_ROUTE_PREFIX}${server.name}`,
      token: input.runToken!,
      connectionId: `run-mcp:${server.name}`,
      startupTimeoutSec: RUN_MCP_STARTUP_TIMEOUT_SEC,
    }));
}

export type RunMcpTokenDeps = {
  fetch?: typeof fetch;
  readSecretFile?: (file: string) => Promise<string>;
  timeoutMs?: number;
  now?: () => number;
};

/** RFC 6749 §2.3.1: form-encode both parts before Basic encoding. */
function basicCredentials(clientId: string, secret: string): string {
  const encode = (value: string) => encodeURIComponent(value).replace(/%20/g, "+");
  return Buffer.from(`${encode(clientId)}:${encode(secret)}`).toString("base64");
}

export type RunMcpTokenResult = { token: string; expiresInSeconds: number } | { reason: string };

export async function requestRunMcpToken(server: RunMcpServerConfig, deps: RunMcpTokenDeps = {}): Promise<RunMcpTokenResult> {
  const readSecretFile = deps.readSecretFile ?? ((file: string) => readFile(file, "utf8"));
  let secret: string;
  try {
    // Read per request so a rotated Secret is picked up without a restart.
    secret = (await readSecretFile(server.clientSecretFile)).trim();
  } catch {
    return { reason: "client_secret_unavailable" };
  }
  if (!secret) return { reason: "client_secret_unavailable" };
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(server.tokenUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicCredentials(server.clientId, secret)}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: server.scopes.join(" ") }).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(deps.timeoutMs ?? TOKEN_TIMEOUT_MS),
    });
  } catch {
    return { reason: "token_endpoint_unreachable" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { reason: `token_endpoint_status_${response.status}` };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { reason: "token_response_invalid" };
  }
  if (
    !isRecord(body) ||
    typeof body.access_token !== "string" ||
    !body.access_token ||
    typeof body.token_type !== "string" ||
    body.token_type.toLowerCase() !== "bearer"
  ) {
    return { reason: "token_response_invalid" };
  }
  // Without the requested scope (for example, the grant was revoked) the
  // upstream would only answer 403.
  if (typeof body.scope === "string") {
    const granted = new Set(body.scope.split(/\s+/));
    if (!server.scopes.every((scope) => granted.has(scope))) return { reason: "scope_not_granted" };
  }
  const expiresIn = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : DEFAULT_EXPIRES_IN_SECONDS;
  return { token: body.access_token, expiresInSeconds: expiresIn };
}

/** Retry delays after consecutive failed token requests: 1 s, 2 s, 4 s, 8 s, then every 10 s. */
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 10_000;
/**
 * How long a request with no usable token waits for the token endpoint to
 * recover before answering 503. Covers a single-replica Keycloak restart (the
 * 2026-12-04 one returned 503 for 62 s). Clients must allow MCP startup to
 * take this long: see RUN_MCP_STARTUP_TIMEOUT_SEC.
 */
export const RUN_MCP_COLD_TOKEN_WAIT_MS = 90_000;

export type RunMcpTokenCacheDeps = RunMcpTokenDeps & {
  /** Called when obtaining a token fails, including background refreshes that a cached token covers. */
  onRefreshFailed?: (server: RunMcpServerConfig, reason: string, servingCachedToken: boolean) => void;
  /** Named deadlines for renewals and retries; defaults to a shared-lifecycle work scheduler stopped by stop(). */
  scheduler?: Pick<ReturnType<typeof createWorkScheduler>, "schedule" | "cancel" | "stop">;
  /**
   * Whether a run that used a server is still live. Checked at a renewal or
   * retry deadline, before contacting the token endpoint, so a run whose end
   * was missed cannot keep renewal going. Without it, only release() ends demand.
   */
  isRunLive?: (runId: string) => Promise<boolean>;
  /** Wait used by a request with no usable token; defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Overrides RUN_MCP_COLD_TOKEN_WAIT_MS. */
  coldWaitMs?: number;
};

type TokenState = {
  token: { value: string; refreshAt: number; usableUntil: number } | null;
  /** No token request starts before this time (backoff after a failure). */
  nextAttemptAt: number;
  failures: number;
  lastFailure: string | null;
  pending: Promise<RunMcpTokenResult> | null;
  /** Live runs that used this server: the only reason to renew or retry without a request. */
  runs: Set<string>;
  /** The registered renewal/retry deadline, if any. */
  deadline: number | null;
};

/**
 * The server's upstream access token per configured server. It is the
 * server's credential and never leaves this process.
 *
 * The token is renewed at half its lifetime and used until shortly before it
 * expires (60 s margin), so with a 15 min token an identity provider outage
 * of up to 390 s that starts after a renewal never reaches a run: a failed
 * renewal keeps serving the cached token.
 *
 * Renewal and retries without traffic are owed only to live runs. Each
 * request names its run; while a run that used a server is live, the next
 * renewal (or, after a failure, the next retry) is a named deadline on the
 * work scheduler, so a run's quiet stretch does not leave the cache cold.
 * release(runId) at the run's end, or a deadline that finds none of the
 * server's runs live, cancels it: with no live run the cache makes no token
 * requests and holds no deadline, and the next request reactivates it.
 *
 * Failed requests back off (1 s doubling to 10 s); deadlines and incoming
 * requests both honour the next-attempt time, so traffic during an outage does
 * not add token requests. A request with no usable token (a new process, an
 * upstream not yet used, a quiet period longer than the token, or an outage
 * longer than the above) waits on those retries for up to
 * RUN_MCP_COLD_TOKEN_WAIT_MS before answering. One token request per server
 * is in flight at a time. stop() cancels every deadline; afterwards only
 * requests obtain tokens.
 */
export function createRunMcpTokenCache(deps: RunMcpTokenCacheDeps = {}) {
  const now = deps.now ?? (() => Date.now());
  const scheduler = deps.scheduler ?? createWorkScheduler();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const coldWaitMs = deps.coldWaitMs ?? RUN_MCP_COLD_TOKEN_WAIT_MS;
  const states = new Map<string, TokenState>();
  const servers = new Map<string, RunMcpServerConfig>();
  let stopped = false;

  // A live run can outlast a config reload. Keep tokens, retries and
  // scheduled renewals isolated by the actual upstream and OAuth grant.
  const cacheKey = (server: RunMcpServerConfig) => JSON.stringify([
    server.name, server.url, server.tokenUrl, server.clientId, server.clientSecretFile, server.scopes,
  ]);
  const stateOf = (server: RunMcpServerConfig) => {
    const key = cacheKey(server);
    servers.set(key, server);
    let state = states.get(key);
    if (!state) {
      state = { token: null, nextAttemptAt: 0, failures: 0, lastFailure: null, pending: null, runs: new Set(), deadline: null };
      states.set(key, state);
    }
    return state;
  };
  const deadlineKey = (server: RunMcpServerConfig) => `run-mcp-token:${cacheKey(server)}`;
  const usable = (state: TokenState) => (state.token && now() < state.token.usableUntil ? state.token : null);
  const served = (token: NonNullable<TokenState["token"]>): RunMcpTokenResult =>
    ({ token: token.value, expiresInSeconds: (token.usableUntil - now()) / 1000 });
  const disarm = (server: RunMcpServerConfig, state: TokenState) => {
    if (state.deadline === null) return;
    state.deadline = null;
    scheduler.cancel(deadlineKey(server));
  };
  /** Register the next renewal or retry, but only while a live run is owed one. */
  const arm = (server: RunMcpServerConfig, state: TokenState) => {
    if (stopped || state.runs.size === 0) return disarm(server, state);
    if (state.pending) return; // its settlement arms the next deadline
    const at = Math.max(state.token ? state.token.refreshAt : now(), state.nextAttemptAt);
    if (state.deadline === at) return;
    state.deadline = at;
    scheduler.schedule(deadlineKey(server), at, () => {
      if (state.deadline !== at) return;
      state.deadline = null;
      void due(server, state);
    });
  };
  /** A deadline: drop runs that have ended, then renew or retry for the rest. */
  const due = async (server: RunMcpServerConfig, state: TokenState) => {
    if (deps.isRunLive && state.runs.size > 0) {
      const runIds = [...state.runs];
      const live = await Promise.all(runIds.map((runId) => deps.isRunLive!(runId).catch(() => true)));
      runIds.forEach((runId, i) => { if (!live[i]) state.runs.delete(runId); });
    }
    if (stopped || state.runs.size === 0 || state.deadline !== null) return;
    // Fired before the backoff elapsed: arm() registers the remainder.
    const flight = refresh(server);
    if (flight) flight.catch(() => undefined);
    else arm(server, state);
  };
  /** Starts a token request unless one is in flight or the backoff has not elapsed. */
  const refresh = (server: RunMcpServerConfig): Promise<RunMcpTokenResult> | null => {
    const state = stateOf(server);
    if (state.pending) return state.pending;
    if (now() < state.nextAttemptAt) return null;
    disarm(server, state);
    const flight = requestRunMcpToken(server, deps).then((result): RunMcpTokenResult => {
      if ("token" in result) {
        const margin = Math.min(REFRESH_MARGIN_SECONDS, result.expiresInSeconds / 2);
        const issuedAt = now();
        state.token = {
          value: result.token,
          refreshAt: issuedAt + (result.expiresInSeconds / 2) * 1000,
          usableUntil: issuedAt + (result.expiresInSeconds - margin) * 1000,
        };
        state.failures = 0;
        state.nextAttemptAt = 0;
        state.lastFailure = null;
        return result;
      }
      const hit = usable(state);
      if (!hit) state.token = null;
      state.failures += 1;
      state.lastFailure = result.reason;
      const delay = Math.min(RETRY_BASE_MS * 2 ** (state.failures - 1), RETRY_MAX_MS);
      state.nextAttemptAt = now() + delay;
      deps.onRefreshFailed?.(server, result.reason, hit !== null);
      return hit ? served(hit) : result;
    }).finally(() => {
      state.pending = null;
      arm(server, state);
    });
    state.pending = flight;
    return flight;
  };

  return {
    /** The upstream token for a request of run `runId` (omitted only by callers outside a run). */
    async get(server: RunMcpServerConfig, runId?: string): Promise<RunMcpTokenResult> {
      const state = stateOf(server);
      if (runId && !stopped) state.runs.add(runId);
      const hit = usable(state);
      if (hit) {
        // Renew in the background; this request keeps the still-valid token.
        if (now() >= hit.refreshAt) refresh(server)?.catch(() => undefined);
        arm(server, state);
        return served(hit);
      }
      // No usable token: wait on the shared retries, bounded.
      const deadline = now() + coldWaitMs;
      for (;;) {
        const flight = refresh(server);
        if (flight) {
          const result = await flight;
          if ("token" in result) return result;
        }
        const current = usable(state);
        if (current) return served(current);
        if (now() >= deadline || state.nextAttemptAt >= deadline) {
          return { reason: state.lastFailure ?? "token_endpoint_unreachable" };
        }
        await sleep(Math.max(0, state.nextAttemptAt - now()));
      }
    },
    /** Drop a token the upstream rejected; the next request obtains a new one. */
    invalidate(server: RunMcpServerConfig, token: string) {
      const state = states.get(cacheKey(server));
      if (state?.token?.value === token) state.token = null;
    },
    /** A run ended: servers no live run uses stop renewing and retrying. */
    release(runId: string) {
      for (const [key, state] of states) {
        if (state.runs.delete(runId) && state.runs.size === 0) disarm(servers.get(key)!, state);
      }
    },
    /** Shutdown: cancel every renewal and retry deadline. */
    stop() {
      stopped = true;
      for (const [key, state] of states) {
        state.runs.clear();
        disarm(servers.get(key)!, state);
      }
      scheduler.stop();
    },
  };
}

let sharedTokenCache: ReturnType<typeof createRunMcpTokenCache> | null = null;

/**
 * Process-wide upstream token cache, shared by the proxy route and readiness
 * checks so a readiness check reuses the route's token instead of minting one.
 */
export function sharedRunMcpTokenCache(): ReturnType<typeof createRunMcpTokenCache> {
  sharedTokenCache ??= createRunMcpTokenCache();
  return sharedTokenCache;
}

type RunMcpServersFileDeps = {
  /** Identity of the file's current contents, or null when it can't be read. */
  statConfigFile?: (file: string) => string | null;
  readConfigFile?: (file: string) => string;
  logError?: (message: string) => void;
};

function statSignature(file: string): string | null {
  try {
    // stat follows the ConfigMap's `..data` symlink, so an update changes
    // the inode and mtime even when the size stays the same.
    const stat = statSync(file);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return null;
  }
}

/**
 * The configured servers, re-read whenever the file changes (one `stat` per
 * call), so an edit to a directory-mounted ConfigMap applies without a
 * restart. The startup check has already validated the file; a later invalid
 * or unreadable file keeps the last good list and logs once per change.
 */
export function createRunMcpServersSource(
  env: NodeJS.ProcessEnv = process.env,
  deps: RunMcpServersFileDeps = {},
) {
  const statConfigFile = deps.statConfigFile ?? statSignature;
  const logError = deps.logError ?? ((message: string) => logger.error(message));
  let current: { file: string; signature: string | null; servers: readonly RunMcpServerConfig[] } | null = null;
  return (): readonly RunMcpServerConfig[] => {
    const file = env[RUN_MCP_SERVERS_FILE_ENV]?.trim() ?? "";
    if (!file) return [];
    const signature = statConfigFile(file);
    if (current && current.file === file && current.signature === signature) return current.servers;
    const result = readRunMcpServersConfig(env, deps.readConfigFile);
    if (result.status === "enabled") {
      if (current) logger.info({ servers: result.servers.map((server) => server.name) }, `${RUN_MCP_SERVERS_FILE_ENV}: reloaded`);
      current = { file, signature, servers: result.servers };
    } else {
      logError(`${RUN_MCP_SERVERS_FILE_ENV}: keeping the last good servers: ${result.status === "invalid" ? result.error : "disabled"}`);
      current = { file, signature, servers: current?.servers ?? [] };
    }
    return current.servers;
  };
}

let defaultSource: (() => readonly RunMcpServerConfig[]) | null = null;

/** Servers configured for this process; see createRunMcpServersSource. */
export function configuredRunMcpServers(): readonly RunMcpServerConfig[] {
  defaultSource ??= createRunMcpServersSource();
  return defaultSource();
}

export function resetRunMcpServersCacheForTests(): void {
  defaultSource = null;
}
