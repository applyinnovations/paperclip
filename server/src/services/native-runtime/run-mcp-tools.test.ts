import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { RunMcpUnavailableError } from "../run-mcp-availability.js";
import { createRunMcpTools, runMcpToolName } from "./run-mcp-tools.js";

// Stands in for /api/run-mcp/<name>: a streamable-HTTP MCP server that only
// answers the run's bearer token.
const RUN_TOKEN = "run-jwt-synthetic";
let http: Server;
let base = "";
const calls: Array<{ server: string; tool: string; args: unknown }> = [];

function mcpFor(server: string) {
  const mcp = new McpServer({ name: server, version: "1.0.0" });
  if (server === "grafana") {
    mcp.registerTool("query_loki_logs", {
      description: "Query Loki logs",
      inputSchema: { logql: z.string() },
      annotations: { readOnlyHint: true },
    }, async (args) => {
      calls.push({ server, tool: "query_loki_logs", args });
      return { content: [{ type: "text", text: `lines for ${args.logql}` }] };
    });
    mcp.registerTool("update_dashboard", { description: "Change a dashboard", inputSchema: { uid: z.string() } }, async (args) => {
      calls.push({ server, tool: "update_dashboard", args });
      return { content: [{ type: "text", text: "updated" }] };
    });
  } else {
    mcp.registerTool("pods_list", { description: "List pods", inputSchema: {}, annotations: { readOnlyHint: true } }, async () => {
      calls.push({ server, tool: "pods_list", args: {} });
      return { content: [{ type: "text", text: "pod-a" }] };
    });
    mcp.registerTool("pods_log", { description: "Pod logs", inputSchema: { name: z.string() }, annotations: { readOnlyHint: true } }, async () =>
      ({ isError: true, content: [{ type: "text", text: "pod not found" }] }));
  }
  return mcp;
}

