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
 *
 * A server can list more tools, or larger schemas, than the Runner's tool
 * catalog holds (256 operations, 768 KiB, less the run's reserved attachment
 * bytes). The tool authority then offers them through
 * paperclip_search_run_mcp_tools and paperclip_call_run_mcp_tool instead, as
 * assigned app tools already are; every call is checked the same way.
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
export const RUN_MCP_SEARCH_TOOL = "paperclip_search_run_mcp_tools";
export const RUN_MCP_CALL_TOOL = "paperclip_call_run_mcp_tool";
// Same result bounds as assigned-tool search: PRP results stay below the
// 768 KiB provider-result bound; OpenCode's HTTP bridge returns at most 64K
// JSON characters, so its pages and schema chunks are smaller.
const SEARCH_PAGE_BYTES = 640 * 1024;
const SCHEMA_CHUNK_CHARACTERS = 64 * 1024;
const ON_DEMAND_SEARCH_PAGE_BYTES = 32 * 1024;
const ON_DEMAND_SCHEMA_CHUNK_CHARACTERS = 16 * 1024;
const ON_DEMAND_TOOLS: readonly ToolDefinition[] = Object.freeze([
  {
    name: RUN_MCP_SEARCH_TOOL,
    description: "Search the operator tools (for example grafana and kubernetes) this run can use, by name or description, and read their input schemas. Pass {\"query\":\"search terms\"}, or an empty query to browse. Use limit from 1 to 20 (default 5). To fetch the next page, pass the returned nextOffset as offset. A large definition returns inputSchemaRef: set schemaTool to that name with an empty query, then pass the returned nextSchemaOffset as schemaOffset until null, and concatenate the schemaJson chunks. Call a returned tool with paperclip_call_run_mcp_tool.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        query: { type: "string", maxLength: 200 },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 5, description: "Maximum results per page (1 to 20; default 5)." },
        schemaTool: { type: "string", description: "Exact inputSchemaRef from a search result. Omit for a normal tool search." },
        schemaOffset: { type: "integer", minimum: 0, description: "Schema chunk offset. A positive offset requires schemaTool." },
      },
      required: ["query"],
    },
  },
  {
    name: RUN_MCP_CALL_TOOL,
    description: "Call an operator tool found with paperclip_search_run_mcp_tools. Use its exact returned name and arguments matching its inputSchema. The same checks apply as for a directly listed tool.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: { name: { type: "string" }, arguments: { type: "object", additionalProperties: true } },
      required: ["name", "arguments"],
    },
  },
].map(definition => Object.freeze(definition)));

function objectArgument(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("run_mcp_tool_invalid_arguments");
  return value as Record<string, unknown>;
}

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
  /** Always offer the tools through search/call (OpenCode bounds provider grammar). */
  delivery?: "on_demand";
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
  const permitted = (currentWorkMode?: WorkMode) =>
    [...tools].filter(([, tool]) => permits(tool, input.workMode) && permits(tool, currentWorkMode));
  const pageBytes = input.delivery === "on_demand" ? ON_DEMAND_SEARCH_PAGE_BYTES : SEARCH_PAGE_BYTES;
  const chunkCharacters = input.delivery === "on_demand" ? ON_DEMAND_SCHEMA_CHUNK_CHARACTERS : SCHEMA_CHUNK_CHARACTERS;

  function search(argumentsValue: unknown, currentWorkMode?: WorkMode) {
    const args = objectArgument(argumentsValue);
    const offset = args.offset ?? 0;
    const limit = args.limit ?? 5;
    const schemaOffset = args.schemaOffset ?? 0;
    const schemaTool = typeof args.schemaTool === "string" ? args.schemaTool.trim() : "";
    if (typeof args.query !== "string" || args.query.length > 200 ||
      typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
      typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 20 ||
      (args.schemaTool !== undefined && typeof args.schemaTool !== "string") ||
      typeof schemaOffset !== "number" || !Number.isSafeInteger(schemaOffset) || schemaOffset < 0 ||
      (schemaOffset > 0 && !schemaTool)) {
      throw new Error("run_mcp_tool_invalid_arguments");
    }
    const authorized = permitted(currentWorkMode);
    if (schemaTool) {
      const selected = authorized.find(([name]) => name === schemaTool);
      if (!selected) throw new Error("run_mcp_tool_unknown: schemaTool must be an exact inputSchemaRef returned by paperclip_search_run_mcp_tools.");
      const schema = JSON.stringify(selected[1].definition.inputSchema);
      const end = schemaOffset + chunkCharacters;
      return { name: selected[0], schemaJson: schema.slice(schemaOffset, end), nextSchemaOffset: end < schema.length ? end : null };
    }
    const terms = args.query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const matches = authorized
      .filter(([name, tool]) => terms.every(term => `${name} ${String(tool.definition.description)}`.toLowerCase().includes(term)))
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const page: ToolDefinition[] = [];
    let nextOffset = offset;
    while (nextOffset < matches.length && page.length < limit) {
      const [name, tool] = matches[nextOffset]!;
      let next: ToolDefinition = structuredClone(tool.definition) as ToolDefinition;
      if (Buffer.byteLength(JSON.stringify([next]), "utf8") > pageBytes) {
        next = { name, description: String(next.description).slice(0, 2000), inputSchemaRef: name };
      }
      if (Buffer.byteLength(JSON.stringify([...page, next]), "utf8") > pageBytes) break;
      page.push(next);
      nextOffset += 1;
    }
    return { tools: page, nextOffset: nextOffset < matches.length ? nextOffset : null };
  }

  return {
    /** Server names in the order configured, for logs and tests. */
    servers: input.servers.map((server) => server.name),
    /** Each permitted tool listed directly, or the search/call pair for on-demand delivery. */
    definitions(): ToolDefinition[] {
      if (input.delivery === "on_demand") return this.onDemandDefinitions();
      return permitted().map(([, tool]) => tool.definition as ToolDefinition);
    },
    /** The bounded search/call pair; the tool authority uses it when the direct list does not fit. */
    onDemandDefinitions(): ToolDefinition[] {
      return permitted().length === 0 ? [] : structuredClone(ON_DEMAND_TOOLS) as ToolDefinition[];
    },
    has(name: string): boolean {
      return tools.has(name) || name === RUN_MCP_SEARCH_TOOL || name === RUN_MCP_CALL_TOOL;
    },
    async execute(call: { tool: string; arguments: unknown }, currentWorkMode?: WorkMode): Promise<unknown> {
      if (call.tool === RUN_MCP_SEARCH_TOOL) return search(call.arguments, currentWorkMode);
      let name = call.tool;
      let args: unknown = call.arguments ?? {};
      if (name === RUN_MCP_CALL_TOOL) {
        const wrapper = objectArgument(call.arguments);
        if (typeof wrapper.name !== "string") throw new Error("run_mcp_tool_invalid_arguments");
        name = wrapper.name.trim();
        args = wrapper.arguments ?? {};
        if (!tools.has(name)) throw new Error("run_mcp_tool_unknown: name must be an exact name returned by paperclip_search_run_mcp_tools.");
      }
      const tool = tools.get(name);
      if (!tool) throw new Error("run_mcp_tool_unknown");
      if (!permits(tool, input.workMode) || !permits(tool, currentWorkMode)) throw new Error("paperclip_runner_tool_mode_denied");
      if (typeof args !== "object" || args === null || Array.isArray(args)) throw new Error("run_mcp_tool_invalid_arguments");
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
