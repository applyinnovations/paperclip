import express from "express";
import request from "supertest";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mockRegistry = vi.hoisted(() => ({
  getById: vi.fn(),
  getByKey: vi.fn(),
}));

vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => mockRegistry,
}));
vi.mock("../services/plugin-lifecycle.js", () => ({
  pluginLifecycleManager: () => ({}),
}));
vi.mock("../services/activity-log.js", () => ({ logActivity: vi.fn() }));
vi.mock("../services/live-events.js", () => ({ publishGlobalLiveEvent: vi.fn() }));

const pluginId = "11111111-1111-4111-8111-111111111111";

function createDb() {
  const updates: Array<Record<string, unknown>> = [];
  const db = {
    insert: vi.fn(() => ({
      values: vi.fn(() => ({ returning: vi.fn(async () => [{ id: "delivery-row-1" }]) })),
    })),
    update: vi.fn(() => ({
      set: vi.fn((values: Record<string, unknown>) => {
        updates.push(values);
        return { where: vi.fn(async () => undefined) };
      }),
    })),
  };
  return { db, updates };
}

let routes: { pluginRoutes: typeof import("../routes/plugins.js").pluginRoutes; errorHandler: typeof import("../middleware/index.js").errorHandler };

function createApp(call: (...args: unknown[]) => Promise<unknown>) {
  const { pluginRoutes, errorHandler } = routes;
  const { db, updates } = createDb();
  const app = express();
  app.use(express.json());
  app.use("/api", pluginRoutes(db as never, {} as never, undefined, { workerManager: { call } } as never));
  app.use(errorHandler);
  return { app, updates };
}

describe("plugin webhook route failure reason (APP-1968)", () => {
  // The routes module graph is large; import it once, outside the tests' timeout.
  beforeAll(async () => {
    const [{ pluginRoutes }, { errorHandler }] = await Promise.all([
      import("../routes/plugins.js"),
      import("../middleware/index.js"),
    ]);
    routes = { pluginRoutes, errorHandler };
  }, 180_000);

  beforeEach(() => {
    mockRegistry.getByKey.mockResolvedValue({
      id: pluginId,
      pluginKey: "acme.github",
      status: "ready",
      manifestJson: { capabilities: ["webhooks.receive"], webhooks: [{ endpointKey: "github", displayName: "GitHub" }] },
    });
  });

  afterEach(async () => {
    const { resetPluginWebhookFailuresForTest } = await import("../services/plugin-webhook-failures.js");
    resetPluginWebhookFailuresForTest();
    vi.restoreAllMocks();
  });

  it("logs a 502 with the worker's failure reason and the provider's event", async () => {
    const { logger } = await import("../middleware/logger.js");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const { app, updates } = createApp(async () => {
      throw new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.TIMEOUT, message: 'RPC call "handleWebhook" timed out after 30000ms' });
    });

    const res = await request(app)
      .post("/api/plugins/acme.github/webhooks/github")
      .set("x-github-event", "pull_request")
      .set("x-github-delivery", "gh-delivery-1")
      .send({ action: "synchronize" });

    expect(res.status).toBe(502);
    expect(updates.at(-1)).toMatchObject({ status: "failed", error: 'RPC call "handleWebhook" timed out after 30000ms' });
    const call = warn.mock.calls.find(([, msg]) => typeof msg === "string" && msg.startsWith("plugin webhook delivery failed"));
    expect(call?.[1]).toBe("plugin webhook delivery failed: rpc_timeout");
    expect(call?.[0]).toMatchObject({
      pluginId: "acme.github",
      endpointKey: "github",
      deliveryId: "delivery-row-1",
      providerEvent: "pull_request",
      providerDeliveryId: "gh-delivery-1",
      reason: "rpc_timeout",
    });
  });

  it("logs nothing extra when the worker handles the delivery", async () => {
    const { logger } = await import("../middleware/logger.js");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const { app } = createApp(async () => undefined);

    const res = await request(app).post("/api/plugins/acme.github/webhooks/github").set("x-github-event", "push").send({});

    expect(res.status).toBe(200);
    expect(warn.mock.calls.some(([, msg]) => typeof msg === "string" && msg.startsWith("plugin webhook delivery failed"))).toBe(false);
  });
});
