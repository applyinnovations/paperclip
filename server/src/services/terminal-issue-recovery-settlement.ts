import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueRecoveryActions } from "@paperclipai/db";
import {
  EXECUTION_RECONCILIATION_CAUSES,
  isNativeWorkspaceExportRepairCause,
  requiresExecutionReconciliation,
} from "@paperclipai/shared";
import { logActivity, type ActivityPublication } from "./activity-log.js";
import { TERMINAL_SOURCE_RETAINED_RECOVERY_CAUSES } from "./attention-source-eligibility.js";
import { issueRecoveryActionService } from "./issue-recovery-actions.js";
import { unreconciledNativeExportPredicate } from "./native-runtime/native-workspace-reconstruction.js";
import { hasRequiredWorkspaceRecovery } from "./workspace-restore-recovery-state.js";

/** System recovery work that is still running owns its action until it settles. */
const IN_FLIGHT_SYSTEM_RECOVERY_STATES = new Set(["scheduled", "running", "awaiting_evidence"]);

function systemRecoveryInFlight(evidence: Record<string, unknown> | null | undefined) {
  const systemRecovery = evidence?.systemRecovery;
  if (!systemRecovery || typeof systemRecovery !== "object") return false;
  const state = (systemRecovery as Record<string, unknown>).state;
  return typeof state === "string" && IN_FLIGHT_SYSTEM_RECOVERY_STATES.has(state);
}

/**
 * Settle the open recovery action of a task that is closing, so nothing about
 * it stays in `/attention`. Call it with the transaction that writes the
 * terminal status: the action it resolves is the one open at that moment, and
 * the resolution and its activity entry commit or roll back with the close.
 * It records the same stale-source outcome the issue routes' source
 * revalidation records, so every close path reads alike. Causes a close does
 * not settle (board stop confirmation, a held saved result) and running system
 * recovery stay with their own owners, the same holds the recovery reconciler
 * applies to terminal sources; the attention feed hides them instead.
 */
export async function settleRecoveryActionsForTerminalIssue(
  tx: Db,
  issue: { id: string; companyId: string; status: string; identifier?: string | null },
  closedBy: { agentId: string | null; userId: string | null; runId: string | null },
  options: {
    /** A caller that resolves this action itself in the same transaction. */
    callerResolvesActionId?: string | null;
    publications?: ActivityPublication[];
  } = {},
) {
  if (issue.status !== "done" && issue.status !== "cancelled") return null;
  const recoveries = issueRecoveryActionService(tx);
  const active = await recoveries.getActiveForIssue(issue.companyId, issue.id, tx);
  if (!active) return null;
  if (options.callerResolvesActionId && active.id === options.callerResolvesActionId) return null;
  if ((TERMINAL_SOURCE_RETAINED_RECOVERY_CAUSES as readonly string[]).includes(active.cause)) return null;
  if (systemRecoveryInFlight(active.evidence)) return null;
  const resolved = await recoveries.resolveActiveForIssue({
    companyId: issue.companyId,
    sourceIssueId: issue.id,
    actionId: active.id,
    status: "cancelled",
    outcome: "cancelled",
    resolutionNote: `Recovery action became stale because the source issue reached ${issue.status}.`,
  }, tx);
  if (!resolved) return null;
  await logActivity(tx, {
    companyId: issue.companyId,
    actorType: "system",
    actorId: "recovery",
    agentId: null,
    runId: closedBy.runId,
    action: "issue.recovery_action_resolved",
    entityType: "issue",
    entityId: issue.id,
    details: {
      identifier: issue.identifier ?? null,
      recoveryActionId: resolved.id,
      recoveryActionStatus: resolved.status,
      outcome: resolved.outcome,
      sourceIssueStatus: issue.status,
      resolutionNote: resolved.resolutionNote,
      source: "source_revalidation",
      trigger: "issue_terminal_transition",
      closedByAgentId: closedBy.agentId,
      closedByUserId: closedBy.userId,
    },
  }, options.publications);
  return resolved;
}

/** Run outcomes that leave unverified side effects for an operator to reconcile. */
function isReconciliationRunErrorCode(code: unknown) {
  return code === "execution_reconciliation_required" || requiresExecutionReconciliation(typeof code === "string" ? code : null);
}

/**
 * Why an open recovery action must survive parking its source in `backlog`, or
 * null when parking may settle it. Parking defers the task; it never confirms
 * what an interrupted run did. Reconciliation holds — on the action itself,
 * recorded on its latest run, or retained on another unreconciled action of the
 * same source — and retained workspace results stay with their owners. So do
 * the causes a close keeps (board stop confirmation) and running system
 * recovery.
 */
