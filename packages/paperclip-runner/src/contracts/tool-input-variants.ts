/**
 * Cross-field rules for agent-facing tools whose advertised input schema is a
 * plain object (see `providerToolSchemaShapeIssues`). Each rule matches the
 * root oneOf/anyOf/allOf/if-then the schema used to carry, so an input is
 * accepted exactly when the previous strict schema accepted it. Callers run
 * this after the flat schema has accepted the input. A rejection names what is
 * wrong and how to send the call correctly.
 */
type Input = Record<string, unknown>;

const has = (input: Input, key: string) => Object.hasOwn(input, key);
const record = (value: unknown): Input | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Input : null;

/** Copyable payload shown in the correction; tests check that it is admitted. */
export const QUESTIONS_PAYLOAD_EXAMPLE = Object.freeze({
  questionSet: { schema: "paperclip.question_set.v1", questions: [{ id: "<id>", prompt: "<question>", required: true, answerMode: "text" }] },
});

/**
 * Every copyable JSON example a correction can show, with the tool and
 * argument it belongs to. Tests require each example in a message to be
 * listed here and to pass that tool's advertised schema and variant rules.
 */
export const TOOL_INPUT_CORRECTION_EXAMPLES: readonly { tool: string; argument: string; value: unknown }[] = Object.freeze([
  { tool: "request_human_input", argument: "payload", value: QUESTIONS_PAYLOAD_EXAMPLE },
]);

function requestHumanInput(input: Input): string[] {
  if (input.interactionKind === "project_git_authorization") {
    const projectId = record(input.payload)?.projectId;
    return typeof projectId === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(projectId)
      ? [] : ["project_git_authorization requires payload.projectId, the project's UUID."];
  }
  if (input.interactionKind !== "questions") return [];
  const payload = record(input.payload);
  if (payload && (has(payload, "questionSet") || has(payload, "questions"))) return [];
  return [`interactionKind: "questions" requires payload.questionSet: send payload: ${JSON.stringify(QUESTIONS_PAYLOAD_EXAMPLE)}${payload ? ", alongside the payload fields you already sent" : ""}.`];
}

const CANCELLED_DISPOSITIONS: ReadonlySet<unknown> = new Set(["cancelled", "canceled"]);

function finish(input: Input): string[] {
  const problems: string[] = [];
  const cancelled = CANCELLED_DISPOSITIONS.has(input.reportedWorkDisposition);
  if (input.reportedWorkDisposition !== "yielded" && has(input, "continuation") && input.continuation !== null) {
    problems.push("continuation is only for reportedWorkDisposition: \"yielded\". Use continuation: null or omit it for done, completed, needs_review, or cancelled.");
  }
  const cancellation = has(input, "cancellation") && input.cancellation !== null;
  if (cancelled && !record(input.cancellation)) {
    problems.push("reportedWorkDisposition: \"cancelled\" requires cancellation: { reason, evidence } with reason superseded, obsolete, duplicate or reconciled_already_done and evidence naming the superseding issue, pull request or commit.");
  }
  if (!cancelled && cancellation) {
    problems.push("cancellation is only for reportedWorkDisposition: \"cancelled\". Use cancellation: null or omit it for done, completed, needs_review, or yielded.");
  }
  if (cancelled && Array.isArray(input.attentionRequests) && input.attentionRequests.length > 0) {
    problems.push("reportedWorkDisposition: \"cancelled\" takes no attentionRequests. Send attentionRequests: [] or omit it.");
  }
  return problems;
}

const RULES: Readonly<Record<string, (input: Input) => string[]>> = {
  request_human_input: requestHumanInput,
  paperclip_finish: finish,
};

export const TOOL_INPUT_VARIANT_TOOLS: readonly string[] = Object.freeze(Object.keys(RULES));

/** Returns a named rejection, or null when the cross-field rules hold. */
export function toolInputVariantError(tool: string, input: unknown): string | null {
  const rule = Object.hasOwn(RULES, tool) ? RULES[tool] : undefined;
  const value = record(input);
  if (!rule || !value) return null;
  const problems = rule(value);
  return problems.length ? `Invalid tool input for ${tool}: ${problems.join(" ")}` : null;
}
