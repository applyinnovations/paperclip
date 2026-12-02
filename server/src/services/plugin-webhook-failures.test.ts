import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { Registry } from "@prometheus-io/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../middleware/logger.js";
import {
  classifyPluginWebhookFailure,
  recordPluginWebhookFailure,
  registerPluginWebhookFailureMetrics,
  resetPluginWebhookFailuresForTest,
} from "./plugin-webhook-failures.js";

const rpcError = (code: number, message = "boom") => new JsonRpcCallError({ code, message });

describe("plugin webhook failures", () => {
  afterEach(() => {
    resetPluginWebhookFailuresForTest();
    vi.restoreAllMocks();
  });

  it("names the reason from the RPC error code", () => {
    expect(classifyPluginWebhookFailure(rpcError(PLUGIN_RPC_ERROR_CODES.TIMEOUT))).toBe("rpc_timeout");
    expect(classifyPluginWebhookFailure(rpcError(PLUGIN_RPC_ERROR_CODES.WORKER_UNAVAILABLE))).toBe("worker_unavailable");
    expect(classifyPluginWebhookFailure(rpcError(PLUGIN_RPC_ERROR_CODES.WORKER_ERROR))).toBe("worker_error");
    expect(classifyPluginWebhookFailure(rpcError(PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED))).toBe("method_not_implemented");
    expect(classifyPluginWebhookFailure(rpcError(PLUGIN_RPC_ERROR_CODES.CAPABILITY_DENIED))).toBe("capability_denied");
    expect(classifyPluginWebhookFailure(rpcError(PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED))).toBe("invocation_scope_denied");
    expect(classifyPluginWebhookFailure(rpcError(PLUGIN_RPC_ERROR_CODES.UNKNOWN))).toBe("unknown");
    expect(classifyPluginWebhookFailure(new Error("plain"))).toBe("unknown");
    expect(classifyPluginWebhookFailure("string")).toBe("unknown");
  });

  it("logs each failure with its reason, event and delivery, and counts it by reason", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const registry = new Registry();
    registerPluginWebhookFailureMetrics(registry);

    const base = {
      pluginKey: "acme.github",
      endpointKey: "github",
      headers: { "x-github-event": "pull_request", "x-github-delivery": "d-1", "x-hub-signature-256": "sha256=secret" },
      durationMs: 30_012,
    };
    const timeout = rpcError(PLUGIN_RPC_ERROR_CODES.TIMEOUT, 'RPC call "handleWebhook" timed out after 30000ms');
    expect(recordPluginWebhookFailure({ ...base, deliveryId: "row-1", err: timeout })).toBe("rpc_timeout");
    recordPluginWebhookFailure({ ...base, deliveryId: "row-2", err: timeout });
    recordPluginWebhookFailure({ ...base, deliveryId: "row-3", err: rpcError(PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, "GitHub 502") });

    expect(warn).toHaveBeenCalledTimes(3);
    const [fields, msg] = warn.mock.calls[0] as unknown as [Record<string, unknown>, string];
    expect(msg).toBe("plugin webhook delivery failed: rpc_timeout");
    expect(fields).toEqual({
      pluginId: "acme.github",
      endpointKey: "github",
      deliveryId: "row-1",
      providerEvent: "pull_request",
      providerDeliveryId: "d-1",
      reason: "rpc_timeout",
      durationMs: 30_012,
      error: 'RPC call "handleWebhook" timed out after 30000ms',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");

    const text = await registry.metrics();
    expect(text).toContain('paperclip_plugin_webhook_failures_total{plugin_id="acme.github",endpoint_key="github",reason="rpc_timeout"} 2');
    expect(text).toContain('paperclip_plugin_webhook_failures_total{plugin_id="acme.github",endpoint_key="github",reason="worker_error"} 1');
  });

  it("never throws when logging fails", () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {
      throw new Error("logger down");
    });
    expect(recordPluginWebhookFailure({
      pluginKey: "p", endpointKey: "e", deliveryId: "r", headers: {}, durationMs: 1, err: new Error("x"),
    })).toBe("unknown");
  });
});
