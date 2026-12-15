import { agents, environmentLeases, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import { hasWorkspaceRestoreFailure, isUuidLike } from "@paperclipai/shared";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { issueRecoveryActionService } from "./issue-recovery-actions.js";
import { issueService } from "./issues.js";
import { publishLiveEvent } from "./live-events.js";
import { holdOwnsBlockedStatus } from "./recovery-hold-blocked-status.js";
import { notifyAgentStatusDispatch, notifyScheduledRetryDispatch } from "./run-dispatch-notifications.js";
import { activeProviderPackDigest, artifactDigest, PROVIDER_ARTIFACT_INCOMPATIBLE_CODE as code,
  PROVIDER_ARTIFACT_WAIT_KEY, PROVIDER_ARTIFACT_WAIT_RETRY_REASON, requiresProviderPack,
  resolveProviderArtifactIdentity, type ProviderArtifactWait } from "./provider-artifact-wait.js";

type Run = typeof heartbeatRuns.$inferSelect;
type Agent = typeof agents.$inferSelect;
type Scope = { companyId?: string; environmentId?: string; verifiedDigest?: string; verifiedAgentId?: string };
const actor = { actorType: "system", actorId: "provider-artifact-recovery" } as const;
const record = (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : {};
const id = (value: unknown) => typeof value === "string" && isUuidLike(value) ? value : null;

export async function escalateArtifactHold(db: Db, run: Run, issueId: string | null,
  wait: ProviderArtifactWait, escalatedReason: string) {
  const { companyId, agentId, id: runId } = run;
  if (!issueId) return;
  const providerArtifact = { ...wait, escalatedReason };
  await db.transaction(async tx => {
    const [issue] = await tx.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId),
      eq(issues.assigneeAgentId, agentId), eq(issues.executionRunId, runId),
      inArray(issues.status, ["todo", "in_progress", "in_review"]))).for("update");
    if (!issue || issue.assigneeUserId) return;
    const blocked = await issueService(tx as unknown as Db).update(issueId, { status: "blocked" }, tx);
    if (blocked?.status !== "blocked") return;
    await issueRecoveryActionService(tx as unknown as Db).upsertSourceScoped({
      companyId, sourceIssueId: issueId, kind: "active_run_watchdog", cause: code,
      ownerType: "board", returnOwnerAgentId: agentId, fingerprint: `${code}:${runId}`,
      supersedeOnIdentityChange: true, wakePolicy: null,
      evidence: { runId, previousStatus: issue.status, providerArtifact,
        nativeFailureBlock: { runId, statusVersion: blocked.statusVersion } },
      nextAction: "Check the provider pack and agent image. Paperclip will retry when a compatible version becomes available.",
    });
    await logActivity(tx as unknown as Db, { ...actor, companyId, runId, entityType: "issue", entityId: issueId,
      action: "issue.provider_artifact_hold_escalated", details: { previousStatus: issue.status, providerArtifact } });
    logger.warn({ event: "provider_artifact_hold.escalated", companyId, issueId, runId, providerArtifact });
  });
}

// Resolve the environment from the failed execution, never from a new instance default.
async function environmentFor(db: Db, run: Run, stamp: Record<string, unknown>) {
  const saved = id(stamp.environmentId) ?? id(record(run.contextSnapshot?.paperclipEnvironment).id);
  if (saved) return saved;
  const [lease] = await db.select({ environmentId: environmentLeases.environmentId }).from(environmentLeases)
    .where(and(eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id)))
    .orderBy(desc(environmentLeases.acquiredAt)).limit(1);
  return lease?.environmentId ?? null;
}

