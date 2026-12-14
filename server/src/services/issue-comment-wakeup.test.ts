import { describe, expect, it } from "vitest";
import { shouldWakeAssigneeForIssueComment } from "./issue-comment-wakeup.js";

describe("shouldWakeAssigneeForIssueComment", () => {
  it("suppresses explicit resume from the run that currently owns the issue", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: true,
        resumeRequested: true,
        commentCreatedByRunId: "run-current",
        issueAtCommentStart: {
          checkoutRunId: "run-current",
          executionRunId: "run-current",
        },
        reopened: false,
        currentStatus: "in_progress",
      }),
    ).toBe(false);
  });

  it("preserves explicit resume from a completed prior run", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: true,
        resumeRequested: true,
        commentCreatedByRunId: "run-prior",
        issueAtCommentStart: {
          checkoutRunId: "run-current",
          executionRunId: "run-current",
        },
        reopened: false,
        currentStatus: "in_progress",
      }),
    ).toBe(true);
  });

  it("keeps ordinary self-comments inert", () => {
    expect(
      shouldWakeAssigneeForIssueComment({
        selfComment: true,
        resumeRequested: false,
        commentCreatedByRunId: "run-prior",
        issueAtCommentStart: {},
        reopened: false,
        currentStatus: "in_progress",
      }),
    ).toBe(false);
  });

  it("does not wake a closed issue unless the comment reopened it", () => {
    const base = {
      selfComment: false,
      resumeRequested: false,
      issueAtCommentStart: {},
      currentStatus: "done",
    };
    expect(
      shouldWakeAssigneeForIssueComment({ ...base, reopened: false }),
    ).toBe(false);
    expect(shouldWakeAssigneeForIssueComment({ ...base, reopened: true })).toBe(
      true,
    );
  });

  it("does not wake the assignee for the note that moves a task to backlog", () => {
    const base = {
      selfComment: false,
      resumeRequested: false,
      commentCreatedByRunId: null,
      issueAtCommentStart: {},
      reopened: false,
      currentStatus: "backlog",
    };
    expect(shouldWakeAssigneeForIssueComment({ ...base, previousStatus: "todo" })).toBe(false);
    // A later comment on a task already in backlog still reaches its assignee.
    expect(shouldWakeAssigneeForIssueComment({ ...base, previousStatus: "backlog" })).toBe(true);
    expect(shouldWakeAssigneeForIssueComment(base)).toBe(true);
    // An explicit resume request is new direction, not the deferral note.
    expect(shouldWakeAssigneeForIssueComment({ ...base, previousStatus: "todo", resumeRequested: true })).toBe(true);
  });
});
