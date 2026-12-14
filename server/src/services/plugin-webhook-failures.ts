/**
 * Why a plugin webhook delivery failed, in the server log and as a metric.
 *
 * The webhook route answers 502 for any error from the worker's
 * `handleWebhook` RPC and keeps the error only in
 * `plugin_webhook_deliveries.error`. The access log line ("... 502 — failed
 * with status code 502") does not say whether the worker timed out, was not
 * running, or threw. This module logs each failure with a `reason` and counts
 * it as `paperclip_plugin_webhook_failures_total{plugin_id, endpoint_key,
 * reason}`, so logs and metrics can tell the cases apart.
 *
 * Labels carry no company, user or payload data: the plugin key, the endpoint
 * key the plugin's manifest declares, and a fixed set of reasons.
 */
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { Counter, type Registry } from "@prometheus-io/client";
import { logger } from "../middleware/logger.js";

export type PluginWebhookFailureReason =
  | "rpc_timeout"
  | "worker_unavailable"
  | "worker_error"
  | "method_not_implemented"
  | "capability_denied"
  | "invocation_scope_denied"
  | "unknown";

/** Maps the RPC error to a reason; anything else is `unknown`. */
export function classifyPluginWebhookFailure(err: unknown): PluginWebhookFailureReason {
  if (!(err instanceof JsonRpcCallError)) return "unknown";
  switch (err.code) {
    case PLUGIN_RPC_ERROR_CODES.TIMEOUT:
      return "rpc_timeout";
    case PLUGIN_RPC_ERROR_CODES.WORKER_UNAVAILABLE:
      return "worker_unavailable";
    case PLUGIN_RPC_ERROR_CODES.WORKER_ERROR:
      return "worker_error";
    case PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED:
      return "method_not_implemented";
    case PLUGIN_RPC_ERROR_CODES.CAPABILITY_DENIED:
      return "capability_denied";
    case PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED:
      return "invocation_scope_denied";
    default:
      return "unknown";
  }
}

/** Common provider headers naming the event and the delivery, for the log line only. */
const EVENT_HEADERS = ["x-github-event", "x-gitlab-event", "x-event-key", "x-linear-event"];
const DELIVERY_HEADERS = ["x-github-delivery", "x-gitlab-event-uuid", "x-request-id"];

function firstHeader(headers: Record<string, string | string[] | undefined>, names: string[]): string | undefined {
  for (const name of names) {
    const value = headers[name];
    const first = Array.isArray(value) ? value[0] : value;
    if (typeof first === "string" && first.trim()) return first.trim().slice(0, 200);
  }
  return undefined;
}

const failureCounts = new Map<string, { pluginId: string; endpointKey: string; reason: PluginWebhookFailureReason; count: number }>();

export interface PluginWebhookFailure {
  /** The plugin's key (e.g. `acme.github`), not its row id. */
  pluginKey: string;
  endpointKey: string;
  /** `plugin_webhook_deliveries.id`. */
  deliveryId: string;
  headers: Record<string, string | string[] | undefined>;
  durationMs: number;
  err: unknown;
}

/** Logs one failed delivery with its reason and counts it. Never throws. */
export function recordPluginWebhookFailure(failure: PluginWebhookFailure): PluginWebhookFailureReason {
  const reason = classifyPluginWebhookFailure(failure.err);
  try {
    const key = `${failure.pluginKey}\u0000${failure.endpointKey}\u0000${reason}`;
    const entry = failureCounts.get(key);
    if (entry) entry.count++;
    else failureCounts.set(key, { pluginId: failure.pluginKey, endpointKey: failure.endpointKey, reason, count: 1 });
    logger.warn(
      {
        pluginId: failure.pluginKey,
        endpointKey: failure.endpointKey,
        deliveryId: failure.deliveryId,
        providerEvent: firstHeader(failure.headers, EVENT_HEADERS),
        providerDeliveryId: firstHeader(failure.headers, DELIVERY_HEADERS),
        reason,
        durationMs: failure.durationMs,
        error: failure.err instanceof Error ? failure.err.message : String(failure.err),
      },
      `plugin webhook delivery failed: ${reason}`,
    );
  } catch {
    // Diagnostics must never change the response.
  }
  return reason;
}

/** Registers `paperclip_plugin_webhook_failures_total` on the process metrics registry. */
export function registerPluginWebhookFailureMetrics(registry: Registry): void {
  new Counter({
    name: "paperclip_plugin_webhook_failures_total",
    help: "Plugin webhook deliveries this process answered with 502, by plugin, endpoint and reason.",
    labelNames: ["plugin_id", "endpoint_key", "reason"],
    registers: [registry],
    collect() {
      this.reset();
      for (const { pluginId, endpointKey, reason, count } of failureCounts.values()) {
        this.inc({ plugin_id: pluginId, endpoint_key: endpointKey, reason }, count);
      }
    },
  });
}

/** For tests. */
export function resetPluginWebhookFailuresForTest(): void {
  failureCounts.clear();
}
