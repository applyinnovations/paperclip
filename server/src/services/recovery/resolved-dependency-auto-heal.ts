/**
 * Move a stranded blocked issue whose blockers are all done back to `todo`
 * (`reconcileResolvedDependencyWakeBackstop`).
 *
 * The backstop already re-wakes such an issue, but left it `blocked`: an owner
 * that never ran, or that ran and stopped without changing the status, left
 * the issue looking blocked on work that had finished, and every board view
 * and liveness check kept treating it as waiting. The backstop's caller has
 * already ruled out the reasons an issue may stay blocked on purpose (its
 * owner blocked it itself, a pending interaction, a pause hold, a live run, a
 * failing-wake breaker); this file checks the rest under the issue lock:
 *
 * - no declared external wait (`unblockDescriptor`);
 * - no execution recovery hold;
 * - still the same blocked cycle (`blockedTransitionAt`), so a newer block by
 *   anyone is left alone.
 *
 * The `done` blocker edges stay, as the record of what the issue waited on.
 */
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { issues, type Db } from "@paperclipai/db";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { executeIssuePostCommitActions, issueService, listIssueDependencyReadinessMap, type IssuePostCommitAction } from "../issues.js";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { getExecutionBlocker } from "../execution-blocker.js";

export const RESOLVED_DEPENDENCY_AUTO_HEAL_REASON_CODE = "resolved_dependency_backstop_auto_healed";

const ACTOR_ID = "issue_graph_liveness_backstop";

class AutoHealRaced extends Error {}

type UpdateIssue = (id: string, data: {
  status: "todo";
  beforeLockedUpdate: (tx: unknown, locked: typeof issues.$inferSelect) => Promise<void>;
}) => Promise<unknown>;

export type ResolvedDependencyAutoHealOutcome = "healed" | "unblock_descriptor" | "recovery_hold" | "raced";

function sameInstant(a: Date | string | null | undefined, b: Date | string | null | undefined) {
  const at = (value: Date | string | null | undefined) => value == null ? null : new Date(value).getTime();
  return at(a) === at(b);
}

export async function autoHealResolvedDependencyBlockedIssue(db: Db, updateIssue: UpdateIssue, input: {
  companyId: string;
  issueId: string;
  agentId: string;
  blockedTransitionAt: Date | string | null;
  unblockDescriptor: unknown;
  blockerIssueIds: string[];
  source: string;
  triggerRunId?: string | null;
}): Promise<ResolvedDependencyAutoHealOutcome> {
  if (input.unblockDescriptor) return "unblock_descriptor";
  if (await getExecutionBlocker(db, input.companyId, input.issueId, { recoveryHoldOnly: true })) return "recovery_hold";
  try {
    await updateIssue(input.issueId, {
      status: "todo",
      beforeLockedUpdate: async (_tx, locked) => {
        if (locked.companyId !== input.companyId || locked.status !== "blocked" || locked.unblockDescriptor
          || !sameInstant(locked.blockedTransitionAt, input.blockedTransitionAt)) {
          throw new AutoHealRaced();
        }
      },
    });
  } catch (err) {
    if (err instanceof AutoHealRaced) return "raced";
    throw err;
  }
  // The update itself does not log; this row is the audit of the move.
  const [row] = await db.select({ status: issues.status }).from(issues)
    .where(and(eq(issues.companyId, input.companyId), eq(issues.id, input.issueId)));
  await logActivity(db, {
    companyId: input.companyId,
    actorType: "system",
    actorId: ACTOR_ID,
    agentId: input.agentId,
    action: "issue.updated",
    entityType: "issue",
    entityId: input.issueId,
    details: {
      status: row?.status ?? "todo",
      _previous: { status: "blocked" },
      reasonCode: RESOLVED_DEPENDENCY_AUTO_HEAL_REASON_CODE,
      source: input.source,
      blockerIssueIds: input.blockerIssueIds,
      ...(input.triggerRunId ? { triggerRunId: input.triggerRunId } : {}),
    },
  });
  return "healed";
}

/** A person has no agent wake. Publish the transition itself after commit. */
export async function unblockUserDependency(db: Db, companyId: string, issueId: string, source: string) {
  const publications: ActivityPublication[] = [];
  const actions: IssuePostCommitAction[] = [];
  const moved = await db.transaction(async tx => {
    const [issue] = await tx.select().from(issues).where(and(
      eq(issues.id, issueId), eq(issues.companyId, companyId), eq(issues.status, "blocked"),
      isNull(issues.assigneeAgentId), isNotNull(issues.assigneeUserId), isNull(issues.hiddenAt),
    )).for("update");
    if (!issue || await issueRecoveryActionService(tx).getActiveForIssue(companyId, issueId)) return false;
    const readiness = (await listIssueDependencyReadinessMap(tx, companyId, [issueId], true)).get(issueId);
    if (!readiness?.isDependencyReady || !readiness.blockerIssueIds.length) return false;
    const updated = await issueService(tx as unknown as Db).update(issueId, {
      status: "todo", companyGuard: companyId,
    }, tx, publications, actions);
    if (!updated) return false;
    await logActivity(tx, {
      companyId, actorType: "system", actorId: ACTOR_ID, action: "issue.updated", entityType: "issue", entityId: issueId,
      details: { status: updated.status, _previous: { status: "blocked" }, source,
        reasonCode: RESOLVED_DEPENDENCY_AUTO_HEAL_REASON_CODE, blockerIssueIds: readiness.blockerIssueIds },
    }, publications);
    return true;
  });
  publications.forEach(publishActivity);
  await executeIssuePostCommitActions(db, actions);
  return moved;
}
