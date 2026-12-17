import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { Router, type Request, type RequestHandler, type Response } from "express";
import { beginDownload, type DownloadContext } from "./download-context.js";
import { loggableOpaqueId, loggableUuid } from "./loggable-id.js";
import { logger } from "./logger.js";

const credentials = {
  mcp_file: ["mcp", "mcp_ticket"],
  runner_attachment: ["runner", "runner_grant"],
  computer_transfer: ["computer_grant", "computer_grant"],
  customer_success_read: ["cloud_support", "cloud_permit"],
  invite_logo: ["invite", "invite_token"],
} as const;

type ObjectParam = "assetId" | "attachmentId" | "companyId" | "runId" | "id" | "issueId"
  | "transferId" | "traceId" | "revisionId" | "operationId" | "skillId";

// Use only literal patterns, including the mount prefix. Never interpolate
// baseUrl, which can itself contain a credential on parameterized mounts.
export const downloadRoutes = [
  ["get", "/api/assets/:assetId/content", "asset", "assetId"],
  ["get", "/api/attachments/:attachmentId/content", "issue_attachment", "attachmentId"],
  ["get", "/api/invites/:token/logo", "invite_logo"],
  ["get", "/api/companies/:companyId/audit/agent-actions.csv", "agent_audit_csv"],
  ["get", "/api/heartbeat-runs/:runId/provider-trace/download", "provider_trace", "runId"],
  ["get", "/api/heartbeat-runs/:runId/provider-trace", "provider_trace_view", "runId"],
  ["get", "/api/agents/:id/instructions-bundle/file", "agent_instruction_file", "id"],
  ["get", "/api/issues/:issueId/file-resources/content", "workspace_file", "issueId"],
  ["get", "/mcp/files/download", "mcp_file"],
  ["get", "/mcp/runner/files/download", "mcp_file"],
  ["get", "/api/computer-transfers/:transferId/content", "computer_transfer", "transferId"],
  ["get", "/api/runtime/runner/attachment", "runner_attachment"],
  ["get", "/api/companies/:companyId/decision-training/export.jsonl", "decision_training_export"],
  ["post", "/api/companies/:companyId/export", "company_export", "companyId"],
  ["post", "/api/companies/:companyId/exports", "company_export", "companyId"],
  ["post", "/api/companies/:companyId/exports/preview", "company_export", "companyId"],
  ["get", "/api/feedback-traces/:traceId/bundle", "feedback_trace", "traceId"],
  ["get", "/api/feedback-traces/:traceId", "feedback_trace", "traceId"],
  ["get", "/api/issues/:id/feedback-traces", "feedback_trace"],
  ["get", "/api/companies/:companyId/feedback-traces", "feedback_trace"],
  ["get", "/api/issues/:id/documents/:key", "issue_document"],
  ["get", "/api/issues/:id/documents/:key/revisions/:revisionId", "issue_document", "revisionId"],
  ["get", "/api/companies/:companyId/issue-documents", "issue_document_batch"],
  ["post", "/api/customer-success/v1/read", "customer_success_read"],
  ["post", "/api/customer-success/v1/read-v2", "customer_success_read"],
  ["post", "/api/customer-success/v1/read-v3", "customer_success_read"],
  ["get", "/api/heartbeat-runs/:runId/log", "run_log", "runId"],
  ["get", "/api/workspace-operations/:operationId/log", "run_log", "operationId"],
  ["get", "/api/agents/me/mcp-skills/:skillId/files", "mcp_skill_file", "skillId"],
  ["get", "/api/companies/:companyId/skills/:skillId/files", "company_skill_file", "skillId"],
] as const satisfies readonly (readonly ["get" | "post", string, string, ObjectParam?])[];

type ObjectType = typeof downloadRoutes[number][2];

let eventsSinceLast = 0;
let deniedSinceLast = 0;

// A signal is due even on a completely idle server. No DB or queue scan.
export function startDownloadAuditHeartbeat() {
  const timer = setInterval(() => {
    logger.info({ event: "audit.download.heartbeat", eventsSinceLast, deniedSinceLast }, "download audit heartbeat");
    eventsSinceLast = deniedSinceLast = 0;
  }, 300_000);
  timer.unref?.();
  return () => clearInterval(timer);
}

function outcomeFor(status: number, aborted: boolean, denied = false) {
  if (aborted) return "aborted";
  if (status === 401 || status === 403 || denied) return "denied";
  if (status === 404) return "not_found";
  if (status === 416) return "range_not_satisfiable";
  return status >= 400 ? "error" : "success";
}

