/**
 * Compact `tools/list` projections for the Antigravity CLI (`agy`).
 *
 * Antigravity packs MCP tools smallest-first into a fixed eager declaration
 * budget (~56 KB across the MCP server). Full Paperclip catalogs (~63 tools,
 * ~82 KB) overflow that budget and drop the largest tools (`paperclip_finish`,
 * `paperclip_block`, `create_task`, `call_api`, `request_human_input`) from
 * the model's tool declarations, leaving Antigravity runs unable to finalize.
 *
 * This projection trims only the `tools/list` advertisement served to
 * Antigravity; `tools/call` still validates every invocation against the full
 * original AJV validators in `runner-tool-bridge.ts`.
 */

import {
  PRP_BLOCK_TOOL_NAME,
  PRP_COMPLETION_TOOL_NAME,
} from "../contracts/completion-result.js";
import type { RunnerToolDefinition } from "./runner-tool-bridge.js";

const MAX_TOOL_DESCRIPTION_CHARS = 200;

const DROPPED_SCHEMA_KEYWORDS = new Set([
  "additionalProperties",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "uniqueItems",
  "pattern",
  "patternProperties",
  "format",
  "allOf",
  "if",
  "then",
  "else",
  "not",
  "const",
  "description",
]);

const CONCISE_RESERVED_DESCRIPTIONS: Record<string, string> = {
  [PRP_COMPLETION_TOOL_NAME]:
    "Report completed work (done), work requiring review (needs_review), or an explicit wait (yielded). Call once before your final response.",
  [PRP_BLOCK_TOOL_NAME]:
    "Report blocked work with concrete blocker details, owner, and unblock action. Call once before your final response.",
};

function truncateDescription(description: string): string {
  if (description.length <= MAX_TOOL_DESCRIPTION_CHARS) return description;
  return `${description.slice(0, MAX_TOOL_DESCRIPTION_CHARS - 3).trimEnd()}...`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collapseTypeArray(types: unknown[]): unknown {
  const nonNull = types.filter((entry) => entry !== "null");
  if (nonNull.length === 1) return nonNull[0];
  return types;
}

function compactUnionBranches(
  branches: unknown[],
  hasProperties: boolean,
): Record<string, unknown> | null {
  if (hasProperties) return null;
  const nonNull = branches.filter(
    (branch) => !(isRecord(branch) && branch.type === "null"),
  );
  if (nonNull.length === 1 && isRecord(nonNull[0])) {
    return compactSchemaNode(nonNull[0]);
  }
  return null;
}

function compactSchemaNode(node: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const hasProperties = isRecord(node.properties);

  if (Object.hasOwn(node, "const")) {
    const constValue = node.const;
    if (!Object.hasOwn(node, "type") && (typeof constValue === "string" || typeof constValue === "number" || typeof constValue === "boolean")) {
      result.type = typeof constValue;
    }
    result.enum = [constValue];
  }

  for (const [key, value] of Object.entries(node)) {
    if (DROPPED_SCHEMA_KEYWORDS.has(key)) continue;

    if (key === "anyOf" || key === "oneOf") {
      if (Array.isArray(value)) {
        const collapsed = compactUnionBranches(value, hasProperties);
        if (collapsed) Object.assign(result, collapsed);
      }
      continue;
    }

    if (key === "type" && Array.isArray(value)) {
      result.type = collapseTypeArray(value);
      continue;
    }

    if (key === "properties" && isRecord(value)) {
      const properties: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        properties[propName] = isRecord(propSchema)
          ? compactSchemaNode(propSchema)
          : propSchema;
      }
      result.properties = properties;
      continue;
    }

    if (key === "items") {
      if (isRecord(value)) {
        result.items = compactSchemaNode(value);
      } else if (Array.isArray(value)) {
        result.items = value.map((item) =>
          isRecord(item) ? compactSchemaNode(item) : item,
        );
      } else {
        result.items = value;
      }
      continue;
    }

    result[key] = isRecord(value) ? compactSchemaNode(value) : value;
  }

  return result;
}

