import { and, eq, sql } from "drizzle-orm";
import { heartbeatRuns, type agents, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { executionFailureRetryCount } from "../execution-recovery-attempt.js";
import {
  planWorkspaceSelfHeal,
  WORKSPACE_SELF_HEAL_REFUSED_ACTION,
  WORKSPACE_SELF_HEAL_RETRY_REASON,
  WORKSPACE_SELF_HEAL_WAKE_REASON,
  type WorkspaceSelfHealQuarantine,
} from "../workspace-self-heal.js";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;

export type WorkspaceSelfHealRetryDependencies = {
  scheduleBoundedRetryForRun: (run: HeartbeatRun, agent: Agent, opts?: {
    retryReason?: string;
    wakeReason?: string;
    workspaceSelfHealQuarantine?: WorkspaceSelfHealQuarantine | null;
  }) => Promise<{ outcome: string }>;
  appendRunEvent: (run: HeartbeatRun, event: {
    eventType: string;
    stream?: "system" | "stdout" | "stderr";
    level?: "info" | "warn" | "error";
    message?: string;
    payload?: Record<string, unknown>;
  }) => Promise<unknown>;
};

/**
 * The setup-failure lane for workspace self-heal (see `workspace-self-heal.ts`).
 * Returns the bounded retry's outcome when this lane owns the failure, or
 * null so the caller keeps its existing escalation. A refusal records its
 * safety verdict on the run and in the activity log, then returns null: the
 * operator recovery hold that follows carries that evidence.
 */
export function createWorkspaceSelfHealRetry(db: Db, deps: WorkspaceSelfHealRetryDependencies) {
  return async function scheduleWorkspaceSelfHealRetryIfEligible(
    projectedRun: HeartbeatRun,
    agent: Agent,
    input: { sourceBusy: boolean },
  ) {
    // The caller's run may carry a size-bounded resultJson projection; the
    // plan reads the full validation payload and recovery evidence.
    const [run] = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, projectedRun.id), eq(heartbeatRuns.companyId, projectedRun.companyId)));
    if (!run) return null;
    const plan = await planWorkspaceSelfHeal(db, run, {
      sourceBusy: input.sourceBusy,
      failureRetriesUsed: executionFailureRetryCount(run),
    }).catch((error) => {
      logger.warn({ err: error, runId: run.id }, "workspace self-heal planning failed; keeping the recovery hold");
      return null;
    });
    if (!plan) return null;

    if (plan.kind === "refused") {
      const evidence = {
        reason: plan.reason,
        refusal: plan.refusal,
        executionWorkspaceId: plan.executionWorkspaceId,
        safety: plan.safety,
        attempts: plan.attempts,
      };
      await db.update(heartbeatRuns)
        .set({ resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({ workspaceSelfHeal: evidence })}::jsonb` })
        .where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId)))
        .catch((error) => logger.warn({ err: error, runId: run.id }, "failed to record the workspace self-heal refusal"));
      await deps.appendRunEvent(run, {
        eventType: "lifecycle",
        stream: "system",
        level: "warn",
        message: `Workspace self-heal refused (${plan.refusal}); the workspace was left untouched for an operator.`,
        payload: { workspaceSelfHeal: evidence },
      }).catch(() => undefined);
      await logActivity(db, {
        companyId: run.companyId,
        actorType: "system",
        actorId: "heartbeat",
        agentId: run.agentId,
        runId: run.id,
        action: WORKSPACE_SELF_HEAL_REFUSED_ACTION,
        entityType: plan.executionWorkspaceId ? "execution_workspace" : "issue",
        entityId: plan.executionWorkspaceId ?? run.issueId ?? run.id,
        details: { ...evidence, issueId: run.issueId, oldWorkspaceId: plan.executionWorkspaceId, newWorkspaceId: null,
          safetyVerdict: plan.safety?.verdict ?? null },
      }).catch((error) => logger.warn({ err: error, runId: run.id }, "failed to log the workspace self-heal refusal"));
      return null;
    }

    await deps.appendRunEvent(run, {
      eventType: "lifecycle",
      stream: "system",
      level: "info",
      message: plan.quarantine
        ? `Workspace self-heal: the broken workspace was moved aside (${plan.quarantine.safetyVerdict}); retrying in a fresh workspace.`
        : `Workspace self-heal: retrying after ${plan.reason}.`,
      payload: { workspaceSelfHeal: { reason: plan.reason, quarantine: plan.quarantine, safety: plan.safety } },
    }).catch(() => undefined);
    return deps.scheduleBoundedRetryForRun(run, agent, {
      retryReason: WORKSPACE_SELF_HEAL_RETRY_REASON,
      wakeReason: WORKSPACE_SELF_HEAL_WAKE_REASON,
      workspaceSelfHealQuarantine: plan.quarantine,
    });
  };
}