function attribution(req: Request, type: ObjectType, context: DownloadContext) {
  const special = type in credentials ? credentials[type as keyof typeof credentials] : null;
  const actor = special ? undefined : req.actor;
  const actorType = special?.[0] ?? actor?.type ?? "none";
  const actorCompanyId = loggableUuid(actorType === "agent" ? actor?.companyId : null);
  const actorAgentId = loggableUuid(context.agentId ?? actor?.agentId);
  const actorUserId = loggableOpaqueId(context.userId ?? actor?.userId);
  const session = context.sessionId ?? actor?.sessionId;
  const ip = req.ip;
  return {
    companyId: loggableUuid(context.companyId) ?? actorCompanyId,
    actorCompanyId,
    actorType,
    actorId: actorType === "cloud_support" ? loggableOpaqueId(context.subject)
      : actorType === "agent" || actorType === "runner" ? actorAgentId : actorUserId,
    actorAgentId,
    actorUserId,
    onBehalfOfUserId: loggableOpaqueId(actor?.onBehalfOfUserId),
    authSource: special?.[1] ?? actor?.source ?? "none",
    agentApiKeyId: actorType === "agent" ? loggableUuid(actor?.keyId) : null,
    sessionRef: session ? createHash("sha256").update(session).digest("hex").slice(0, 16) : null,
    clientIp: ip && isIP(ip) ? ip : null,
    runId: loggableUuid(context.runId ?? actor?.runId),
  };
}

function chunkSize([chunk, encoding]: unknown[]) {
  if (typeof chunk === "string") return Buffer.byteLength(chunk, typeof encoding === "string" ? encoding as BufferEncoding : undefined);
  return chunk instanceof Uint8Array ? chunk.byteLength : 0;
}

function observe(req: Request, res: Response, route: string, objectType: ObjectType, context: DownloadContext) {
  const start = performance.now();
  beginDownload(res, context);
  let bytes = 0;
  const { write, end } = res;
  res.write = ((...args: unknown[]) => {
    if (!res.destroyed && !res.writableEnded) bytes += chunkSize(args);
    return Reflect.apply(write, res, args);
  }) as typeof write;
  res.end = ((...args: unknown[]) => {
    if (!res.destroyed && !res.writableEnded) bytes += chunkSize(args);
    return Reflect.apply(end, res, args);
  }) as typeof end;

  function record(aborted: boolean) {
    res.off("close", close);
    res.off("finish", finish);
    const status = res.statusCode;
    const outcome = outcomeFor(status, aborted, context.denied);
    const success = outcome === "success";
    const bodyBytes = success ? context.serializedBytes ?? bytes : bytes;
    eventsSinceLast++;
    if (outcome === "denied") deniedSinceLast++;
    logger[success ? "info" : "warn"]({
      event: "audit.download", outcome, status, objectType,
      objectId: loggableOpaqueId(context.objectId),
      objectCount: context.objectCount,
      issueId: loggableUuid(context.issueId),
      ...attribution(req, objectType, context),
      route, method: req.method,
      bytes: status >= 400 || req.method === "HEAD" ? 0 : bodyBytes,
      range: status === 206,
      durationMs: Math.round(performance.now() - start),
    }, "download audited");
  }
  const close = () => record(true);
  const finish = () => record(false);
  res.once("close", close);
  res.once("finish", finish);
}

// Mount ahead of parsers, compression, authentication and router.param.
// This also keeps counting after apiCompression restores its write hooks.
export function downloadAuditRoutes(): RequestHandler {
  const router = Router();
  for (const [method, route, type, param] of downloadRoutes) {
    router[method](route, (req, res, next) => {
      if (type === "agent_instruction_file" && req.query.download !== "true") return next();
      const params = req.params as Record<string, string>;
      const batch = type === "issue_document_batch" || type === "agent_audit_csv"
        || type === "decision_training_export" || (type === "feedback_trace" && !param);
      observe(req, res, route, type, {
        objectCount: batch ? 0 : undefined,
        companyId: params.companyId,
        objectId: param ? params[param] : null,
        issueId: params.issueId ?? (route.startsWith("/api/issues/") ? params.id : null),
        runId: params.runId,
      });
      next();
    });
  }
  // Express routers can automatically answer OPTIONS. Leave that to the
  // actual route so its method list and access policies remain authoritative.
  return (req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "POST") router(req, res, next);
    else next();
  };
}
