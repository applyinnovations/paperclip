import { environmentLeases, heartbeatRuns, type Db } from "@paperclipai/db";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { parseObject } from "../../adapters/utils.js";
import { logger } from "../../middleware/logger.js";
import type { HeartbeatRunCompletionDependencies } from "./run-completion.js";

type Run = typeof heartbeatRuns.$inferSelect;
type NoticeInput = Pick<HeartbeatRunCompletionDependencies, "appendRunEvent" | "issuesSvc"> & {
  run: Run;
  issueId: string | null;
  resultJson: Record<string, unknown> | null | undefined;
  sandboxDisposition: "stop_and_retain" | "destroy";
};

async function recentFailures(db: Db, run: Run, issueId: string) {
  const recent = await db.select({
    unconfirmed: sql<boolean>`${heartbeatRuns.resultJson} #> '{idleAfterResult,cleanupConfirmed}' = 'false'::jsonb`,
  }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId),
    eq(heartbeatRuns.agentId, run.agentId),
    sql`coalesce(${heartbeatRuns.issueId}::text, ${heartbeatRuns.nativeIssueId}::text,
      ${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId') = ${issueId}`,
    ne(heartbeatRuns.id, run.id),
  )).orderBy(desc(heartbeatRuns.createdAt)).limit(9);
  return 1 + recent.filter(row => row.unconfirmed).length;
}

async function hasStopReceipt(db: Db, run: Run) {
  const [receipt] = await db.select({ id: environmentLeases.id }).from(environmentLeases).where(and(
    eq(environmentLeases.companyId, run.companyId),
    eq(environmentLeases.heartbeatRunId, run.id),
    eq(environmentLeases.cleanupStatus, "success"),
    sql`${environmentLeases.metadata} #>> '{sandboxStopAndRetainReceipt,runId}' = ${run.id}`,
  )).limit(1);
  return Boolean(receipt);
}

// Completion records the warning immediately. Publish the issue notice after
// lease release so a requested stop is never mistaken for a provider receipt.
export async function recordIdleCleanupNotice(db: Db, input: NoticeInput) {
  const evidence = parseObject(input.resultJson?.idleAfterResult);
  if (evidence.cleanupConfirmed !== false) return;
  const { run, sandboxDisposition } = input;
  const issueId = input.issueId ?? run.issueId;
  const workspace = run.contextSnapshot?.executionWorkspaceId;
  const executionWorkspaceId = typeof workspace === "string" ? workspace : null;
  const resultPreserved = run.status === "succeeded";
  const cleanupFailureReason = typeof evidence.cleanupFailureReason === "string" ? evidence.cleanupFailureReason : "unknown";
  const cleanupDiagnostic = typeof evidence.cleanupDiagnostic === "string"
    ? evidence.cleanupDiagnostic : "Background process cleanup could not be verified.";
  const warn = (err: unknown) => logger.warn({ err, runId: run.id, issueId }, "Could not report idle cleanup");
  try {
    await input.appendRunEvent(run, {
      eventType: "idle_after_result_cleanup_unconfirmed", level: "warn", stream: "system",
      message: cleanupDiagnostic,
      payload: {
        runId: run.id, issueId, executionWorkspaceId, cleanupFailureReason, cleanupDiagnostic,
        survivingProcesses: evidence.survivingProcesses ?? null, resultPreserved, sandboxDisposition,
      },
    });
  } catch (err) {
    warn(err);
  }
  if (!issueId) return;

  return async () => {
    try {
      const count = await recentFailures(db, run, issueId).catch(err => { warn(err); return 1; });
      const stopped = sandboxDisposition === "stop_and_retain" &&
        await hasStopReceipt(db, run).catch(err => { warn(err); return false; });
      const body = [
        `${cleanupDiagnostic} (\`${cleanupFailureReason}\`)`,
        `Run ${run.id}${executionWorkspaceId ? `, workspace ${executionWorkspaceId}` : ""}.`,
        resultPreserved ? "The completed result and comments were preserved."
          : "No successful result was recorded. Existing comments were preserved.",
        sandboxDisposition === "destroy" ? "The sandbox is set for removal (destroy)."
          : stopped ? "The sandbox lease stopped cleanly (stop_and_retain). Workspace files were retained."
          : "The sandbox stop (stop_and_retain) is unconfirmed. Check the lease before resuming work.",
        count > 1 ? `Cleanup was unconfirmed in ${count} recent runs by this agent on this issue.` : "",
        cleanupFailureReason === "proc_unavailable"
          ? "Use a sandbox with /proc for detached process checks, or verify the provider stops all processes at lease release."
          : "Check long-lived background jobs and daemons. Adjust idleAfterResultSec if they need more time.",
      ].filter(Boolean).join("\n\n");
      await input.issuesSvc.addComment(issueId, body, { runId: run.id }, {
        authorType: "system",
        presentation: { kind: "system_notice", tone: "warning", title: "Idle cleanup unconfirmed",
          density: "compact", detailsDefaultOpen: false },
      });
    } catch (err) {
      warn(err);
    }
  };
}
