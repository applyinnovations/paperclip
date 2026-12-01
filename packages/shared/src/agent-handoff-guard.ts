/**
 * Agent hand-off guard: text patterns that an agent may not hand to a human.
 *
 * Rerunning a CI check or retrying a release is the job of the agent that owns
 * the step. When an agent assigns an issue to a user (on create or by
 * reassignment), the server matches the issue title and description against
 * these patterns and refuses the hand-off on a match.
 *
 * Operators replace the list with Instance → General
 * `agentHandoffDenyPatterns`. Absent means these defaults; an empty list turns
 * the guard off. Each entry is a JavaScript regular expression source, matched
 * case-insensitively.
 */

// Requests, not reports: past-tense forms ("retried", "retriggered") are left
// out so status prose such as "release publication retriggered" passes.
const RERUN_VERB = String.raw`(?:re-?run(?:s|ning)?|retr(?:y|ies|ying)|re-?trigger(?:s|ing)?)`;
const CI_NOUN = String.raw`(?:checks?|ci|pipelineruns?|pipelines?|workflows?|releases?)`;
// "Near" means within a short span of the same sentence.
const NEAR = String.raw`[^.!?\n]{0,60}?`;
// A slash command starts the text or follows whitespace, a quote or a bracket,
// so file paths such as `src/test` don't match.
const COMMAND_START = String.raw`(?<=^|[\s\x60'"(\[])`;

export const DEFAULT_AGENT_HANDOFF_DENY_PATTERNS: readonly string[] = Object.freeze([
  String.raw`${COMMAND_START}/retest\b`,
  String.raw`${COMMAND_START}/ok-to-test\b`,
  String.raw`${COMMAND_START}/test[ \t]+\S`,
  String.raw`\b${RERUN_VERB}\b${NEAR}\b${CI_NOUN}\b`,
  String.raw`\b${CI_NOUN}\b${NEAR}\b${RERUN_VERB}\b`,
  String.raw`\brerequest`,
]);

export const AGENT_HANDOFF_DENY_PATTERN_MAX_COUNT = 100;
export const AGENT_HANDOFF_DENY_PATTERN_MAX_LENGTH = 500;

/** Returns an error message when `source` is not a usable pattern, else null. */
export function agentHandoffDenyPatternError(source: string): string | null {
  try {
    new RegExp(source, "i");
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : "Invalid regular expression";
  }
}

export type AgentHandoffDenyField = "title" | "description";

export interface AgentHandoffDenyMatch {
  field: AgentHandoffDenyField;
  pattern: string;
  matchedText: string;
  /** The role that owns the rerun: a release retry or a PR check rerun. */
  ownerRole: "Release Manager" | "Engineer";
}

/**
 * The first deny pattern that matches the title or description, or null.
 * Patterns that fail to compile are skipped.
 *
 * The whole of each field is scanned: a request after long pasted logs must
 * not slip through. The default patterns run in linear time (the "near" span
 * is bounded), so a description at the request-body limit stays cheap.
 */
export function matchAgentHandoffDenyPattern(
  input: { title?: string | null; description?: string | null },
  patterns: readonly string[] = DEFAULT_AGENT_HANDOFF_DENY_PATTERNS,
): AgentHandoffDenyMatch | null {
  const fields: Array<[AgentHandoffDenyField, string]> = [];
  if (input.title) fields.push(["title", input.title]);
  if (input.description) fields.push(["description", input.description]);
  if (fields.length === 0) return null;
  for (const pattern of patterns) {
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, "im");
    } catch {
      continue;
    }
    for (const [field, text] of fields) {
      const match = regex.exec(text);
      if (!match) continue;
      const matchedText = match[0].trim();
      const releaseText = /\brelease/i.test(matchedText) || (field === "description" && /\brelease/i.test(input.title ?? ""));
      return {
        field,
        pattern,
        matchedText,
        ownerRole: releaseText ? "Release Manager" : "Engineer",
      };
    }
  }
  return null;
}

/** The 422 message an agent gets when the guard refuses its hand-off. */
export function agentHandoffDenyMessage(match: AgentHandoffDenyMatch): string {
  const owner = match.ownerRole === "Release Manager"
    ? "This looks like a release retry, which the Release Manager owns."
    : "This looks like a check rerun, which the Engineer who owns the PR does.";
  return [
    `Agents cannot hand a CI rerun or release retry to a user (the issue ${match.field} matches "${match.matchedText}").`,
    owner,
    'Rerun it yourself: follow the "Re-run a check" how-to in the board-handoff or delivery-chain skill.',
    "If you truly cannot rerun it (a tooling gap), open a blocking issue assigned to your CTO with the exact error, and mark your issue blocked by it.",
    "If this is a different human-only step, describe that step without asking for a rerun.",
  ].join(" ");
}
