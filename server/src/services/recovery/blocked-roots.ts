import { and, asc, eq, gt, gte, isNotNull, isNull, not, sql } from "drizzle-orm";
import { issues, issueRecoveryActions, type Db } from "@paperclipai/db";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { unadmittedChatWakeupCondition } from "../durable-chat-wakeup.js";
import { attributeBlock, latestBlockEntry } from "../interruption-block-release.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { listIssueDependencyReadinessMap } from "../issues.js";
import { loadLatestInterruptionRuns } from "../task-interruption-loaders.js";
import { readDispositionRepairDurableWaitingState } from "./disposition-repair.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "./pause-hold-guard.js";
import { SETTLING_GRACE_MS, STALE_BLOCK_MS } from "./assigned-work-invariant.js";
import type { recoveryService } from "./service.js";

const PAGE_SIZE = 25;
const REPAIR = "issue.blocked_root_repair";
type Scope = { companyId?: string; issueId?: string; issueCreatedAtGte?: Date | null; onDeferredDeadline?: (at: number) => void };
type Wake = Parameters<typeof recoveryService>[1]["enqueueWakeup"];

// The scheduler pages by task. Direct company and instance passes also rotate
// past durable external waits so the first page cannot starve later roots.
export function blockedRootReconciler(db: Db, enqueue: Wake, isCompanyPaused: (companyId: string) => Promise<boolean>) {
  const cursors = new Map<string, string>();
  return async (scope: Scope = {}) => {
    const key = scope.companyId ?? "*";
    const cursor = !scope.issueId && cursors.get(key);
    const eligible = and(
      eq(issues.status, "blocked"), isNull(issues.hiddenAt), isNull(issues.conversationAgentId),
      isNotNull(issues.assigneeAgentId), isNull(issues.assigneeUserId), isNull(issues.monitorNextCheckAt),
      scope.companyId ? eq(issues.companyId, scope.companyId) : undefined,
      scope.issueId ? eq(issues.id, scope.issueId) : undefined,
      scope.issueCreatedAtGte ? gte(issues.createdAt, scope.issueCreatedAtGte) : undefined,
      not(unadmittedChatWakeupCondition(issues.id, issues.companyId)),
      sql`not exists (select 1 from issue_recovery_actions a where a.company_id = ${issues.companyId}
        and a.source_issue_id = ${issues.id} and a.status in ('active', 'escalated'))`,
      sql`not exists (select 1 from issue_relations r join issues b on b.company_id = r.company_id and b.id = r.issue_id
        where r.company_id = ${issues.companyId} and r.related_issue_id = ${issues.id} and r.type = 'blocks' and b.status <> 'done')`,
      sql`not exists (select 1 from heartbeat_runs h where h.company_id = ${issues.companyId}
        and h.status in ('running', 'queued', 'scheduled_retry')
        and (h.issue_id = ${issues.id} or h.native_issue_id = ${issues.id} or h.id = ${issues.executionRunId}
          or coalesce(h.context_snapshot->>'issueId', h.context_snapshot->>'taskId') = ${issues.id}::text))`,
      sql`not exists (select 1 from agent_wakeup_requests w where w.company_id = ${issues.companyId}
        and coalesce(w.payload->>'issueId', w.payload->>'taskId') = ${issues.id}::text and w.status in ('queued', 'claimed', 'deferred_issue_execution')
        and w.requested_at > now() - interval '5 minutes')`,
    );
    const page = await db.select({ id: issues.id, companyId: issues.companyId }).from(issues)
      .where(and(eligible, cursor ? gt(issues.id, cursor) : undefined)).orderBy(asc(issues.id)).limit(PAGE_SIZE);
    if (!scope.issueId) {
      if (page.length === PAGE_SIZE) cursors.set(key, page.at(-1)!.id);
      else cursors.delete(key);
    }

    const escalated: string[] = [], woken: string[] = [];
    for (const { id, companyId } of page) {
      if (await isCompanyPaused(companyId)) continue;
      const publications: ActivityPublication[] = [];
      const repair = await db.transaction(async tx => {
        const database = tx as unknown as Db;
        const [issue] = await tx.select().from(issues).where(and(eligible,
          eq(issues.id, id), eq(issues.companyId, companyId))).for("update");
        if (!issue?.assigneeAgentId) return;
        if (await issueRecoveryActionService(tx).getActiveForIssue(companyId, id)) return;
        if ((await readDispositionRepairDurableWaitingState(database, { issue })).hasDurableWaitingPath) return;
        const readiness = (await listIssueDependencyReadinessMap(tx, companyId, [id], true)).get(id);
        if (!readiness?.isDependencyReady) return;
        if (await isAutomaticRecoverySuppressedByPauseHold(database, companyId, id)) return;
        if (attributeBlock(await latestBlockEntry(database, issue), issue.assigneeAgentId) === "user") return;

        const [run] = await loadLatestInterruptionRuns(database, companyId, [id]);
        if (run?.nativeResumeAt || run?.nativeFinalizationRetryPending || (run?.scheduledRetryAt && run.scheduledRetryAt > new Date())) return;
        if (run?.status === "failed") {
          // Allow the ordinary finalizer to install its own retry or hold first.
          const settleAt = ((run.finishedAt ?? run.createdAt)?.getTime() ?? 0) + SETTLING_GRACE_MS;
          if (settleAt > Date.now()) return scope.onDeferredDeadline?.(settleAt);
          const fingerprint = `blocked-root:${id}:${run.id}`;
          const [previous] = await tx.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
            eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, id),
            eq(issueRecoveryActions.fingerprint, fingerprint))).limit(1);
          if (previous) return;
          const action = await issueRecoveryActionService(tx).upsertSourceScoped({
            companyId, sourceIssueId: id, createOnly: true, kind: "stranded_assigned_issue", ownerType: "board",
            previousOwnerAgentId: issue.assigneeAgentId, returnOwnerAgentId: issue.assigneeAgentId,
            cause: "stranded_assigned_issue", fingerprint,
            evidence: { blockedRoot: true, latestRunId: run.id, latestRunStatus: run.status, latestRunErrorCode: run.errorCode },
            nextAction: "Inspect the failed run and retry from saved work when the cause is clear.",
            wakePolicy: { type: "board_escalation", preservesSourceAssignee: true },
          });
          if (action.fingerprint !== fingerprint) return;
          await logActivity(tx, { companyId, actorType: "system", actorId: "recovery", action: "issue.blocked_root_escalated",
            entityType: "issue", entityId: id, runId: run.id, details: { recoveryActionId: action.id } }, publications);
          return "escalated" as const;
        }

        // The dependency worker owns ready edges. Only prose-only roots
        // without an edge need the one-time repair wake.
        if (readiness.blockerIssueIds.length) return;
        const due = (issue.blockedTransitionAt ?? issue.updatedAt).getTime() + STALE_BLOCK_MS;
        if (due > Date.now()) return scope.onDeferredDeadline?.(due);
        const [sent] = await tx.execute(sql`select 1 from activity_log where company_id = ${companyId}
          and entity_type = 'issue' and entity_id = ${id} and action = ${REPAIR} limit 1`);
        if (sent) return;
        return { agentId: issue.assigneeAgentId, statusVersion: issue.statusVersion };
      });
      publications.forEach(publishActivity);
      if (!repair) continue;
      if (repair === "escalated") { escalated.push(id); continue; }
      // Queue admission locks the issue again. Never hold our lock across it.
      const wake = await enqueue(repair.agentId, {
        source: "automation", triggerDetail: "system", reason: REPAIR, requestedByActorType: "system",
        idempotencyKey: `${REPAIR}:${id}`, payload: { issueId: id }, allowRunCoalescing: false,
        issueStateGuard: { statuses: ["blocked"], assigneeAgentId: repair.agentId, statusVersion: repair.statusVersion,
          oncePerIdempotencyKey: true },
        contextSnapshot: { issueId: id, taskId: id, wakeReason: REPAIR,
          livenessContinuationInstruction: "Recheck the blocked task. Continue if clear or record the dependency or human request that will wake it." },
      });
      if (wake) {
        await logActivity(db, { companyId, actorType: "system", actorId: "recovery", action: REPAIR,
          entityType: "issue", entityId: id, runId: wake.id, details: { statusVersion: repair.statusVersion } });
        woken.push(id);
      }
    }
    return { escalated, woken };
  };
}
