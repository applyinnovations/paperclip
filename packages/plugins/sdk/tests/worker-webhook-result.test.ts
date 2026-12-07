import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";

import { describe, expect, it } from "vitest";

import { definePlugin, type PluginWebhookResult } from "../src/define-plugin.js";
import {
  createRequest,
  isJsonRpcResponse,
  parseMessage,
  serializeMessage,
  type JsonRpcResponse,
} from "../src/protocol.js";
import { startWorkerRpcHost } from "../src/worker-rpc-host.js";

const manifest = {
  id: "test.webhooks",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "Webhooks",
  description: "Test",
  author: "Tests",
  categories: ["connector"],
  capabilities: ["webhooks.receive"],
  webhooks: [{ endpointKey: "inbound", displayName: "Inbound" }],
  entrypoints: { worker: "worker.js" },
};

const delivery = {
  endpointKey: "inbound",
  headers: {},
  rawBody: "{}",
  parsedBody: {},
  requestId: "req-1",
};

async function deliverTo(onWebhook: () => Promise<PluginWebhookResult | void>) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const lines = createInterface({ input: stdout });
  const worker = startWorkerRpcHost({ plugin: definePlugin({ async setup() {}, onWebhook }), stdin, stdout });
  async function call(method: string, params: unknown) {
    const response = new Promise<JsonRpcResponse>(resolve => {
      const handler = (line: string) => {
        const message = parseMessage(line);
        if (isJsonRpcResponse(message)) { lines.off("line", handler); resolve(message); }
      };
      lines.on("line", handler);
    });
    stdin.write(serializeMessage(createRequest(method, params, method)));
    return response;
  }
  try {
    await call("initialize", { manifest, config: {}, databaseNamespace: null });
    return await call("handleWebhook", delivery);
  } finally { worker.stop(); lines.close(); stdin.destroy(); stdout.destroy(); }
}

describe("worker handleWebhook result", () => {
  it("returns the status the plugin's onWebhook chose to the host", async () => {
    expect(await deliverTo(async () => ({ status: 401 }))).toMatchObject({ result: { status: 401 } });
  });

  it("still succeeds for an onWebhook that returns nothing", async () => {
    const response = await deliverTo(async () => {});
    expect(response).not.toHaveProperty("error");
    expect((response as { result?: unknown }).result ?? null).toBeNull();
  });
});
