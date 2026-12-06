/**
 * Naming the cause when a Sandbox's pod is gone (APP-1691).
 *
 * The controller deletes a Sandbox (and its pod) at `spec.shutdownTime`. Every
 * later exec on the lease then fails at the WebSocket upgrade with HTTP 404
 * within seconds. Without a cause, that reads like a hung command or a long
 * timeout; this module says what happened instead: the Sandbox expired at a
 * known time, or it was deleted.
 */

import type { KubeClients } from "./kube-client.js";
import { SANDBOX_GROUP, SANDBOX_PLURAL, SANDBOX_VERSION } from "./sandbox-cr-orchestrator.js";

function isNotFound(err: unknown): boolean {
  const record = err as { code?: number; statusCode?: number } | null;
  return (record?.code ?? record?.statusCode) === 404;
}

/**
 * True when an exec failed because the API server has no such pod: the
 * WebSocket upgrade is refused with HTTP 404 (the `ws` client reports
 * "Unexpected server response: 404"), or the client error carries code 404.
 */
export function isExecPodNotFoundError(err: unknown): boolean {
  if (isNotFound(err)) return true;
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /\bUnexpected server response: 404\b/.test(message);
}

function parsePastTime(value: unknown, nowMs: number): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms <= nowMs ? new Date(ms).toISOString() : null;
}

/**
 * The parenthesised cause for a Sandbox whose pod no longer exists, for
 * example `(Sandbox expired at 2026-12-01T12:42:10.000Z)` or
 * `(Sandbox expired or was deleted)`.
 *
 * Reads the Sandbox's live `spec.shutdownTime` first. When the Sandbox itself
 * is gone (the controller's `shutdownPolicy: Delete`), falls back to the
 * shutdown time the lease recorded at acquire, but only for a lease whose
 * deadline is not renewed while in use: a renewed deadline makes the recorded
 * value stale. Never throws; an API error yields the generic cause.
 */
export async function describeGoneSandboxCause(input: {
  clients: KubeClients;
  namespace: string;
  sandboxName: string;
  leaseMetadata: Record<string, unknown> | null | undefined;
  nowMs?: number;
}): Promise<string> {
  const nowMs = input.nowMs ?? Date.now();
  const generic = "(Sandbox expired or was deleted)";
  let sandbox: { spec?: { shutdownTime?: unknown } } | null;
  try {
    sandbox = (await input.clients.custom.getNamespacedCustomObject({
      group: SANDBOX_GROUP,
      version: SANDBOX_VERSION,
      namespace: input.namespace,
      plural: SANDBOX_PLURAL,
      name: input.sandboxName,
    })) as { spec?: { shutdownTime?: unknown } };
  } catch (err) {
    if (!isNotFound(err)) return generic;
    sandbox = null;
  }
  if (sandbox) {
    const expiredAt = parsePastTime(sandbox.spec?.shutdownTime, nowMs);
    return expiredAt ? `(Sandbox expired at ${expiredAt})` : generic;
  }
  const renewed = input.leaseMetadata?.renewShutdownTime === true;
  const recordedExpiry = renewed ? null : parsePastTime(input.leaseMetadata?.shutdownTime, nowMs);
  return recordedExpiry
    ? `(Sandbox expired at ${recordedExpiry} and was deleted)`
    : generic;
}
