import { and, eq, inArray } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import type { PrpStructuredRunResult } from "../../vendor/paperclip-runner/index.js";
import { eligibleIssueMonitorWait } from "../issue-monitors.js";
import { resolveUnblockWakeTarget } from "../unblock-wake-target.js";
import { isPublishedGitHubReviewCompletionContinuation } from "./chat-attachment-reuse.js";
import { hasPendingNativeChildCompletion } from "./native-child-completion-delivery.js";
import { isNativeEnvironmentBlocker } from "./native-environment-blocker.js";
import { isNativePlanWaitResult } from "./native-plan-wait.js";
import { RESPONSE_WAKE_AUTHORITY_CORRECTION } from "./response-wake-authority.js";

type Run = typeof heartbeatRuns.$inferSelect;
type Issue = typeof issues.$inferSelect;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * The run was started by a direct user comment on this task, the origin the
 * settlement's Board response wait requires. Its exact source is re-proven
 * when the result settles; this only admits the report.
 */
async function startedByBoardComment(db: Db, run: Run, issueId: string) {
  if (!run.wakeupRequestId) return false;
  const [wake] = await db.select({ payload: agentWakeupRequests.payload, requestedByActorId: agentWakeupRequests.requestedByActorId })
    .from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.id, run.wakeupRequestId),
      eq(agentWakeupRequests.companyId, run.companyId),
      eq(agentWakeupRequests.agentId, run.agentId),
      eq(agentWakeupRequests.runId, run.id),
      eq(agentWakeupRequests.source, "automation"),
      inArray(agentWakeupRequests.reason, ["issue_commented", "issue_reopened_via_comment"]),
      eq(agentWakeupRequests.requestedByActorType, "user"),
    )).limit(1);
  const payload = record(wake?.payload);
  return Boolean(wake?.requestedByActorId) && payload.issueId === issueId && typeof payload.commentId === "string";
}

/**
 * A response_wake yield on a Standard task must name a verified wait. Call
 * after pending cards, approvals, review stages and unresolved dependencies
 * (each its own wait) have been ruled out and the external chat wait is not
 * applicable. Throws the correction when nothing would wake the task.
 */
export async function assertResponseWakeWaitAuthority(db: Db, input: { run: Run; issue: Issue; result: PrpStructuredRunResult }) {
  const { run, issue, result } = input;
  if (issue.workMode !== "standard") return;
  if (isPublishedGitHubReviewCompletionContinuation(result.continuation) || isNativePlanWaitResult(result)) return;
  if (await startedByBoardComment(db, run, issue.id)) return;
  const sourceIntentId = record(run.contextSnapshot).nativeStatusWakeIntentId;
  if (await hasPendingNativeChildCompletion(db, {
    companyId: run.companyId, issueId: issue.id, agentId: run.agentId, runId: run.id,
    sourceIntentId: typeof sourceIntentId === "string" ? sourceIntentId : null,
  })) return;
  throw new Error(RESPONSE_WAKE_AUTHORITY_CORRECTION);
}

export const PROSE_ONLY_BLOCKER_CORRECTION =
  "This blocker names nothing that will wake the task: it is owned by this agent or an external party, has no unresolved Paperclip dependency, " +
  "no pending question or approval, and no scheduled monitor, and its unblockAction names no GitHub issue or pull request. " +
  "A blocked task with only a prose reason ages silently. Choose one: " +
  "(a) if another Paperclip task must finish first, link it with set_dependencies (create_task first if needed), then call paperclip_block; " +
  "(b) name the exact GitHub issue or pull request that will unblock it in unblockAction (owner/repo#N or its URL); " +
  "(c) if a person must act or decide, use blocker.owner.kind \"user\" with the exact action they must take; " +
  "(d) for a timed or external check, stay in_progress: call set_task_monitor, then report yielded with continuation.kind \"monitor\". " +
  "Do not repeat completed work.";

/**
 * A self-owned or external blocker must name a concrete wake target. Call
 * after pending cards, approvals, review stages and unresolved dependencies
 * have been ruled out.
 */
export function assertBlockerWakeTarget(input: { run: Run; issue: Issue; result: PrpStructuredRunResult; selfOwnedAgentBlocker: boolean }) {
  const { run, issue, result } = input;
  const blocker = result.blocker;
  if (result.reportedWorkDisposition !== "blocked" || !blocker) return;
  if (blocker.owner.kind !== "external" && !(blocker.owner.kind === "agent" && input.selfOwnedAgentBlocker)) return;
  // An environment or tool outage is continued automatically in a fresh session.
  if (isNativeEnvironmentBlocker(result)) return;
  if (eligibleIssueMonitorWait(issue, run.agentId)) return;
  if (resolveUnblockWakeTarget({ unblockDescriptor: { action: blocker.unblockAction } })) return;
  throw new Error(PROSE_ONLY_BLOCKER_CORRECTION);
}
