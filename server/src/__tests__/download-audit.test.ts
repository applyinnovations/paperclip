import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import { parseSync, Visitor } from "oxc-parser";
import request from "supertest";
import { afterEach, expect, it, vi } from "vitest";
import { apiCompression } from "../middleware/api-compression.js";
import { downloadAuditRoutes, downloadRoutes, startDownloadAuditHeartbeat } from "../middleware/download-audit.js";
import { logger } from "../middleware/logger.js";
import { getAccessibleResource } from "../routes/authz.js";

const company = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const agent = "33333333-3333-4333-8333-333333333333";
const asset = "/api/assets/44444444-4444-4444-8444-444444444444/content";

function fixture() {
  const app = express();
  app.use(downloadAuditRoutes());
  app.use("/api", apiCompression());
  app.use((req, _res, next) => {
    req.actor = { type: "agent", companyId: company, agentId: agent, source: "agent_key",
      keyId: other, runId: "secret.run", onBehalfOfUserId: "person" };
    next();
  });
  return app;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("reports both tenants even when getAccessibleResource masks a cross-company read", async () => {
  const warn = vi.spyOn(logger, "warn");
  const app = fixture();
  app.get(asset, async (req, res) => {
    await getAccessibleResource(req, res, { companyId: other }, "sensitive-error");
  });
  await request(app).get(asset).expect(404);
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    actorType: "agent", actorId: agent, actorCompanyId: company, companyId: other,
    agentApiKeyId: other, onBehalfOfUserId: "person", runId: null, outcome: "not_found", bytes: 0,
  }), "download audited");
  expect(JSON.stringify(warn.mock.calls)).not.toContain("sensitive-error");
});

it("starts and stops the audit heartbeat with a numeric interval handle", () => {
  vi.spyOn(globalThis, "setInterval").mockReturnValueOnce(1 as unknown as ReturnType<typeof setInterval>);
  const clear = vi.spyOn(globalThis, "clearInterval").mockImplementationOnce(() => {});

  const stop = startDownloadAuditHeartbeat();
  stop();
  expect(clear).toHaveBeenCalledExactlyOnceWith(1);
});

it("unrefs the audit heartbeat so it does not keep Node running", () => {
  const interval = vi.spyOn(globalThis, "setInterval");
  const stop = startDownloadAuditHeartbeat();
  try {
    expect(interval.mock.results[0].value.hasRef()).toBe(false);
  } finally {
    stop();
  }
});

it("counts completions and thrown denials once per five-minute window, including idle windows", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const stop = startDownloadAuditHeartbeat();
  vi.advanceTimersByTime(300_000);
  const info = vi.spyOn(logger, "info");
  const warn = vi.spyOn(logger, "warn");
  const app = fixture();
  app.get(asset, (req, res) => {
    if (req.query.deny) throw new Error("secret-error");
    res.write("one");
    res.end("é");
  });
  const deny: express.ErrorRequestHandler = (_err, _req, res, _next) => { res.status(403).send("forbidden"); };
  app.use(deny);
  await request(app).get(asset).expect(200);
  await request(app).get(asset + "?deny=true").expect(403);
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    outcome: "denied", bytes: 0, actorCompanyId: company, companyId: company,
  }), "download audited");
  expect(info).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ bytes: 5 }), "download audited");
  vi.advanceTimersByTime(600_000);
  stop();
  vi.advanceTimersByTime(300_000);
  expect(info.mock.calls.slice(1)).toEqual([
    [{ event: "audit.download.heartbeat", eventsSinceLast: 2, deniedSinceLast: 1 }, "download audit heartbeat"],
    [{ event: "audit.download.heartbeat", eventsSinceLast: 0, deniedSinceLast: 0 }, "download audit heartbeat"],
  ]);
});

it("counts only written chunks on early close", async () => {
  const warn = vi.spyOn(logger, "warn");
  const app = fixture();
  app.get(asset, (_req, res) => {
    res.set("Content-Length", "999");
    res.write("abcd", () => res.destroy());
  });
  await expect(request(app).get(asset)).rejects.toThrow();
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: "aborted", bytes: 4 }), "download audited");
});

it("uses serialized JSON size and hashes sessions without logging document keys", async () => {
  const info = vi.spyOn(logger, "info");
  const app = fixture();
  app.get("/api/issues/:id/documents/:key", (req, res) => {
    req.actor = { type: "board", source: "session", userId: "alice", sessionId: "private-session" };
    res.json({ body: "ø".repeat(10000) });
  });
  const response = await request(app).get("/api/issues/" + other + "/documents/secret-key").set("Accept-Encoding", "gzip");
  expect(response.headers["content-encoding"]).toBe("gzip");
  expect(info).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    bytes: Buffer.byteLength(response.text), issueId: other, objectId: null,
    sessionRef: createHash("sha256").update("private-session").digest("hex").slice(0, 16),
  }), "download audited");
  expect(JSON.stringify(info.mock.calls)).not.toMatch(/private-session|secret-key|ø/);
});

