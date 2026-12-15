import { describe, expect, it } from "vitest";
import type { NativeEvidenceAssessment } from "./evidence-classifier.js";
import { arbitrateNativeStatus, NATIVE_RESPONSE_WAKE_WAITING_REASON } from "./status-arbiter.js";
import { RESPONSE_WAKE_AUTHORITY_MISSING_REASON } from "./response-wake-authority.js";

// A Standard task's yield: "waiting on external PR" with no remaining work listed.
const unbackedWait = {
  objectiveClaimSatisfied: true, objectiveSatisfied: true, allCriteriaSatisfied: true, verificationPassed: true,
  hasFailedVerification: false, hasBlockingRemainingWork: false, reportedDisposition: "yielded",
  summary: "Waiting on an external PR", contractRevisionMatches: true, criterionAssessments: [],
  verificationAssessments: [], verificationCaveats: [], acceptedEvidenceRefs: [], missingRequirements: [],
  rejectedEvidence: [], unverifiableEvidence: [], blocker: null,
  continuation: { kind: "response_wake", summary: "waiting on external PR", idempotencyKey: "k1" },
  attentionRequests: [], ignoredAttentionRequests: [],
} as NativeEvidenceAssessment;

const arbitrate = (overrides: Partial<Parameters<typeof arbitrateNativeStatus>[0]> = {}) => arbitrateNativeStatus({
  assessment: unbackedWait, terminalState: "succeeded", workspaceFinalizeStatus: "succeeded",
  agentId: "agent", priorIssueStatus: "in_progress", ...overrides,
});

describe("response_wake wait authority", () => {
  it("never settles an unbacked response_wake as a silent wait", () => {
    const first = arbitrate();
    expect(first.reasonCode).toBe(RESPONSE_WAKE_AUTHORITY_MISSING_REASON);
    expect(first.reasonCode).not.toBe(NATIVE_RESPONSE_WAKE_WAITING_REASON);
    expect(first.effects).toEqual([expect.objectContaining({ kind: "enqueue_continuation", continuationKind: "same_agent",
      idempotencyKey: "native-completion-incomplete", summary: expect.stringContaining("set_task_monitor") })]);
    // The bounded repair already ran: keep the status and record a recovery step.
    const second = arbitrate({ allowIncompleteContinuation: false });
    expect(second).toMatchObject({ statusAction: "preserve", toStatus: "in_progress", reasonCode: RESPONSE_WAKE_AUTHORITY_MISSING_REASON });
    expect(second.effects).toEqual([expect.objectContaining({ kind: "record_finalization_error", cause: RESPONSE_WAKE_AUTHORITY_MISSING_REASON })]);
  });

  it.each([
    { name: "external chat", input: { externalChatResponseWaitAuthorization: "authorized" as const }, reasonCode: "external_chat_response_waiting" },
    { name: "Board response", input: { boardResponseWaitAuthorized: true, boardResponseWaitOrigin: true }, reasonCode: "board_response_waiting" },
    { name: "accepted plan wait", input: { planWaitAuthorized: true }, reasonCode: "native_plan_accepted_waiting_for_continuation" },
    { name: "pending interaction", input: { governanceGate: { kind: "interaction" as const, id: "card" } }, reasonCode: "governed_response_waiting" },
    { name: "pending approval", input: { governanceGate: { kind: "approval" as const, id: "approval" } }, reasonCode: "governed_response_waiting" },
    { name: "conversation", input: { isConversation: true }, reasonCode: NATIVE_RESPONSE_WAKE_WAITING_REASON },
    { name: "unresolved dependency", input: { hasUnresolvedIssueBlockers: true }, reasonCode: NATIVE_RESPONSE_WAKE_WAITING_REASON },
    { name: "pending child completion", input: { hasPendingChildCompletion: true }, reasonCode: NATIVE_RESPONSE_WAKE_WAITING_REASON },
    { name: "pause hold", input: { hasActivePauseHold: true }, reasonCode: NATIVE_RESPONSE_WAKE_WAITING_REASON },
    { name: "scheduled monitor", input: { monitorWaitAuthorized: true }, reasonCode: NATIVE_RESPONSE_WAKE_WAITING_REASON },
  ])("keeps the $name wait unchanged", ({ input, reasonCode }) => {
    const decision = arbitrate(input);
    expect(decision.reasonCode).toBe(reasonCode);
    expect(decision.effects.some(effect => effect.kind === "enqueue_continuation" || effect.kind === "record_finalization_error")).toBe(false);
  });

  it("keeps revoked chat and superseded Board waits passive", () => {
    expect(arbitrate({ externalChatResponseWaitAuthorization: "revoked" }).reasonCode).toBe("external_chat_response_wait_authorization_lost");
    expect(arbitrate({ boardResponseWaitOrigin: true }).reasonCode).toBe("board_response_wait_superseded");
  });
});
