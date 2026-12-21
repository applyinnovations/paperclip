import type { Response } from "express";

// Only registered responses have a context. Route code supplies individual
// resolved ids, never the resource, credential, or request itself.
export interface DownloadContext {
  companyId?: string | null;
  issueId?: string | null;
  runId?: string | null;
  objectId?: string | null;
  objectCount?: number;
  agentId?: string | null;
  userId?: string | null;
  subject?: string | null;
  sessionId?: string | null;
  denied?: boolean;
  serializedBytes?: number;
}

const contexts = new WeakMap<Response, DownloadContext>();

export function beginDownload(res: Response, context: DownloadContext) {
  contexts.set(res, context);
}

export function describeDownload(res: Response, fields: DownloadContext) {
  const context = contexts.get(res);
  if (context) Object.assign(context, fields);
}
