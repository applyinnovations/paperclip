import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { activityLog, agentWakeupRequests, heartbeatRuns, issueComments, issues, routines, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { persistActivity } from "./activity-log.js";
import { boundRunIssueIdSql } from "./run-task-binding.js";
import { notifyRoutineExecutionStatus } from "./routine-execution-status-notifications.js";
import { notifyStatusCardIssueChange } from "./status-card-notifications.js";
import { notifyRunDispatch } from "./run-dispatch-notifications.js";
import { notifyTerminalWorkspaceWork } from "./terminal-workspace-work.js";

type Routine = Pick<typeof routines.$inferSelect, "companyId" | "id" | "assigneeAgentId">;
type Reason = "routine_archived" | "routine_missing" | "routine_paused";

function pending(routine: Routine) {
  return and(
    eq(issues.companyId, routine.companyId), eq(issues.originKind, "routine_execution"),
    eq(issues.originId, routine.id), eq(issues.status, "todo"),
    isNull(issues.checkoutRunId), isNull(issues.executionRunId), isNull(issues.assigneeUserId),
    routine.assigneeAgentId
      ? or(eq(issues.assigneeAgentId, routine.assigneeAgentId), isNull(issues.assigneeAgentId))
      : isNull(issues.assigneeAgentId),
  );
}

async function cancelIssues(tx: Db, companyId: string, ids: string[], reason: Reason) {
  if (!ids.length) return;
  const now = new Date();
  await tx.update(issues).set({ status: "cancelled", cancelledAt: now, updatedAt: now,
    monitorNextCheckAt: null, monitorWakeRequestedAt: null })
    .where(and(eq(issues.companyId, companyId), inArray(issues.id, ids)));
  // Write system notices directly. An ordinary comment would request a new wake.
  await tx.insert(issueComments).values(ids.map(issueId => ({
    companyId, issueId, authorType: "system" as const,
    body: reason === "routine_missing" ? "Execution cancelled because the routine no longer exists."
      : "Execution cancelled because the routine was archived before work started.",
  })));
  await notifyRoutineExecutionStatus(tx, ids.length === 1 ? ids[0] : undefined, companyId);
  await notifyStatusCardIssueChange(tx, companyId);
  await notifyTerminalWorkspaceWork(tx, ids.length === 1 ? `issue:${ids[0]}` : undefined);
  await notifyRunDispatch(tx, ids.length === 1 ? { companyId, issueId: ids[0] } : { companyId, everyTask: true });
}

// All callers hold the issue locks. Lock wakes before runs, as queue edits do.
// A receipt can predate run creation (including a paused agent's saved intent).
async function withdraw(tx: Db, companyId: string, ids: string[], reason: Reason, onlyRunId?: string) {
  if (!ids.length) return { cancelledRuns: 0, cancelledWakes: 0 };
  const queued = and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.status, "queued"),
    onlyRunId ? eq(heartbeatRuns.id, onlyRunId) : inArray(boundRunIssueIdSql(), ids));
  const now = new Date();
  const terminal = { status: "cancelled", finishedAt: now, updatedAt: now, error: reason };
  const wakes = await tx.update(agentWakeupRequests).set(terminal).where(and(
    eq(agentWakeupRequests.companyId, companyId),
    inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution", "claimed"]),
    or(
      inArray(agentWakeupRequests.runId, tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(queued)),
      inArray(agentWakeupRequests.id, tx.select({ id: heartbeatRuns.wakeupRequestId }).from(heartbeatRuns).where(queued)),
      onlyRunId ? undefined : and(isNull(agentWakeupRequests.runId),
        inArray(sql`coalesce(${agentWakeupRequests.payload}->>'issueId', ${agentWakeupRequests.payload}->>'taskId')`, ids)),
    ),
  )).returning({ id: agentWakeupRequests.id });
  const runs = await tx.update(heartbeatRuns).set({ ...terminal, errorCode: reason })
    .where(queued).returning({ id: heartbeatRuns.id });
  return { cancelledRuns: runs.length, cancelledWakes: wakes.length };
}