it.each([
  ["get", "/api/invites/private-token/logo", "invite_token"],
  ["get", "/api/computer-transfers/transfer/content", "computer_grant"],
  ["get", "/api/runtime/runner/attachment", "runner_grant"],
  ["get", "/mcp/runner/files/download", "mcp_ticket"],
  ["post", "/api/customer-success/v1/read-v3", "cloud_permit"],
] as const)("excludes credentials and payloads from %s %s", async (method, path, authSource) => {
  const info = vi.spyOn(logger, "info");
  const app = fixture();
  app.use((_req, res) => { res.attachment("private-name"); res.end(Buffer.from("private-data")); });
  await request(app)[method](path + "?ticket=private-ticket&path=private-query")
    .set("Authorization", "Bearer private-grant").set("Cookie", "private-cookie")
    .set("x-paperclip-cloud-inspection", "private-permit").expect(200);
  expect(info).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    authSource, actorId: null, bytes: 12,
  }), "download audited");
  expect(JSON.stringify(info.mock.calls)).not.toContain("private-");
});

it.each([[416, "range_not_satisfiable"], [503, "error"]] as const)("warns on status %i", async (status, outcome) => {
  const warn = vi.spyOn(logger, "warn");
  const app = fixture();
  app.use((_req, res) => { res.status(status).send("detail"); });
  await request(app).get(asset).expect(status);
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status, outcome, bytes: 0 }), "download audited");
});

function uncovered(file: string, source: string) {
  const signal = /\.getObject\s*\(|\.pipe\s*\(\s*res\b|pipelineToResponse\s*\(|pipeline\([^;]*?,\s*res\b|content-disposition|res\.(?:attachment|sendFile|download)\s*\(|res\.end\(body\)|\.send\(bytes\)|\.type\("application\/x-ndjson"\)\.send/gi;
  const sites = [...source.matchAll(signal)];
  if (!sites.length) return [];
  const routes: { start: number; end: number; keys: string[] }[] = [];
  const parsed = parseSync(file, source);
  expect(parsed.errors).toEqual([]);
  new Visitor({
    CallExpression(node) {
      const callee = source.slice(node.callee.start, node.callee.end);
      const method = /^(?:router|app)\.(get|post|put|patch|delete)$/.exec(callee)?.[1];
      const path = node.arguments[0];
      if (!method || !path) return;
      const raw = source.slice(path.start, path.end);
      const paths = raw === "RUNNER_ATTACHMENT_DOWNLOAD_PATH" ? ["/api/runtime/runner/attachment"]
        : raw === 'prefix + "/download"' ? ["/mcp/files/download", "/mcp/runner/files/download"]
        : ["/api" + (file === "routes/companies.ts" ? "/companies" : "") + raw.slice(1, -1)];
      routes.push({ start: node.start, end: node.end, keys: paths.map(p => method + " " + p) });
    },
  }).visit(parsed.program);
  const audited = new Set(downloadRoutes.map(([method, pattern]) => method + " " + pattern));
  return sites.flatMap(site => {
    const route = routes.find(r => r.start <= site.index && site.index < r.end);
    if (route) return route.keys.filter(key => !audited.has(key) && ![
      "get /api/agent-avatars/:version/:palette/:file", "get /api/_plugins/:pluginId/ui/*filePath",
    ].includes(key));
    // Protocol proxies forward upstream streams, not company downloads.
    if (file === "routes/posthog-proxy.ts" && source.startsWith("pipelineToResponse(upstreamRes, res)", site.index)) return [];
    if (file === "routes/run-mcp.ts" && source.slice(site.index - 110, site.index).includes("upstream.body")) return [];
    return [file + " " + site[0]];
  });
}

it("requires registration of every streaming or attachment response", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const files = readdirSync(root + "routes", { recursive: true })
    .map(String).filter(f => f.endsWith(".ts")).map(f => "routes/" + f);
  files.push("services/public-mcp/file-transfers.ts", "services/native-runtime/runner-attachment-download.ts");
  expect(files.flatMap(file => uncovered(file, readFileSync(root + file, "utf8")))).toEqual([]);
  expect(uncovered("routes/assets.ts", 'router.get("/new", (req, res) => stream.pipe(res))')).toEqual(["get /api/new"]);
});
