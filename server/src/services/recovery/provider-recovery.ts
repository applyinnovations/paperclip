import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { agents, heartbeatRuns, issueRecoveryActions as actions, issues, type Db } from "@paperclipai/db";
import { persistActivity, publishActivity } from "../activity-log.js";
import { ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE } from "../environment-provider-unavailable-error.js";
import { attributeBlock, latestBlockEntry } from "../interruption-block-release.js";
import { getExecutionBlocker } from "../execution-blocker.js";
import { hasPendingAgentExecutionStage } from "../issue-execution-policy.js";
import { issueService } from "../issues.js";
import { notifyStatusCardIssueChange } from "../status-card-notifications.js";
import { taskInterruptionPresentation } from "../task-interruption-presentation.js";
import { deliverPendingRecoveryWakes, type RehomeWakeup } from "./legacy-workspace-rehome.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "./pause-hold-guard.js";
import { PROVIDER_BATCH_MS, PROVIDER_BATCH_SIZE, pendingProviderWake, providerHold, providerRunId, providerPaused, watchProviderHolds } from "./provider-lease-signal.js";

const WAKE = { key: "providerRecovery", actorId: "provider-recovery", forceFreshSession: false, allowReview: true, priorityOrder: true,
  readyAt: sql`(${actions.evidence}->>'providerReadyAt')::bigint` };
const NOTE = "provider_recovered";

type Candidate = { companyId: string; environmentId: string; issueId: string; actionId: string; agentId: string; runId: string; readyAt: number };

async function restore(tx: Db, row: Candidate) {
  const { companyId, issueId, runId, actionId, environmentId } = row;
  const [issue] = await tx.select().from(issues).where(and(eq(issues.companyId, companyId),
    eq(issues.id, issueId))).for("update");
  if (!issue || issue.hiddenAt || issue.assigneeUserId || issue.assigneeAgentId !== row.agentId || issue.executionRunId
      || issue.checkoutRunId || issue.unblockDescriptor || issue.monitorNextCheckAt
      || !["blocked", "in_progress", "todo", "in_review"].includes(issue.status)) return;
  const [action] = await tx.select().from(actions).where(and(providerHold, eq(actions.companyId, companyId),
    eq(actions.sourceIssueId, issueId), eq(actions.id, actionId))).for("update");
  if (!action || action.evidence.latestRunId !== runId || action.evidence.providerReadyAt !== row.readyAt
      || action.evidence.executionReconciliation || action.evidence.systemRecovery) return;
  if (issue.status === "blocked" && issue.blockedTransitionAt
      && issue.blockedTransitionAt.getTime() > action.createdAt.getTime() + 60_000) return;
  if (issue.status === "blocked") {
    const owner = attributeBlock(await latestBlockEntry(tx, issue), issue.assigneeAgentId);
    if (owner === "user" || owner === "assignee") return;
  }
  if (await isAutomaticRecoverySuppressedByPauseHold(tx, companyId, issueId)) return;
  const readiness = await issueService(tx).listDependencyReadiness(companyId, [issueId], tx);
  if (!readiness.get(issueId)?.isDependencyReady || await getExecutionBlocker(tx, companyId, issueId)) return;
  const interruption = await taskInterruptionPresentation(tx, issue);
  if (!interruption?.canRetry || interruption.observedRunId !== runId) return;
  const status = hasPendingAgentExecutionStage(issue, issue.assigneeAgentId) ? "in_review" : "todo";
  if (status === "todo" && (issue.status === "in_review" || issue.executionState?.status === "pending")) return;
  const now = new Date(Date.now());
  await notifyStatusCardIssueChange(tx, companyId);
  await tx.update(actions).set({ status: "resolved", outcome: "restored", resolutionNote: NOTE,
    resolvedAt: now, updatedAt: now, wakePolicy: null, returnOwnerAgentId: issue.assigneeAgentId,
    nextAction: "The environment is available again. Paperclip will continue the task.",
    evidence: { ...action.evidence, [WAKE.key]: { environmentId, runId, wake: "pending" } },
  }).where(and(eq(actions.id, actionId), eq(actions.companyId, companyId)));
  await tx.update(issues).set({ status, blockedTransitionAt: null, blockedOwnerNotifiedAt: null, updatedAt: now })
    .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
  const { publication } = await persistActivity(tx, { companyId, actorType: "system", actorId: WAKE.actorId,
    action: "issue.updated", entityType: "issue", entityId: issueId, runId,
    details: { status, reason: NOTE, recoveryActionId: actionId, environmentId, _previous: { status: issue.status } } });
  return publication;
}