// Called under the routine update lock. A claim that won the issue lock first
// has already stamped executionRunId and is excluded by the locked predicate.
export async function archivePendingExecutions(tx: Db, routine: Routine, preserve: string[] = []) {
  const { companyId, id } = routine;
  const rows = await tx.select({ id: issues.id }).from(issues).where(pending(routine)).orderBy(issues.id).for("update");
  const keep = new Set(preserve.map(value => value.toLowerCase()));
  const ids = rows.map(row => row.id).filter(issueId => !keep.has(issueId));
  const preserved = rows.map(row => row.id).filter(issueId => keep.has(issueId));
  // Bound statement parameters even for large backlogs. All batches share
  // the archive transaction and the same locked set.
  const counts = { cancelledRuns: 0, cancelledWakes: 0 };
  for (let offset = 0; offset < ids.length; offset += 500) {
    const batch = ids.slice(offset, offset + 500);
    await cancelIssues(tx, companyId, batch, "routine_archived");
    const result = await withdraw(tx, companyId, batch, "routine_archived");
    counts.cancelledRuns += result.cancelledRuns;
    counts.cancelledWakes += result.cancelledWakes;
  }
  return persistActivity(tx, {
    companyId, actorType: "system", actorId: "system", action: "routine.archived",
    entityType: "routine", entityId: id,
    details: { cancelledIssues: ids.length, ...counts, preserveIssueIds: preserved },
  });
}

type Target = { id: string; originKind?: string | null; originId?: string | null };

// Take the routine lock before the issue lock, in the same order as archive.
// The early pass avoids charging attempts. The claim pass holds through start.
export async function suppressInactiveRoutineRun(tx: Db, run: typeof heartbeatRuns.$inferSelect, target: Target) {
  const { companyId } = run;
  const id = target.originId;
  if (target.originKind !== "routine_execution" || !id) return false;
  const [routine] = isUuidLike(id) ? await tx.select({
    status: routines.status, assigneeAgentId: routines.assigneeAgentId,
  }).from(routines).where(and(eq(routines.companyId, companyId), eq(routines.id, id))).for("share") : [];
  if (routine && routine.status !== "archived" && routine.status !== "paused") return false;
  const [issue] = await tx.select({
    id: issues.id, status: issues.status, assigneeAgentId: issues.assigneeAgentId,
    assigneeUserId: issues.assigneeUserId, checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId,
  }).from(issues).where(and(eq(issues.companyId, companyId),
    eq(issues.id, target.id), eq(issues.originKind, "routine_execution"), eq(issues.originId, id))).for("update");
  // Without a routine row, the queued agent is the remaining ownership evidence.
  const assignee = routine ? routine.assigneeAgentId : run.agentId;
  if (!issue || issue.assigneeUserId || (issue.assigneeAgentId && issue.assigneeAgentId !== assignee)) return false;

  // Pause withdraws the wake only. The task remains available for a fresh wake
  // after resume. Preservation also keeps the lead, never permission to run it.
  const reason = !routine ? "routine_missing" : routine.status === "paused" ? "routine_paused" : "routine_archived";
  const { cancelledRuns } = await withdraw(tx, companyId, [issue.id], reason, run.id);
  if (!cancelledRuns) return true;
  if (issue.executionRunId === run.id) {
    await tx.update(issues).set({ executionRunId: null, executionAgentNameKey: null, executionLockedAt: null })
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issue.id)));
  }
  if (reason === "routine_paused" || issue.status !== "todo" || issue.checkoutRunId || issue.executionRunId) return true;
  if (routine) {
    const [archive] = await tx.select({ details: activityLog.details }).from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.entityType, "routine"), eq(activityLog.entityId, id),
      eq(activityLog.actorType, "system"), eq(activityLog.action, "routine.archived"),
    )).orderBy(desc(activityLog.createdAt)).limit(1);
    const preserved = archive?.details?.preserveIssueIds;
    if (Array.isArray(preserved) && preserved.includes(issue.id)) return true;
  }
  await cancelIssues(tx, companyId, [issue.id], reason);
  return true;
}
