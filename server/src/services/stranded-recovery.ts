import { and, eq, inArray } from "drizzle-orm";
import { issueRecoveryActions, type Db, type issues } from "@paperclipai/db";
import { requiresExecutionReconciliation } from "@paperclipai/shared";
import { conflict } from "../errors.js";
import { logActivity, type ActivityPublication } from "./activity-log.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { issueRecoveryActionService } from "./issue-recovery-actions.js";
import { hasUnverifiedNativeWorkspaceFinalizationOwner } from "./native-runtime/native-workspace-finalization-recovery-state.js";

// Older rows can store the generic blocker code instead of a specific incident.
export function isReconciliationHold(cause: string | null) {
  return cause === "execution_reconciliation_required" || requiresExecutionReconciliation(cause);
}

/** The PATCH transaction already holds the source row. Lock the card as well,
 * since a recovery writer can refresh its cause without changing its id. */
export async function settleStrandedRecoveryOnUnblock(
  tx: Db, issue: typeof issues.$inferSelect, runId: string | null, publications: ActivityPublication[],
) {
  const [active] = await tx.select().from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, issue.companyId), eq(issueRecoveryActions.sourceIssueId, issue.id),
    inArray(issueRecoveryActions.status, ["active", "escalated"]),
  )).limit(1).for("update");
  if (!active) return;
  const hold = isReconciliationHold(active.cause) ? { ...active, recoveryActionId: active.id }
    : await getExecutionBlocker(tx, issue.companyId, issue.id, { recoveryHoldOnly: true });
  if (hold?.recoveryActionId) {
    throw conflict("Issue stays blocked until its execution recovery hold is released.", {
      issueId: issue.id, recoveryActionId: hold.recoveryActionId, cause: hold.cause, nextAction: hold.nextAction,
    });
  }
  if (active.kind !== "stranded_assigned_issue" || await hasUnverifiedNativeWorkspaceFinalizationOwner(tx, active)) return;
  const resolved = await issueRecoveryActionService(tx).resolveActiveForIssue({
    companyId: issue.companyId, sourceIssueId: issue.id, actionId: active.id,
    status: "resolved", outcome: "restored",
    resolutionNote: "The source issue moved from blocked to todo and no longer needs stranded task recovery.",
  }, tx);
  if (!resolved) return;
  await logActivity(tx, {
    companyId: issue.companyId, actorType: "system", actorId: "recovery", agentId: null, runId,
    action: "issue.recovery_action_resolved", entityType: "issue", entityId: issue.id,
    details: { identifier: issue.identifier, recoveryActionId: resolved.id, recoveryActionStatus: resolved.status,
      outcome: resolved.outcome, sourceIssueStatus: issue.status, resolutionNote: resolved.resolutionNote,
      source: "source_revalidation", trigger: "issue_update" },
  }, publications);
}
