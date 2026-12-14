import { HttpError } from "../../errors.js";
import { parseObject } from "../../adapters/utils.js";

export type IssueMonitorAgentHoldCause = "agent_paused" | "agent_pending_approval" | "budget_blocked";

/**
 * A monitor dispatch refused because of the agent's current state, not the
 * monitor. A pause, a pending approval or a budget block lifts without the
 * monitor changing, so the scheduler keeps the monitor due instead of clearing it.
 * Returns null for any other error.
 */
export function issueMonitorAgentHoldCause(err: unknown): IssueMonitorAgentHoldCause | null {
  if (!(err instanceof HttpError) || err.status !== 409) return null;
  const details = parseObject(err.details);
  if (details.reason === "paused") return "agent_paused";
  if (details.reason === "pending_approval") return "agent_pending_approval";
  if (typeof details.scopeType === "string" && details.scopeType.trim()) return "budget_blocked";
  return null;
}

/** Comment posted when a monitor is cleared because it could not be dispatched. */
export function issueMonitorDispatchSkippedComment(input: {
  issueLabel: string;
  reason: string;
  attemptCount: number;
}) {
  return [
    `Paperclip cleared the scheduled monitor for ${input.issueLabel} because it could not be dispatched: ${input.reason}`,
    "",
    `- Attempt count: ${input.attemptCount}`,
    "",
    "Next action: fix the assignee or reassign this issue, then restore an explicit execution or waiting path if more work remains.",
  ].join("\n");
}
