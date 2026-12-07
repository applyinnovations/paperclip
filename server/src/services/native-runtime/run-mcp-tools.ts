/**
 * Operator run-MCP servers (PAPERCLIP_RUN_MCP_SERVERS_FILE) for native runs
 * (APP-4823).
 *
 * Legacy adapters get each allowlisted server as an MCP server URL at
 * /api/run-mcp/<name>, authenticated with the run's agent JWT. A native
 * runner's provider only reaches the tools the server-held tool authority
 * offers over PRP, so the server is the MCP client here instead. It
 * connects to the same /api/run-mcp proxy with a run JWT that never leaves
 * the server, lists each server's tools once when the session opens, and
 * forwards calls to them. The proxy still checks on every request that the
 * run is active and the agent is allowed, and the upstream credential stays
 * with the proxy.
 *
 * Tools are named `<server>_<tool>` (for example `grafana_query_loki_logs`).
 * A tool that does not declare `readOnlyHint` is treated as a write and is
 * withheld outside standard work mode.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { logger } from "../../middleware/logger.js";
import { admitToolInputSchema, canonicalToolInputSchema } from "../../vendor/paperclip-runner/index.js";
import { RunMcpUnavailableError } from "../run-mcp-availability.js";
import { toolReportedError } from "./assigned-mcp-tools.js";

type WorkMode = "standard" | "planning" | "ask" | "skill_test";
type ToolDefinition = Record<string, unknown>;

export type RunMcpToolServer = { name: string; url: string; token: string };

/** The MCP client calls this module makes; the SDK client satisfies it. */
export type RunMcpToolClient = {
  listTools(params?: { cursor?: string }): Promise<{ tools: Array<{
    name: string;
    description?: string;
    inputSchema?: unknown;
    annotations?: { readOnlyHint?: boolean };
  }>; nextCursor?: string }>;
  callTool(params: { name: string; arguments: Record<string, unknown> }): Promise<{ content?: unknown; isError?: boolean } & Record<string, unknown>>;
  close(): Promise<void>;
};

export type RunMcpToolConnector = (server: RunMcpToolServer) => Promise<RunMcpToolClient>;

/** Provider tool names: letters, digits and underscores, at most 64 characters. */
const TOOL_NAME_MAX = 64;
const LIST_PAGE_LIMIT = 20;
const CALL_TIMEOUT_MS = 120_000;
const LIST_TIMEOUT_MS = 30_000;