function narrowReservedCompletionSchema(
  schema: Record<string, unknown>,
  toolName: string,
): Record<string, unknown> {
  const properties = isRecord(schema.properties) ? { ...schema.properties } : null;
  if (!properties) return schema;

  if (Object.hasOwn(properties, "schema")) {
    properties.schema = { type: "string" };
  }

  if (toolName === PRP_COMPLETION_TOOL_NAME && Object.hasOwn(properties, "reportedWorkDisposition")) {
    properties.reportedWorkDisposition = {
      type: "string",
      enum: ["done", "needs_review", "yielded"],
    };
  }

  if (isRecord(properties.completionClaim) && isRecord(properties.completionClaim.properties)) {
    const claimProps = { ...properties.completionClaim.properties };
    if (
      isRecord(claimProps.criteria)
      && isRecord(claimProps.criteria.items)
      && isRecord(claimProps.criteria.items.properties)
    ) {
      claimProps.criteria = {
        ...claimProps.criteria,
        items: {
          ...claimProps.criteria.items,
          properties: {
            ...claimProps.criteria.items.properties,
            status: { type: "string", enum: ["satisfied", "not_satisfied", "unknown"] },
          },
        },
      };
    }
    properties.completionClaim = {
      ...properties.completionClaim,
      properties: claimProps,
    };
  }

  if (
    isRecord(properties.verification)
    && isRecord(properties.verification.items)
    && isRecord(properties.verification.items.properties)
  ) {
    const verifyProps = { ...properties.verification.items.properties };
    if (Object.hasOwn(verifyProps, "status")) {
      verifyProps.status = {
        type: "string",
        enum: ["passed", "failed", "not_run", "blocked", "skipped"],
      };
    }
    if (Object.hasOwn(verifyProps, "reasonCode")) {
      verifyProps.reasonCode = { type: "string" };
    }
    properties.verification = {
      ...properties.verification,
      items: {
        ...properties.verification.items,
        properties: verifyProps,
      },
    };
  }

  return { ...schema, properties };
}

function narrowRequestHumanInputPayload(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  if (!isRecord(schema.properties) || !isRecord(schema.properties.payload)) {
    return schema;
  }
  const payload = schema.properties.payload;
  if (!isRecord(payload.properties) || !isRecord(payload.properties.questionSet)) {
    return schema;
  }
  const questionSet = payload.properties.questionSet;
  if (!isRecord(questionSet.properties) || !isRecord(questionSet.properties.questions)) {
    return schema;
  }
  const qsQuestions = questionSet.properties.questions;
  const qsItem = isRecord(qsQuestions.items) ? qsQuestions.items : null;
  const qsItemProps = qsItem && isRecord(qsItem.properties) ? qsItem.properties : null;
  if (!qsItemProps) return schema;

  // Keep payload.version, payload.questions, payload.target, payload.qualityReview,
  // and questionSet's required question fields intact; only simplify deeply nested
  // optional sub-objects inside questionSet.questions[].
  const compactQsItemProps: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(qsItemProps)) {
    if (k === "options" && isRecord(v)) {
      compactQsItemProps[k] = {
        type: "array",
        items: {
          type: "object",
          required: ["id", "label"],
          properties: { id: { type: "string" }, label: { type: "string" } },
        },
      };
    } else if (k === "customAnswer" && isRecord(v)) {
      compactQsItemProps[k] = {
        type: "object",
        properties: { enabled: { type: "boolean" } },
      };
    } else {
      compactQsItemProps[k] = v;
    }
  }

  return {
    ...schema,
    properties: {
      ...schema.properties,
      payload: {
        ...payload,
        properties: {
          ...payload.properties,
          questionSet: {
            ...questionSet,
            properties: {
              ...questionSet.properties,
              questions: {
                ...qsQuestions,
                items: {
                  ...qsItem,
                  properties: compactQsItemProps,
                },
              },
            },
          },
        },
      },
    },
  };
}

export function compactAntigravityInputSchema(
  inputSchema: Record<string, unknown>,
  toolName?: string,
): Record<string, unknown> {
  const compacted = compactSchemaNode(inputSchema);
  if (toolName === PRP_COMPLETION_TOOL_NAME || toolName === PRP_BLOCK_TOOL_NAME) {
    return narrowReservedCompletionSchema(compacted, toolName);
  }
  if (toolName === "request_human_input") {
    return narrowRequestHumanInputPayload(compacted);
  }
  return compacted;
}

export function compactAntigravityToolDefinition(
  tool: RunnerToolDefinition,
): RunnerToolDefinition {
  const reservedDescription = CONCISE_RESERVED_DESCRIPTIONS[tool.name];
  const description = reservedDescription
    ?? (tool.description !== undefined ? truncateDescription(tool.description) : undefined);

  return {
    ...tool,
    ...(description !== undefined ? { description } : {}),
    inputSchema: compactAntigravityInputSchema(tool.inputSchema, tool.name),
  };
}
