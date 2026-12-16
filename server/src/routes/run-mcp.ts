import { Readable } from "node:stream";
import { Router, type Request, type Response } from "express";
import { and, eq } from "drizzle-orm";
import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import { deriveAgentUrlKey } from "@paperclipai/shared";
import { isHeartbeatRunTerminalStatus } from "../services/heartbeat/run-lifecycle.js";
import { logger } from "../middleware/logger.js";
import { subscribeAllCompanyLiveEvents } from "../services/live-events.js";
import {
  configuredRunMcpServers,
  createRunMcpTokenCache,
  runMcpServerApplies,
  sharedRunMcpTokenCache,
  type RunMcpServerConfig,
} from "../services/run-mcp-servers.js";

/** MCP streamable-HTTP request headers forwarded upstream; nothing else (no Authorization, Origin or cookies). */
const REQUEST_HEADERS = ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"];
const RESPONSE_HEADERS = ["content-type", "mcp-session-id", "mcp-protocol-version"];

type RunLookup = (input: { runId: string; agentId: string; companyId: string }) =>
  Promise<{ status: string; agentName: string } | null>;

export type RunMcpRouteDeps = {
  servers?: () => readonly RunMcpServerConfig[];
  lookupRun?: RunLookup;
  tokens?: Pick<ReturnType<typeof createRunMcpTokenCache>, "get" | "invalidate" | "release" | "stop">;
  fetch?: typeof fetch;
};

function deny(res: Response, status: number, error: string) {
  res.status(status).json({ error });
}

/**
 * Proxy for PAPERCLIP_RUN_MCP_SERVERS_FILE servers. Mounted after actor
 * middleware. Only an agent run's own JWT authenticates; each request
 * rechecks that the run is still active and that its company and agent are
 * allowed, so access ends with the run and an allowlist change applies at once.
 */
export function runMcpRoutes(db: Db, deps: RunMcpRouteDeps = {}) {
  const router = Router();
  const servers = deps.servers ?? (() => configuredRunMcpServers());
  const tokens = deps.tokens ?? createRunMcpTokenCache({
    fetch: deps.fetch,
    onRefreshFailed: (server, reason, servingCachedToken) => {
      logger.warn({ server: server.name, reason, servingCachedToken }, "run MCP upstream token refresh failed");
    },
    // At a renewal deadline only: one primary-key read per run still holding it.
    isRunLive: async (runId) => {
      const [row] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId)).limit(1);
      return Boolean(row) && !isHeartbeatRunTerminalStatus(row.status);
    },
  });
  // A run's terminal status event (published after its persisted transition)
  // ends that run's claim on token renewal.
  const unsubscribeRunEvents = subscribeAllCompanyLiveEvents((event) => {
    if (event.type !== "heartbeat.run.status") return;
    const { runId, status } = event.payload;
    if (typeof runId === "string" && typeof status === "string" && isHeartbeatRunTerminalStatus(status)) tokens.release(runId);
  });
  const upstreamFetch = deps.fetch ?? fetch;
  const lookupRun: RunLookup = deps.lookupRun ?? (async ({ runId, agentId, companyId }) => {
    const [row] = await db
      .select({ status: heartbeatRuns.status, agentName: agents.name })
      .from(heartbeatRuns)
      .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
      .where(and(
        eq(heartbeatRuns.id, runId),
        eq(heartbeatRuns.agentId, agentId),
        eq(heartbeatRuns.companyId, companyId),
        eq(agents.companyId, companyId),
      ))
      .limit(1);
    return row ?? null;
  });

  /**
   * The checks every request makes: an active run of an allowed agent and an
   * available upstream credential. Answers the request itself on refusal.
   */
  const authorize = async (req: Request, res: Response) => {
    const actor = req.actor;
    if (actor.type !== "agent" || actor.source !== "agent_jwt" || !actor.runId || !actor.agentId || !actor.companyId) {
      deny(res, 401, "Run MCP servers require an agent run token");
      return null;
    }
    const server = servers().find((candidate) => candidate.name === req.params.name);
    if (!server) {
      deny(res, 404, "Unknown MCP server");
      return null;
    }
    const row = await lookupRun({ runId: actor.runId, agentId: actor.agentId, companyId: actor.companyId });
    if (!row || isHeartbeatRunTerminalStatus(row.status)) {
      deny(res, 403, "The run is not active");
      return null;
    }
    const agentUrlKey = deriveAgentUrlKey(row.agentName, actor.agentId);
    if (!runMcpServerApplies(server, { companyId: actor.companyId, agentUrlKey })) {
      deny(res, 403, "This agent may not use this MCP server");
      return null;
    }
    const token = await tokens.get(server, actor.runId);
    if (!("token" in token)) {
      logger.warn({ companyId: actor.companyId, agentId: actor.agentId, runId: actor.runId, server: server.name, reason: token.reason }, "run MCP upstream token unavailable");
      deny(res, 503, `Upstream credential unavailable (${token.reason})`);
      return null;
    }
    return { actor, server, token };
  };

  const handle = async (req: Request, res: Response) => {
    const authorized = await authorize(req, res);
    if (!authorized) return;
    const { actor, server, token } = authorized;

    const headers: Record<string, string> = { Authorization: `Bearer ${token.token}` };
    for (const name of REQUEST_HEADERS) {
      const value = req.header(name);
      if (value) headers[name] = value;
    }
    let body: string | undefined;
    if (req.method === "POST") {
      const raw = (req as unknown as { rawBody?: Buffer }).rawBody;
      body = raw ? raw.toString("utf8") : JSON.stringify(req.body ?? {});
      headers["content-type"] ??= "application/json";
    }
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    let upstream: globalThis.Response;
    try {
      upstream = await upstreamFetch(server.url, { method: req.method, headers, body, redirect: "error", signal: abort.signal });
    } catch {
      if (!res.headersSent) deny(res, 502, "Upstream MCP server unreachable");
      return;
    }
    if (upstream.status === 401) tokens.invalidate(server, token.token);
    logger.info({ companyId: actor.companyId, agentId: actor.agentId, runId: actor.runId, server: server.name, method: req.method, status: upstream.status }, "run MCP request");
    res.status(upstream.status);
    for (const name of RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) res.setHeader(name, value);
    }
    res.setHeader("Cache-Control", "no-store");
    // Commit the head now: event streams must not be buffered for compression.
    res.flushHeaders();
    if (!upstream.body) return res.end();
    Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream).on("error", () => res.destroy()).pipe(res);
  };
  // Run-start probe (APP-2382): the same URL, token and checks as the MCP
  // requests, answered here without contacting the upstream server.
  const probe = async (req: Request, res: Response) => {
    if (!(await authorize(req, res))) return;
    res.setHeader("Cache-Control", "no-store");
    res.status(204).end();
  };
  const guard = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => fn(req, res).catch((error: unknown) => {
    logger.warn({ server: req.params.name, error: error instanceof Error ? error.name : "unknown" }, "run MCP proxy failed");
    if (!res.headersSent) deny(res, 500, "Run MCP proxy failed");
    else res.destroy();
  });
  const guarded = guard(handle);
  // MCP streamable HTTP: POST messages, GET event stream, DELETE session.
  router.get("/run-mcp/:name/probe", guard(probe));
  router.post("/run-mcp/:name", guarded);
  router.get("/run-mcp/:name", guarded);
  router.delete("/run-mcp/:name", guarded);
  /** Shutdown: no renewal, retry or run-event subscription outlives the app. */
  const stop = () => {
    unsubscribeRunEvents();
    tokens.stop();
  };
  return Object.assign(router, { stop });
}
