// xlab APP-3729 (`.xlab/patches/plugin-company-less-calls-outside-invocation.md`):
// a scheduled job or background loop runs outside any invocation, so its calls
// carry no (or a stale) invocation id while an event delivery or agent tool call
// is in flight. Company-less calls must still succeed; only calls that act on
// company data are refused.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { PLUGIN_RPC_ERROR_CODES, type HostToWorkerMethods } from "@paperclipai/plugin-sdk";
import { createPluginWorkerHandle } from "../services/plugin-worker-manager.js";
import { COMPANY_CONTEXT_METHODS, requiresCompanyContext } from "../services/plugin-invocation-company-calls.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INVOCATION_SCOPE_WORKER_ENTRYPOINT = path.join(HERE, "fixtures", "plugin-worker-invocation-scope.cjs");
const SDK_HOST_CLIENT_FACTORY = path.resolve(HERE, "../../../packages/plugins/sdk/src/host-client-factory.ts");

const TEST_MANIFEST: PaperclipPluginManifestV1 = {
  id: "test.plugin",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "Test plugin",
  description: "Test plugin",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: [],
  entrypoints: { worker: "dist/worker.js" },
};

const WEBHOOK_PARAMS = { headers: { "x-github-event": "push" }, rawBody: "{}" };

describe("requiresCompanyContext", () => {
  it("lists every SDK resolveRequiredCompanyId caller", () => {
    const source = readFileSync(SDK_HOST_CLIENT_FACTORY, "utf8");
    const callers = new Set([...source.matchAll(/resolveRequiredCompanyId\(\s*"([^"]+)"/g)].map((m) => m[1]));
    expect(callers.size).toBeGreaterThan(0);
    expect([...COMPANY_CONTEXT_METHODS].sort()).toEqual([...callers].sort());
  });

  it("classifies company-less and company calls", () => {
    expect(requiresCompanyContext("http.fetch", { url: "https://api.github.com/" })).toBe(false);
    expect(requiresCompanyContext("metrics.write", { name: "m", value: 1 })).toBe(false);
    expect(requiresCompanyContext("state.get", { scopeKind: "instance", namespace: "n", stateKey: "k" })).toBe(false);
    expect(requiresCompanyContext("githubApp.verifyWebhook", WEBHOOK_PARAMS)).toBe(false);
    expect(requiresCompanyContext("githubApp.recordPushEvidence", WEBHOOK_PARAMS)).toBe(false);
    expect(requiresCompanyContext("companies.list", {})).toBe(true);
    expect(requiresCompanyContext("projects.readSnapshots", { projectIds: [], entityType: "x" })).toBe(true);
    expect(requiresCompanyContext("config.get", undefined)).toBe(true);
    expect(requiresCompanyContext("companies.get", { companyId: "company-a" })).toBe(true);
    expect(requiresCompanyContext("state.get", { scopeKind: "company", scopeId: "company-a" })).toBe(true);
    expect(requiresCompanyContext("events.subscribe", { eventPattern: "e", filter: { companyId: "company-a" } })).toBe(true);
    expect(requiresCompanyContext("events.subscribe", { eventPattern: "e" })).toBe(false);
  });
});

describe("plugin-worker-manager invocation scope (APP-3729)", () => {
  it("admits company-less host calls with a missing or unknown invocation id while an invocation is active", async () => {
    const metricsWrite = vi.fn(async () => undefined);
    const httpFetch = vi.fn(async () => ({ status: 200, statusText: "OK", headers: {}, body: "" }));
    const stateGet = vi.fn(async () => "pending");
    const verifyWebhook = vi.fn(async () => ({ valid: true }));
    const recordPushEvidence = vi.fn(async () => ({ recorded: true }));
    const companiesGet = vi.fn(async () => ({ id: "company-a" }));
    const readSnapshots = vi.fn(async () => []);
    const handle = createPluginWorkerHandle("test.plugin", {
      entrypointPath: INVOCATION_SCOPE_WORKER_ENTRYPOINT, manifest: TEST_MANIFEST, config: {},
      instanceInfo: { instanceId: "instance-1", hostVersion: "1.0.0" }, apiVersion: 1,
      hostHandlers: {
        "metrics.write": metricsWrite as never,
        "http.fetch": httpFetch as never,
        "state.get": stateGet as never,
        "githubApp.verifyWebhook": verifyWebhook as never,
        "githubApp.recordPushEvidence": recordPushEvidence as never,
        "companies.get": companiesGet as never,
        "projects.readSnapshots": readSnapshots as never,
      },
    });
    const companyLess = [
      { hostMethod: "metrics.write", hostParams: { name: "intake_wakes", value: 1 }, result: null },
      { hostMethod: "http.fetch", hostParams: { url: "https://api.github.com/", init: {} }, result: { status: 200, statusText: "OK", headers: {}, body: "" } },
      { hostMethod: "state.get", hostParams: { scopeKind: "instance", namespace: "intake", stateKey: "pending-wakes" }, result: "pending" },
      { hostMethod: "githubApp.verifyWebhook", hostParams: WEBHOOK_PARAMS, result: { valid: true } },
      { hostMethod: "githubApp.recordPushEvidence", hostParams: WEBHOOK_PARAMS, result: { recorded: true } },
    ];
    const invocations = [
      (params: Record<string, unknown>) => handle.call("getData", { key: "probe", companyId: "company-a", params } as HostToWorkerMethods["getData"][0]),
      (params: Record<string, unknown>) => handle.call("executeTool", { toolName: "probe", parameters: params,
        runContext: { companyId: "company-a", agentId: "agent-a", runId: "run-a" } } as unknown as HostToWorkerMethods["executeTool"][0]),
    ];
    try {
      await handle.start();
      for (const invoke of invocations) {
        for (const mode of ["omit", "unknown"]) {
          for (const call of companyLess) {
            await expect(invoke({ mode, hostMethod: call.hostMethod, hostParams: call.hostParams })).resolves.toEqual(call.result);
          }
          await expect(invoke({ mode, hostMethod: "companies.get", requestedCompanyId: "company-a" }))
            .rejects.toMatchObject({ code: PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED });
          await expect(invoke({ mode, hostMethod: "state.get", hostParams: { scopeKind: "company", scopeId: "company-a", namespace: "ns", stateKey: "k" } }))
            .rejects.toMatchObject({ code: PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED });
          // Scope-derived: names no company, takes it from the invocation scope.
          await expect(invoke({ mode, hostMethod: "projects.readSnapshots", hostParams: { projectIds: ["p"], entityType: "x" } }))
            .rejects.toMatchObject({ code: PLUGIN_RPC_ERROR_CODES.INVOCATION_SCOPE_DENIED });
        }
      }
      for (const fn of [metricsWrite, httpFetch, stateGet, verifyWebhook, recordPushEvidence]) {
        expect(fn).toHaveBeenCalledTimes(4);
      }
      expect(companiesGet).not.toHaveBeenCalled();
      expect(readSnapshots).not.toHaveBeenCalled();
    } finally {
      await handle.stop().catch(() => undefined);
    }
  });
});