async function reconcile(db: Db, scope: Scope) {
  const counts = { accelerated: 0, restored: 0, cleared: 0 };
  const company = scope.companyId;
  const now = new Date();
  let pack: Promise<string | null> | undefined;
  const verified = scope.verifiedAgentId && company ? await db.select().from(agents).where(and(
    eq(agents.companyId, company), eq(agents.id, scope.verifiedAgentId))).then(rows => rows[0]) : null;
  async function candidate(agent: Agent, run: Run, stamp: Record<string, unknown>) {
    const environmentId = await environmentFor(db, run, stamp);
    if (!environmentId || (scope.environmentId && environmentId !== scope.environmentId)) return null;
    const kind = record(record(run.runnerProfileJson?.nativeExecutionInput).provider).kind ?? agent.adapterConfig?.provider;
    const usesPack = !!stamp.providerPackDigest || requiresProviderPack(true, kind);
    const current = await resolveProviderArtifactIdentity(db, agent, environmentId,
      usesPack ? scope.verifiedDigest ?? await (pack ??= activeProviderPackDigest()) : null);
    if (!current.environmentName || (!current.runtimeImageDigest && !current.providerPackDigest)
      || (stamp.runtimeImageDigest && !current.runtimeImageDigest)
      || (stamp.providerPackDigest && !current.providerPackDigest)) return null;
    if (scope.verifiedDigest) {
      if (!verified || !usesPack) return null;
      const probe = await resolveProviderArtifactIdentity(db, verified, environmentId, scope.verifiedDigest);
      if (probe.sandboxAdapterType !== current.sandboxAdapterType) return null;
    }
    const changed = (current.providerPackDigest && current.providerPackDigest !== stamp.providerPackDigest)
      || (current.runtimeImageDigest && current.runtimeImageDigest !== stamp.runtimeImageDigest);
    if (!changed && !scope.verifiedDigest) return null;
    return current;
  }

  const waits = await db.select({ run: heartbeatRuns, agent: agents }).from(heartbeatRuns)
    .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
    .where(and(company ? eq(heartbeatRuns.companyId, company) : undefined, eq(heartbeatRuns.status, "scheduled_retry"),
      eq(heartbeatRuns.scheduledRetryReason, PROVIDER_ARTIFACT_WAIT_RETRY_REASON), gt(heartbeatRuns.scheduledRetryAt, now)));
  for (const { run, agent } of waits) {
    const stamp = record(run.contextSnapshot?.[PROVIDER_ARTIFACT_WAIT_KEY]);
    if (!await candidate(agent, run, stamp)) continue;
    await db.transaction(async tx => {
      await notifyScheduledRetryDispatch(tx, { companyId: run.companyId, runId: run.id });
      const rows = await tx.update(heartbeatRuns).set({ scheduledRetryAt: now, updatedAt: now })
        .where(and(eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.id, run.id),
          eq(heartbeatRuns.status, "scheduled_retry"), eq(heartbeatRuns.scheduledRetryReason, PROVIDER_ARTIFACT_WAIT_RETRY_REASON),
          gt(heartbeatRuns.scheduledRetryAt, now))).returning({ id: heartbeatRuns.id });
      counts.accelerated += rows.length;
    });
  }

  const errors = await db.select().from(agents).where(and(company ? eq(agents.companyId, company) : undefined,
    eq(agents.status, "error"), eq(agents.lifecycleState, "ready")));
  for (const agent of errors) {
    const stamp = record(agent.metadata?.providerArtifactError);
    const runId = id(stamp.runId);
    const [run] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, agent.companyId),
      eq(heartbeatRuns.agentId, agent.id), runId ? eq(heartbeatRuns.id, runId) : undefined))
      .orderBy(desc(heartbeatRuns.createdAt)).limit(1);
    if (!run || (!runId && !agent.errorReason?.startsWith(code) && (run.errorCode !== code || run.status !== "failed"))) continue;
    const current = await candidate(agent, run, stamp);
    if (!current) continue;
    const issueId = run.nativeIssueId ?? run.issueId ?? id(run.contextSnapshot?.issueId);
    if (issueId && scope.verifiedDigest) {
      const [prior] = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, agent.companyId), eq(issueRecoveryActions.sourceIssueId, issueId),
        sql`${issueRecoveryActions.evidence}#>>'{providerArtifactAutoRecovery,attemptedDigest}' = ${artifactDigest(current)}`)).limit(1);
      if (prior) continue;
    }
    const cleared = await db.transaction(async tx => {
      await notifyAgentStatusDispatch(tx, { companyId: agent.companyId, agentId: agent.id });
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
      const [row] = await tx.update(agents).set({ status: "idle", errorReason: null, updatedAt: now,
        metadata: sql`${agents.metadata} - 'providerArtifactError'` }).where(and(eq(agents.companyId, agent.companyId),
        eq(agents.id, agent.id), eq(agents.status, "error"), eq(agents.updatedAt, agent.updatedAt))).returning();
      if (row) await logActivity(tx as unknown as Db, { ...actor, companyId: agent.companyId, runId: run.id,
        action: "agent.provider_artifact_error_cleared", entityType: "agent", entityId: agent.id, details: { ...current } });
      return row;
    });
    if (cleared) {
      counts.cleared++;
      publishLiveEvent({ companyId: agent.companyId, type: "agent.status", payload: { agentId: agent.id, status: "idle" } });
    }
  }

  const holds = await db.select({ action: issueRecoveryActions, run: heartbeatRuns, agent: agents }).from(issueRecoveryActions)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.companyId, issueRecoveryActions.companyId),
      sql`${heartbeatRuns.id}::text = ${issueRecoveryActions.evidence}->>'runId'`))
    .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
    .where(and(company ? eq(issueRecoveryActions.companyId, company) : undefined,
      eq(issueRecoveryActions.kind, "active_run_watchdog"), eq(issueRecoveryActions.cause, code),
      inArray(issueRecoveryActions.status, ["active", "escalated"])));
  for (const { action, run, agent } of holds) {
    const { companyId, sourceIssueId: issueId, evidence } = action;
    if (run.status !== "failed" || action.wakePolicy || evidence.providerSessionEstablished === true
      || evidence.providerArtifactReplayDenied || hasWorkspaceRestoreFailure(run.resultJson)
      || (run.nativeIssueId ?? run.issueId ?? run.contextSnapshot?.issueId) !== issueId) continue;
    const stamp = record(evidence.providerArtifact);
    const current = await candidate(agent, run, stamp);
    if (!current) continue;
    const attemptedDigest = artifactDigest(current);
    if (record(evidence.providerArtifactAutoRecovery).attemptedDigest === attemptedDigest) continue;
    await db.transaction(async tx => {
      const [issue] = await tx.select().from(issues).where(and(eq(issues.companyId, companyId),
        eq(issues.id, issueId), eq(issues.assigneeAgentId, agent.id))).for("update");
      if (!issue || issue.assigneeUserId || issue.executionRunId || issue.checkoutRunId || issue.unblockDescriptor
        || !holdOwnsBlockedStatus(action, issue, run)) return;
      const [prior] = await tx.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, issueId),
        sql`${issueRecoveryActions.evidence}#>>'{providerArtifactAutoRecovery,attemptedDigest}' = ${attemptedDigest}`)).limit(1);
      if (prior) return;
      const status = evidence.previousStatus === "in_review" || record(issue.executionState).status === "pending" ? "in_review" : "todo";
      const providerArtifactAutoRecovery = { ...current, attemptedDigest, recordedAt: now.toISOString() };
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.executionContinuation);
      const [resolved] = await tx.update(issueRecoveryActions).set({ status: "resolved", outcome: "restored",
        resolvedAt: now, updatedAt: now, returnOwnerAgentId: agent.id, evidence: {
          ...evidence, providerArtifactAutoRecovery, continuationDelivery: "pending",
          executionReconciliation: { runId: run.id, providerStopped: true, actionOutcome: "not_performed",
            outcomeEvidence: "Provider pack verification failed before the provider turn started.", actorId: actor.actorId,
            recordedAt: now.toISOString() },
        } }).where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.id, action.id),
        eq(issueRecoveryActions.status, action.status), eq(issueRecoveryActions.cause, code),
        sql`${issueRecoveryActions.evidence} = ${JSON.stringify(evidence)}::jsonb`)).returning();
      if (!resolved) return;
      await issueService(tx as unknown as Db).update(issueId, { status }, tx);
      await logActivity(tx as unknown as Db, { ...actor, companyId, runId: run.id, entityType: "issue", entityId: issueId,
        action: "issue.provider_artifact_auto_recovered", details: { status, recoveryActionId: action.id, attemptedDigest } });
      counts.restored++;
    });
  }
  logger.info({ event: "provider_artifact_auto_recovery.completed", ...scope, ...counts });
  return counts;
}

export async function recoverProviderArtifacts(db: Db, scope: Scope = {}) {
  return reconcile(db, scope).catch(err => {
    logger.warn({ err, ...scope }, "Provider artifact recovery failed");
    return null;
  });
}