async function drainBatch(db: Db, rows: Candidate[]) {
  const { companyId, environmentId } = rows[0]!;
  return db.transaction(async tx => {
    // Serialize concurrent recovery workers, including across replicas.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"provider-recovery:" + companyId + ":" + environmentId}, 0))`);
    const [last] = await tx.select({ at: actions.resolvedAt }).from(actions).where(and(eq(actions.companyId, companyId),
      eq(actions.resolutionNote, NOTE), sql`${actions.evidence}#>>'{providerRecovery,environmentId}' = ${environmentId}`))
      .orderBy(desc(actions.resolvedAt)).limit(1);
    const cooldown = (last?.at?.getTime() ?? 0) + PROVIDER_BATCH_MS;
    const restored = [];
    let retryAt = Infinity;
    for (const row of rows) {
      if (providerPaused(db, companyId, environmentId)) break;
      const due = Math.max(cooldown, row.readyAt);
      if (due > Date.now()) { retryAt = Math.min(retryAt, due); continue; }
      if (restored.length === PROVIDER_BATCH_SIZE) { retryAt = Date.now() + PROVIDER_BATCH_MS; break; }
      const publication = await restore(tx as unknown as Db, row);
      if (publication) restored.push(publication);
    }
    return { restored, retryAt };
  });
}

// Called from the active-action worker. The same worker owns the next
// deadline, and recovers pending delivery after a crash.
export async function recoverProviderHolds(db: Db, wake: RehomeWakeup, companyId: string | undefined,
  active: { action: typeof actions.$inferSelect }[]) {
  const companies = new Set(active.filter(({ action }) => action.cause === ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE
    && action.ownerType === "system").map(({ action }) => action.companyId));
  if (companyId) watchProviderHolds(db, companyId, companies.has(companyId));
  if (!companies.size) return null;
  let retryAt = Infinity;
  for (const company of companies) {
    watchProviderHolds(db, company, true);
    const candidates = await db.select({ companyId: actions.companyId, actionId: actions.id, issueId: issues.id,
      runId: heartbeatRuns.id, agentId: heartbeatRuns.agentId, environmentId: sql<string>`${heartbeatRuns.resultJson}#>>'{environmentProvider,environmentId}'`,
      readyAt: sql<number>`${actions.evidence}->'providerReadyAt'`,
    }).from(actions)
      .innerJoin(issues, and(eq(issues.companyId, actions.companyId), eq(issues.id, actions.sourceIssueId)))
      .innerJoin(agents, and(eq(agents.companyId, actions.companyId), eq(agents.id, issues.assigneeAgentId)))
      .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.companyId, actions.companyId), eq(heartbeatRuns.agentId, agents.id),
        eq(heartbeatRuns.id, providerRunId)))
      .where(and(providerHold, eq(actions.companyId, company), isNull(issues.hiddenAt),
        inArray(agents.status, ["idle", "running"]), sql`jsonb_typeof(${actions.evidence}->'providerReadyAt') = 'number'`,
        eq(heartbeatRuns.errorCode, ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE), inArray(heartbeatRuns.status, ["failed", "interrupted", "timed_out"]),
        sql`${heartbeatRuns.resultJson}#>'{executionRecovery}' @> '{"kind":"bootstrap","providerWorkStarted":false}'::jsonb`))
      .orderBy(sql`case ${issues.priority} when 'critical' then 0 when 'high' then 1 when 'medium' then 2 else 3 end`,
        actions.createdAt, actions.id);
    const groups = new Map<string, Candidate[]>();
    for (const row of candidates) {
      const group = groups.get(row.environmentId) ?? [];
      group.push(row);
      groups.set(row.environmentId, group);
    }
    for (const group of groups.values()) {
      const batch = await drainBatch(db, group);
      retryAt = Math.min(retryAt, batch.retryAt);
      for (const publication of batch.restored) publishActivity(publication);
    }
  }
  const pending = await deliverPendingRecoveryWakes(db, wake, { companyId }, WAKE);
  // A final settlement can remove the last entry from the worker's next
  // page. Drop the lease hint here so healthy traffic does no database work.
  if (companyId && pending === null && !Number.isFinite(retryAt)) {
    const [remaining] = await db.select({ id: actions.id }).from(actions)
      .where(and(eq(actions.companyId, companyId), or(providerHold, pendingProviderWake))).limit(1);
    if (!remaining) watchProviderHolds(db, companyId, false);
  }
  return Number.isFinite(retryAt) ? Math.min(retryAt, pending ?? Infinity) : pending;
}
