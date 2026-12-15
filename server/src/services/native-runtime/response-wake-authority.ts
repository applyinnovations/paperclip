import type { NativeAuthoritativeIssueStatus, NativeStatusDecision } from "./status-arbiter.js";

export const RESPONSE_WAKE_AUTHORITY_MISSING_REASON = "response_wake_wait_authority_missing";

/**
 * How to wait instead. Shared by the in-turn completion feedback and the
 * settlement continuation so the agent gets the same correction either way.
 */
export const RESPONSE_WAKE_AUTHORITY_CORRECTION =
  "A response_wake yield needs something that will wake this task, and this task has none: no pending question or approval card, " +
  "no Board comment that started this run, no active external chat, no accepted plan wait, and no unresolved dependency. " +
  "Paperclip will not leave the task waiting silently. Choose one: " +
  "(a) for a timed or external check (CI, a pull request, a rollout), call set_task_monitor, confirm its schedule, then report yielded with continuation.kind \"monitor\"; " +
  "(b) to ask a person, call request_human_input and then yield response_wake while its card is pending; " +
  "(c) if work cannot continue, call paperclip_block with a concrete wake target: link the blocking Paperclip task with set_dependencies, " +
  "name the exact GitHub issue or pull request (owner/repo#N or its URL) in unblockAction, or use blocker.owner.kind \"user\" when a person must act; " +
  "(d) otherwise continue the work and report done. Do not repeat completed work.";

/** Verified wait authorities the arbiter has not already settled before the generic response_wake branch. */
export function hasResidualResponseWakeAuthority(input: {
  isConversation?: boolean;
  hasUnresolvedIssueBlockers?: boolean;
  hasPendingChildCompletion?: boolean;
  hasActivePauseHold?: boolean;
  monitorWaitAuthorized?: boolean;
}) {
  return Boolean(
    input.isConversation ||
    input.hasUnresolvedIssueBlockers ||
    input.hasPendingChildCompletion ||
    input.hasActivePauseHold ||
    input.monitorWaitAuthorized,
  );
}

/**
 * A response_wake yield with no verified wait authority must not rest as a
 * silent in_progress wait. The agent is continued once with the correction;
 * a second miss keeps the status and opens a recovery step.
 */
export function unbackedResponseWakeDecision(input: {
  priorIssueStatus: NativeAuthoritativeIssueStatus;
  agentId: string;
  allowIncompleteContinuation?: boolean;
}): Omit<NativeStatusDecision, "policyVersion"> {
  if (input.allowIncompleteContinuation === false) {
    return {
      statusAction: "preserve", toStatus: input.priorIssueStatus,
      reasonCode: RESPONSE_WAKE_AUTHORITY_MISSING_REASON, unblockDescriptor: null,
      effects: [{ kind: "record_finalization_error", cause: RESPONSE_WAKE_AUTHORITY_MISSING_REASON,
        nextAction: "The agent ended its turn waiting for a response that nothing will deliver. Ask it to schedule a monitor, ask a question, report a concrete blocker, or finish the work.",
        agentId: input.agentId }],
    };
  }
  return {
    statusAction: "in_progress", toStatus: "in_progress",
    reasonCode: RESPONSE_WAKE_AUTHORITY_MISSING_REASON, unblockDescriptor: null,
    effects: [{
      kind: "enqueue_continuation", continuationKind: "same_agent",
      summary: RESPONSE_WAKE_AUTHORITY_CORRECTION,
      // The bounded incomplete-report key: a second miss gets the recovery step.
      idempotencyKey: "native-completion-incomplete", agentId: input.agentId,
    }],
  };
}
