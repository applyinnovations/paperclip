import { describe, expect, it } from "vitest";
import {
  buildExecutionReviewParticipantRecoveryNoticeSeed,
  buildExecutionReviewParticipantUnavailableNoticeSeed,
} from "./stranded-notice.js";

describe("stranded recovery notice seeds for unreachable review stages", () => {
  it.each([
    ["recovery", buildExecutionReviewParticipantRecoveryNoticeSeed],
    ["unavailable", buildExecutionReviewParticipantUnavailableNoticeSeed],
  ])("review participant %s seed names an executor-only stage instead of the reviewer runtime", (_label, build) => {
    const seed = build({
      deadlock: {
        stageId: "approval-stage",
        stageIndex: 1,
        stageType: "approval",
        reason: "executor_is_only_participant",
        executor: { type: "user", agentId: null, userId: "board-user" },
      },
    });
    expect(seed.title).toBe("Review can never complete");
    expect(seed.body).toContain("the executor is the only participant of execution stage 2 (approval)");
    expect(seed.body).not.toContain("reviewer runtime");
    expect(seed.nextAction).toContain("add a participant other than the executor to stage 2 (approval)");
  });
});
