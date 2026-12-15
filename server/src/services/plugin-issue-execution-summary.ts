import type { Db } from "@paperclipai/db";
import type {
  ExecutionBlocker,
  TaskInterruptionPresentation,
} from "@paperclipai/shared";
import type {
  PluginIssueExecutionBlockerSummary,
  PluginIssueInterruptionSummary,
} from "@paperclipai/plugin-sdk";
import { getExecutionBlocker } from "./execution-blocker.js";
import { taskInterruptionPresentation } from "./task-interruption-presentation.js";

/**
 * Project a full `TaskInterruptionPresentation` down to the compact,
 * non-sensitive fields exposed to plugins via `issues.get`.
 * Omits freeform error strings and secret-bearing details.
 */
export function summarizePluginIssueInterruption(
  presentation: TaskInterruptionPresentation | null | undefined,
): PluginIssueInterruptionSummary | null {
  if (!presentation) return null;
  return {
    state: presentation.state,
    canRetry: presentation.canRetry,
    nextRetryAt: presentation.nextRetryAt ?? null,
    responsibility: presentation.responsibility,
    observedRunId: presentation.observedRunId ?? null,
  };
}

/**
 * Project a full `ExecutionBlocker` down to the compact, non-sensitive hold
 * fields exposed to plugins via `issues.get`.
 * Omits raw run error text and diagnostic messages.
 */
export function summarizePluginIssueExecutionBlocker(
  blocker: ExecutionBlocker | null | undefined,
): PluginIssueExecutionBlockerSummary | null {
  if (!blocker) return null;
  return {
    cause: blocker.cause,
    canContinue: Boolean(blocker.canContinue),
    canRetry: Boolean(blocker.canRetry),
    runStatus: blocker.runStatus ?? null,
  };
}

export type PluginIssueExecutionSummaryIssue = Parameters<
  typeof taskInterruptionPresentation
>[1] &
  NonNullable<Parameters<typeof getExecutionBlocker>[3]>["lockedIssue"];

/**
 * Read read-only interruption and execution-hold summaries for an already
 * company- and privacy-authorized issue.
 */
export async function readPluginIssueExecutionSummary(
  db: Db,
  companyId: string,
  issue: PluginIssueExecutionSummaryIssue,
): Promise<{
  interruption: PluginIssueInterruptionSummary | null;
  executionBlocker: PluginIssueExecutionBlockerSummary | null;
}> {
  const [rawInterruption, rawExecutionBlocker] = await Promise.all([
    taskInterruptionPresentation(db, issue),
    getExecutionBlocker(db, companyId, issue.id, { lockedIssue: issue }),
  ]);
  return {
    interruption: summarizePluginIssueInterruption(rawInterruption),
    executionBlocker: summarizePluginIssueExecutionBlocker(rawExecutionBlocker),
  };
}
