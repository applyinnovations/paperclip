/**
 * A run cannot consume an interaction response it resolved itself (an agent
 * accepting its own confirmation). `materializeNativeInteractionResponses`
 * refuses such a wake with this code before any provider work starts.
 *
 * The refusal is deterministic: every retry of the same wake carries the same
 * interaction and is refused again, so callers treat it as a non-retryable
 * preflight failure instead of a transient one.
 */
export const NATIVE_INTERACTION_SELF_APPROVAL = "native_interaction_self_approval";

/** Interaction kinds whose resolver may never be the agent that consumes them. */
const CONFIRMATION_INTERACTION_KINDS: ReadonlySet<string> = new Set([
  "request_confirmation",
  "request_checkbox_confirmation",
]);

/**
 * True when the bridge would refuse to deliver this resolved interaction to
 * `agentId` as a self-approval. Mirrors the bridge guard for the facts known
 * before a run exists (the resolving run is not compared here).
 */
export function isSelfResolvedInteractionFor(
  interaction: { kind: string; createdByAgentId: string | null; resolvedByAgentId: string | null },
  agentId: string,
): boolean {
  if (interaction.resolvedByAgentId !== agentId) return false;
  return CONFIRMATION_INTERACTION_KINDS.has(interaction.kind) || interaction.createdByAgentId === agentId;
}

/** Duck-typed so heartbeat modules need not import the bridge's module graph. */
export function isNativeInteractionSelfApprovalError(error: unknown): boolean {
  return error instanceof Error
    && error.name === "NativeInteractionBridgeError"
    && (error as Error & { code?: unknown }).code === NATIVE_INTERACTION_SELF_APPROVAL;
}