export function runMcpToolName(server: string, tool: string): string {
  const sanitize = (value: string) => value.replace(/[^a-zA-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return `${sanitize(server)}_${sanitize(tool)}`.slice(0, TOOL_NAME_MAX);
}

const connectSdkClient: RunMcpToolConnector = async (server) => {
  const client = new Client({ name: "paperclip-native-run-mcp", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { Authorization: `Bearer ${server.token}` }, redirect: "error" },
  });
  await client.connect(transport, { timeout: LIST_TIMEOUT_MS });
  return {
    listTools: (params) => client.listTools(params, { timeout: LIST_TIMEOUT_MS }),
    callTool: async (params) => await client.callTool(params, undefined, { timeout: CALL_TIMEOUT_MS }) as Awaited<ReturnType<RunMcpToolClient["callTool"]>>,
    close: () => client.close(),
  };
};

function errorText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const text = content
    .filter((part): part is { type: "text"; text: string } => !!part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string")
    .map((part) => part.text).join("\n").trim();
  return text || undefined;
}

type RunMcpTool = Readonly<{ server: string; upstreamName: string; read: boolean; definition: Readonly<ToolDefinition> }>;

/**
 * Connect to the run's run-MCP servers and list their tools. Any server that
 * cannot be listed fails the run before agent work with run_mcp_unavailable,
 * as the run-start probe does. Returns undefined when the run has none.
 */
export async function createRunMcpTools(input: {
  servers: readonly RunMcpToolServer[];
  workMode?: WorkMode;
  connect?: RunMcpToolConnector;
}) {
  if (input.servers.length === 0) return undefined;
  const connect = input.connect ?? connectSdkClient;
  const clients = new Map<string, RunMcpToolClient>();
  const tools = new Map<string, RunMcpTool>();
  const closeAll = async () => {
    await Promise.allSettled([...clients.values()].map((client) => client.close()));
  };
  const listed = await Promise.allSettled(input.servers.map(async (server) => {
    const client = await connect(server);
    clients.set(server.name, client);
    const entries: Awaited<ReturnType<RunMcpToolClient["listTools"]>>["tools"] = [];
    let cursor: string | undefined;
    for (let page = 0; page < LIST_PAGE_LIMIT; page++) {
      const result = await client.listTools(cursor ? { cursor } : undefined);
      entries.push(...result.tools);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return { server, entries };
  }));
  const failures = listed.flatMap((result, index) => result.status === "rejected"
    ? [{ server: input.servers[index]!.name, reason: "unreachable" as const, status: null, attempts: 1 }] : []);
  if (failures.length > 0) {
    await closeAll();
    for (const [index, result] of listed.entries()) {
      if (result.status === "rejected") {
        logger.warn({ server: input.servers[index]!.name, error: result.reason instanceof Error ? result.reason.message : String(result.reason) },
          "run MCP tools could not be listed for a native run");
      }
    }
    throw new RunMcpUnavailableError(failures);
  }
  const unavailable: Array<{ server: string; tool: string; reason: string }> = [];
  for (const result of listed) {
    if (result.status !== "fulfilled") continue;
    const { server, entries } = result.value;
    for (const entry of entries) {
      const name = runMcpToolName(server.name, entry.name);
      if (tools.has(name)) {
        await closeAll();
        throw new Error(`run_mcp_tool_name_collision: ${JSON.stringify([tools.get(name)!.upstreamName, entry.name])} on ${server.name}`);
      }
      const raw = (entry.inputSchema && typeof entry.inputSchema === "object" ? entry.inputSchema : { type: "object", properties: {} }) as Record<string, unknown>;
      const admission = admitToolInputSchema(raw);
      if (!admission.ok) {
        unavailable.push({ server: server.name, tool: entry.name, reason: admission.reason });
        continue;
      }
      tools.set(name, Object.freeze({
        server: server.name,
        upstreamName: entry.name,
        read: entry.annotations?.readOnlyHint === true,
        definition: Object.freeze({
          name,
          description: `${server.name}: ${entry.description ?? entry.name}`,
          inputSchema: canonicalToolInputSchema(raw)!.schema,
        }),
      }));
    }
  }
  if (unavailable.length > 0) {
    logger.warn({ unavailable }, "run MCP tools whose input schema the Runner cannot validate are not offered");
  }
  const permits = (tool: RunMcpTool, mode: WorkMode | undefined) => (mode ?? "standard") === "standard" || tool.read;

  return {
    /** Server names in the order configured, for logs and tests. */
    servers: input.servers.map((server) => server.name),
    definitions(): ToolDefinition[] {
      return [...tools.values()].filter((tool) => permits(tool, input.workMode)).map((tool) => tool.definition as ToolDefinition);
    },
    has(name: string): boolean {
      return tools.has(name);
    },
    async execute(call: { tool: string; arguments: unknown }, currentWorkMode?: WorkMode): Promise<unknown> {
      const tool = tools.get(call.tool);
      if (!tool) throw new Error("run_mcp_tool_unknown");
      if (!permits(tool, input.workMode) || !permits(tool, currentWorkMode)) throw new Error("paperclip_runner_tool_mode_denied");
      const args = call.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args)) throw new Error("run_mcp_tool_invalid_arguments");
      const client = clients.get(tool.server);
      if (!client) throw new Error("run_mcp_tool_unknown");
      const result = await client.callTool({ name: tool.upstreamName, arguments: args as Record<string, unknown> });
      if (result.isError === true) throw toolReportedError({ paperclipRefusal: errorText(result.content) });
      return result;
    },
    close(): void {
      void closeAll();
    },
  };
}

export type RunMcpTools = NonNullable<Awaited<ReturnType<typeof createRunMcpTools>>>;
