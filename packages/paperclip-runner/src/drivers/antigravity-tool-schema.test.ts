import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PRP_BLOCK_RESULT_PROVIDER_INPUT_SCHEMA,
  PRP_BLOCK_TOOL_DESCRIPTION,
  PRP_BLOCK_TOOL_NAME,
  PRP_COMPLETION_RESULT_PROVIDER_INPUT_SCHEMA,
  PRP_COMPLETION_TOOL_DESCRIPTION,
  PRP_COMPLETION_TOOL_NAME,
} from "../contracts/completion-result.js";
import { compactAntigravityToolDefinition } from "./antigravity-tool-schema.js";
import { startRunnerToolBridge, type RunnerToolDefinition } from "./runner-tool-bridge.js";

function loadGeneratedCatalog(): RunnerToolDefinition[] {
  const catalogPath = resolve(
    import.meta.dirname,
    "../../generated/capability/semantic-tool-contracts.json",
  );
  const raw = JSON.parse(readFileSync(catalogPath, "utf8")) as Array<{
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
  }>;
  return raw.map((entry) => ({
    name: entry.name,
    description: entry.description,
    inputSchema: entry.inputSchema,
  }));
}

async function rpc(url: string, secret: string, body: Record<string, unknown>) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return response.json() as Promise<Record<string, unknown>>;
}

