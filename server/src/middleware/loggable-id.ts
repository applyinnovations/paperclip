import { isUuidLike } from "@paperclipai/shared";

const LOGGABLE_OPAQUE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// Ids in the assignment scope can come from the request (assigneeUserId and
// some assigneeAgentId inputs are unvalidated strings), and actor.runId is
// copied verbatim from X-Paperclip-Run-Id for agent keys. Only well-formed ids
// enter the security event; anything else is logged as null.
export function loggableUuid(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value !== value.trim() || !isUuidLike(value)) return null;
  return value;
}

export function loggableOpaqueId(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !LOGGABLE_OPAQUE_ID_RE.test(value)) return null;
  return value;
}