export async function parkedIssueRecoveryRetentionReason(
  tx: Db,
  issue: { id: string; companyId: string },
  active: { id: string; cause: string; evidence: Record<string, unknown> | null | undefined },
): Promise<string | null> {
  if (requiresExecutionReconciliation(active.cause)) return "execution_reconciliation_required";
  const evidence = active.evidence ?? {};
  if (isReconciliationRunErrorCode(evidence.latestRunErrorCode) || isReconciliationRunErrorCode(evidence.runErrorCode)
    || isReconciliationRunErrorCode(evidence.originalFailureCode)) {
    return "execution_reconciliation_required";
  }
  if ((TERMINAL_SOURCE_RETAINED_RECOVERY_CAUSES as readonly string[]).includes(active.cause)) return "owner_stop_confirmation_required";
  if (isNativeWorkspaceExportRepairCause(active.cause) || hasRequiredWorkspaceRecovery(evidence)) return "workspace_recovery_required";
  if (systemRecoveryInFlight(evidence)) return "system_recovery_in_flight";
  // The same retained holds the recovery-actions read model lists for a source.
  const [retainedHold] = await tx
    .select({ id: issueRecoveryActions.id })
    .from(issueRecoveryActions)
    .where(and(
      eq(issueRecoveryActions.companyId, issue.companyId),
      eq(issueRecoveryActions.sourceIssueId, issue.id),
      ne(issueRecoveryActions.id, active.id),
      or(
        unreconciledNativeExportPredicate(),
        and(
          sql`${issueRecoveryActions.evidence}->'automaticRecovery'->>'replay' = 'blocked'`,
          inArray(issueRecoveryActions.cause, [...EXECUTION_RECONCILIATION_CAUSES]),
        ),
      ),
    ))
    .limit(1);
  return retainedHold ? "execution_reconciliation_required" : null;
}

export const PARKED_ISSUE_RECOVERY_RESOLUTION_NOTE = "Auto-resolved when the source issue moved to backlog.";

/**
 * Settle the open recovery action of a task parked in `backlog`, so a deferred
 * task does not keep an alert that asks someone to restart it. Call it with the
 * transaction that writes the status: the resolution and its activity entry
 * commit or roll back with the move. It wakes nobody; reconciliation holds and
 * other retained recoveries are left open (see
 * `parkedIssueRecoveryRetentionReason`).
 */
export async function settleRecoveryActionsForParkedIssue(
  tx: Db,
  issue: { id: string; companyId: string; status: string; identifier?: string | null },
  parkedBy: { agentId: string | null; userId: string | null; runId: string | null },
  options: {
    /** A caller that resolves this action itself in the same transaction. */
    callerResolvesActionId?: string | null;
    publications?: ActivityPublication[];
  } = {},
) {
  if (issue.status !== "backlog") return null;
  const recoveries = issueRecoveryActionService(tx);
  const active = await recoveries.getActiveForIssue(issue.companyId, issue.id, tx);
  if (!active) return null;
  if (options.callerResolvesActionId && active.id === options.callerResolvesActionId) return null;
  if (await parkedIssueRecoveryRetentionReason(tx, issue, active)) return null;
  const resolved = await recoveries.resolveActiveForIssue({
    companyId: issue.companyId,
    sourceIssueId: issue.id,
    actionId: active.id,
    status: "cancelled",
    outcome: "cancelled",
    resolutionNote: PARKED_ISSUE_RECOVERY_RESOLUTION_NOTE,
  }, tx);
  if (!resolved) return null;
  await logActivity(tx, {
    companyId: issue.companyId,
    actorType: "system",
    actorId: "recovery",
    agentId: null,
    runId: parkedBy.runId,
    action: "issue.recovery_action_resolved",
    entityType: "issue",
    entityId: issue.id,
    details: {
      identifier: issue.identifier ?? null,
      recoveryActionId: resolved.id,
      recoveryActionStatus: resolved.status,
      outcome: resolved.outcome,
      sourceIssueStatus: issue.status,
      resolutionNote: resolved.resolutionNote,
      source: "source_revalidation",
      trigger: "issue_backlog_transition",
      parkedByAgentId: parkedBy.agentId,
      parkedByUserId: parkedBy.userId,
    },
  }, options.publications);
  return resolved;
}