describe("compactAntigravityToolDefinition", () => {
  it("keeps the full generated catalog plus reserved completion tools well under Antigravity eager budget", () => {
    const catalog: RunnerToolDefinition[] = [
      ...loadGeneratedCatalog(),
      {
        name: PRP_COMPLETION_TOOL_NAME,
        description: PRP_COMPLETION_TOOL_DESCRIPTION,
        inputSchema: PRP_COMPLETION_RESULT_PROVIDER_INPUT_SCHEMA as unknown as Record<string, unknown>,
      },
      {
        name: PRP_BLOCK_TOOL_NAME,
        description: PRP_BLOCK_TOOL_DESCRIPTION,
        inputSchema: PRP_BLOCK_RESULT_PROVIDER_INPUT_SCHEMA as unknown as Record<string, unknown>,
      },
    ];

    const compacted = catalog.map(compactAntigravityToolDefinition);
    const totalBytes = compacted.reduce(
      (sum, tool) => sum + JSON.stringify(tool).length,
      0,
    );
    const sizes = compacted
      .map((tool) => ({ name: tool.name, bytes: JSON.stringify(tool).length }))
      .sort((a, b) => b.bytes - a.bytes);

    expect(totalBytes).toBeLessThan(42_000);
    for (const critical of [
      PRP_COMPLETION_TOOL_NAME,
      PRP_BLOCK_TOOL_NAME,
      "create_task",
      "call_api",
      "request_human_input",
    ]) {
      const entry = sizes.find((item) => item.name === critical);
      expect(entry, `${critical} missing`).toBeDefined();
      expect(entry!.bytes, `${critical} too large (${entry!.bytes}B)`).toBeLessThan(2_500);
    }
  });

  it("preserves properties literally named 'description' and canonical completion fields", () => {
    const finish = compactAntigravityToolDefinition({
      name: PRP_COMPLETION_TOOL_NAME,
      description: PRP_COMPLETION_TOOL_DESCRIPTION,
      inputSchema: PRP_COMPLETION_RESULT_PROVIDER_INPUT_SCHEMA as unknown as Record<string, unknown>,
    });

    const props = finish.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(props.reportedWorkDisposition).toEqual({
      type: "string",
      enum: ["done", "needs_review", "yielded"],
    });
    const claim = props.completionClaim.properties as Record<string, Record<string, unknown>>;
    const remainingItems = claim.remainingWork.items as Record<string, Record<string, unknown>>;
    expect(remainingItems.properties.description).toEqual({ type: "string" });
    expect(remainingItems.properties.blocksCompletion).toEqual({ type: "boolean" });

    // attentionRequests preserves required kind/summary and ownerClass enum for needs_review.
    const attnItems = props.attentionRequests.items as Record<string, unknown>;
    expect(attnItems.required).toEqual(["kind", "summary"]);
    const attnProps = attnItems.properties as Record<string, Record<string, unknown>>;
    expect(attnProps.kind).toEqual({ type: "string" });
    expect(attnProps.summary).toEqual({ type: "string" });
    expect(attnProps.ownerClass).toEqual({ enum: ["human", "agent", "external_system"] });

    const block = compactAntigravityToolDefinition({
      name: PRP_BLOCK_TOOL_NAME,
      description: PRP_BLOCK_TOOL_DESCRIPTION,
      inputSchema: PRP_BLOCK_RESULT_PROVIDER_INPUT_SCHEMA as unknown as Record<string, unknown>,
    });
    const blockProps = block.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(blockProps.reportedWorkDisposition).toEqual({
      type: "string",
      enum: ["blocked"],
    });
    expect(blockProps.blocker).toBeDefined();
  });

  it("preserves request_human_input payload.version enum and payload.questions item schema", async () => {
    const rhiRaw = loadGeneratedCatalog().find((t) => t.name === "request_human_input")!;
    const rhi = compactAntigravityToolDefinition(rhiRaw);
    const payloadProps = (
      (rhi.inputSchema.properties as Record<string, Record<string, unknown>>).payload
        .properties as Record<string, Record<string, unknown>>
    );
    expect(payloadProps.version).toEqual({ enum: [1, "1"] });
    const qItems = payloadProps.questions.items as Record<string, Record<string, unknown>>;
    expect(qItems.type).toBe("object");
    expect(qItems.properties.id).toEqual({ type: "string" });
    expect(qItems.properties.prompt).toEqual({ type: "string" });

    // Verify a payload shaped per the advertised version enum passes the original AJV validator.
    const bridge = await startRunnerToolBridge({
      preserveToolNames: true,
      schemaPatternDialect: "re2",
      compactToolListSchemas: true,
      tools: [rhiRaw],
      handler: async () => ({ ok: true }),
    });
    try {
      const okCall = await rpc(bridge.url, bridge.secret, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "request_human_input",
          arguments: {
            interactionKind: "confirmation",
            title: "Approve rollout",
            prompt: "Proceed?",
            idempotencyKey: "req-1",
            continuationPolicy: "wake_assignee",
            payload: { version: 1 },
          },
        },
      });
      const result = okCall.result as { isError?: boolean };
      expect(result.isError).not.toBe(true);
    } finally {
      await bridge.close();
    }
  });

  it("compacts tools/list on runner-tool-bridge while still enforcing the original AJV validator on tools/call", async () => {
    const bridge = await startRunnerToolBridge({
      preserveToolNames: true,
      schemaPatternDialect: "re2",
      compactToolListSchemas: true,
      tools: [
        {
          name: "strict_tool",
          description: "A".repeat(400),
          inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["id"],
            properties: {
              id: {
                type: ["string", "null"],
                pattern: "^[0-9a-f]{8}$",
                minLength: 8,
                description: "Verbose nested description that should be stripped.",
              },
            },
          },
        },
      ],
      handler: async () => ({ ok: true }),
    });

    try {
      const listed = await rpc(bridge.url, bridge.secret, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      });
      const tools = (listed.result as { tools: RunnerToolDefinition[] }).tools;
      const strict = tools.find((t) => t.name === "strict_tool")!;
      expect(strict.description!.length).toBeLessThanOrEqual(200);
      expect(strict.inputSchema).toEqual({
        type: "object",
        required: ["id"],
        properties: { id: { type: "string" } },
      });

      const finish = tools.find((t) => t.name === PRP_COMPLETION_TOOL_NAME)!;
      expect(JSON.stringify(finish).length).toBeLessThan(2_500);

      // A valid needs_review paperclip_finish call using the advertised attentionRequests shape succeeds.
      const needsReviewCall = await rpc(bridge.url, bridge.secret, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: PRP_COMPLETION_TOOL_NAME,
          arguments: {
            reportedWorkDisposition: "needs_review",
            summary: "PR ready for review.",
            completionClaim: {
              contractRevision: "1",
              objectiveSatisfied: false,
              criteria: [{ criterionId: "objective", status: "satisfied", evidenceRefs: ["pr:323"] }],
              remainingWork: [{ description: "Await Code Reviewer approval", blocksCompletion: true }],
            },
            evidence: [{ ref: "pr:323" }],
            verification: [{ status: "passed", command: "vitest" }],
            attentionRequests: [
              { kind: "review", summary: "Code Reviewer review required", ownerClass: "agent" },
            ],
          },
        },
      });
      const needsReviewResult = needsReviewCall.result as { isError?: boolean };
      expect(needsReviewResult.isError).not.toBe(true);

      // Original AJV validator still rejects invalid pattern / extra properties on tools/call.
      const badCall = await rpc(bridge.url, bridge.secret, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "strict_tool",
          arguments: { id: "not-hex!", unexpected: true },
        },
      });
      const result = badCall.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBe(true);
    } finally {
      await bridge.close();
    }
  });
});