beforeAll(async () => {
  http = createServer(async (req, res) => {
    const server = req.url?.match(/^\/api\/run-mcp\/([a-z-]+)$/)?.[1];
    if (!server || server === "missing") { res.statusCode = 404; res.end(); return; }
    if (req.headers.authorization !== `Bearer ${RUN_TOKEN}`) { res.statusCode = 401; res.end(); return; }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); });
    await mcpFor(server).connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/run-mcp`;
});
afterAll(async () => { await new Promise(resolve => http.close(resolve)); });

const servers = () => [
  { name: "grafana", url: `${base}/grafana`, token: RUN_TOKEN },
  { name: "kubernetes", url: `${base}/kubernetes`, token: RUN_TOKEN },
];

describe("createRunMcpTools (APP-4823)", () => {
  it("returns nothing for a run without run-MCP servers", async () => {
    expect(await createRunMcpTools({ servers: [] })).toBeUndefined();
  });

  it("lists and calls each server's tools through the run proxy with the run token", async () => {
    const tools = (await createRunMcpTools({ servers: servers() }))!;
    try {
      expect(tools.definitions().map(tool => tool.name).sort()).toEqual([
        "grafana_query_loki_logs", "grafana_update_dashboard", "kubernetes_pods_list", "kubernetes_pods_log",
      ]);
      expect(tools.definitions().find(tool => tool.name === "grafana_query_loki_logs")).toMatchObject({
        description: "grafana: Query Loki logs",
        inputSchema: { type: "object", properties: { logql: { type: "string" } }, required: ["logql"] },
      });
      calls.length = 0;
      expect(await tools.execute({ tool: "grafana_query_loki_logs", arguments: { logql: "{app=\"x\"}" } }))
        .toMatchObject({ content: [{ type: "text", text: "lines for {app=\"x\"}" }] });
      expect(await tools.execute({ tool: "kubernetes_pods_list", arguments: {} }))
        .toMatchObject({ content: [{ type: "text", text: "pod-a" }] });
      expect(calls).toEqual([
        { server: "grafana", tool: "query_loki_logs", args: { logql: "{app=\"x\"}" } },
        { server: "kubernetes", tool: "pods_list", args: {} },
      ]);
    } finally { tools.close(); }
  });

  it("reports a tool's own error as a tool error", async () => {
    const tools = (await createRunMcpTools({ servers: servers() }))!;
    try {
      await expect(tools.execute({ tool: "kubernetes_pods_log", arguments: { name: "x" } })).rejects.toThrow(/pod not found/);
      await expect(tools.execute({ tool: "kubernetes_unknown", arguments: {} })).rejects.toThrow("run_mcp_tool_unknown");
    } finally { tools.close(); }
  });

  it("offers only read-only tools outside standard work mode", async () => {
    const tools = (await createRunMcpTools({ servers: servers(), workMode: "planning" }))!;
    try {
      expect(tools.definitions().map(tool => tool.name)).not.toContain("grafana_update_dashboard");
      expect(tools.has("grafana_update_dashboard")).toBe(true);
      await expect(tools.execute({ tool: "grafana_update_dashboard", arguments: { uid: "a" } })).rejects.toThrow("paperclip_runner_tool_mode_denied");
    } finally { tools.close(); }
    const standard = (await createRunMcpTools({ servers: servers() }))!;
    try {
      await expect(standard.execute({ tool: "grafana_update_dashboard", arguments: { uid: "a" } }, "ask")).rejects.toThrow("paperclip_runner_tool_mode_denied");
    } finally { standard.close(); }
  });

  it("offers the tools through bounded search and call on demand, with the same mode checks", async () => {
    const tools = (await createRunMcpTools({ servers: servers(), delivery: "on_demand" }))!;
    try {
      expect(tools.definitions().map(tool => tool.name)).toEqual(["paperclip_search_run_mcp_tools", "paperclip_call_run_mcp_tool"]);
      expect(tools.onDemandDefinitions()).toEqual(tools.definitions());
      await expect(tools.execute({ tool: "paperclip_search_run_mcp_tools", arguments: { query: "", limit: 2 } }))
        .resolves.toMatchObject({ tools: [{ name: "grafana_query_loki_logs" }, { name: "grafana_update_dashboard" }], nextOffset: 2 });
      await expect(tools.execute({ tool: "paperclip_search_run_mcp_tools", arguments: { query: "pods", offset: 0 } }))
        .resolves.toMatchObject({ tools: [{ name: "kubernetes_pods_list" }, { name: "kubernetes_pods_log" }], nextOffset: null });
      await expect(tools.execute({ tool: "paperclip_search_run_mcp_tools", arguments: { query: "", schemaTool: "grafana_query_loki_logs" } }))
        .resolves.toMatchObject({ name: "grafana_query_loki_logs", nextSchemaOffset: null });
      calls.length = 0;
      await expect(tools.execute({ tool: "paperclip_call_run_mcp_tool", arguments: { name: "kubernetes_pods_list", arguments: {} } }))
        .resolves.toMatchObject({ content: [{ type: "text", text: "pod-a" }] });
      expect(calls).toEqual([{ server: "kubernetes", tool: "pods_list", args: {} }]);
      await expect(tools.execute({ tool: "paperclip_call_run_mcp_tool", arguments: { name: "grafana_nope", arguments: {} } }))
        .rejects.toThrow("run_mcp_tool_unknown");
      const planningSearch = await tools.execute({ tool: "paperclip_search_run_mcp_tools", arguments: { query: "dashboard" } }, "planning");
      expect(planningSearch).toMatchObject({ tools: [] });
      await expect(tools.execute({ tool: "paperclip_call_run_mcp_tool", arguments: { name: "grafana_update_dashboard", arguments: { uid: "a" } } }, "ask"))
        .rejects.toThrow("paperclip_runner_tool_mode_denied");
    } finally { tools.close(); }
  });

  it("fails before agent work with run_mcp_unavailable when a server cannot be listed", async () => {
    const failure = await createRunMcpTools({ servers: [...servers(), { name: "missing", url: `${base}/missing`, token: RUN_TOKEN }] })
      .catch(error => error);
    expect(failure).toBeInstanceOf(RunMcpUnavailableError);
    expect(failure).toMatchObject({ code: "run_mcp_unavailable", failures: [{ server: "missing" }] });
    const unauthorized = await createRunMcpTools({ servers: [{ name: "grafana", url: `${base}/grafana`, token: "wrong" }] })
      .catch(error => error);
    expect(unauthorized).toBeInstanceOf(RunMcpUnavailableError);
  });

  it("names tools <server>_<tool> within the provider name limit", () => {
    expect(runMcpToolName("grafana", "query_loki_logs")).toBe("grafana_query_loki_logs");
    expect(runMcpToolName("my-server", "a.b")).toBe("my_server_a_b");
    expect(runMcpToolName("s", "x".repeat(100))).toHaveLength(64);
  });
});
