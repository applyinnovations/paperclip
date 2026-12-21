import { and, asc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { heartbeatRuns, issueRecoveryActions, issues, statusDecisions, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { persistActivity, publishActivity } from "../activity-log.js";
import { issueService } from "../issues.js";
import { notifyStatusCardIssueChange } from "../status-card-notifications.js";
import { deliverPendingRecoveryWakes, type PendingRecoveryWake, type RehomeWakeup } from "./legacy-workspace-rehome.js";
import {
  readTransientWorkspaceSourceFailure,
  recordWorkspaceSourceAutoResumed,
  type WorkspaceSourceResumeTrigger,
} from "./workspace-source-transient.js";

export const WORKSPACE_SOURCE_RESUME_SCHEMA = "paperclip.workspace-source-resume.v1";
export const WORKSPACE_SOURCE_RESUME_OUTCOME = "workspace_source_recovered_continued";
export const WORKSPACE_SOURCE_RESUME_NOTE = "This task could not start because its repository source was held by another run "
  + "(or its disk was full). The source is usable again, so Paperclip continues the task.";
const WORKSPACE_VALIDATION_KIND = "workspace_validation";
const WORKSPACE_VALIDATION_FAILED = "workspace_validation_failed";
const PAGE_SIZE = 25;
const DEFAULT_RESUME_BATCH = 20;
const DEFAULT_PROBE_INTERVAL_MS = 30 * 60_000;
// A block set by the stranded escalation lands right after its failed run.
const BLOCK_OWNERSHIP_SLACK_MS = 60_000;
const WAKE: PendingRecoveryWake = {
  key: "workspaceSourceResume", actorId: "workspace-source-resume", forceFreshSession: false, kinds: [WORKSPACE_VALIDATION_KIND],
};

function envPositiveInt(name: string, fallback: number) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}
/** At most this many held tasks continue per pass, so a recovered source is not stampeded. */
export function workspaceSourceResumeBatch() { return envPositiveInt("PAPERCLIP_WORKSPACE_SOURCE_RESUME_BATCH", DEFAULT_RESUME_BATCH); }
/** With no proof the source recovered, one held task per project retries this often. */
export function workspaceSourceProbeIntervalMs() {
  return envPositiveInt("PAPERCLIP_WORKSPACE_SOURCE_PROBE_INTERVAL_MS", DEFAULT_PROBE_INTERVAL_MS);
}

type Candidate = {
  actionId: string; companyId: string; issueId: string; projectId: string | null;
  recoveryIssueId: string | null; updatedAt: Date; evidence: Record<string, unknown>;
};

function readString(value: unknown) { return typeof value === "string" && value.trim() ? value.trim() : null; }

function isTransientSourceHold(evidence: Record<string, unknown>) {
  return readTransientWorkspaceSourceFailure({ workspaceValidation: evidence.workspaceValidation }) !== null;
}

/**
 * Tasks blocked by a workspace validation hold whose only cause was a held,
 * quarantined or reentrant repository source (or a full disk). Nothing a
 * person repairs remains once the source works again, but while every task on
 * that source is parked nothing ever retries it. This pass settles those holds,
 * in bounded batches, when:
 *
 * - their grouped runtime recovery issue was closed (`recovery_issue_closed`);
 * - a run on another task of the same project succeeded after the hold was
 *   last refreshed, proving the source materializes again (`source_recovered`);
 * - or, with neither, the oldest hold of a project whose holds have all been
 *   quiet for the probe interval continues as a probe (`probe`). If the source
 *   is still unavailable the probe fails the same way, refreshing the hold and
 *   restarting the interval; if it works, the rest follow on the next pass.
 *
 * Each settlement is one transaction: the hold resolves with a named outcome,
 * the task returns to `todo`, and a pending wake is recorded and delivered
 * after commit (a wake lost to a crash stays pending for the next pass).
 * Idempotent: a resolved hold is never revisited, and a failed guard leaves
 * the task as it is. Legacy board-owned holds of the same cause drain too.
 */
export async function continueTasksAfterWorkspaceSourceRecovered(db: Db, wake: RehomeWakeup | null,
  scope: { companyId?: string; issueId?: string } = {}, now: Date = new Date()) {
  const candidates: Candidate[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page: Candidate[] = await db.select({
      actionId: issueRecoveryActions.id, companyId: issueRecoveryActions.companyId, issueId: issueRecoveryActions.sourceIssueId,
      projectId: issues.projectId, recoveryIssueId: issueRecoveryActions.recoveryIssueId, updatedAt: issueRecoveryActions.updatedAt,
      evidence: issueRecoveryActions.evidence,
    }).from(issueRecoveryActions)
      .innerJoin(issues, and(eq(issues.companyId, issueRecoveryActions.companyId), eq(issues.id, issueRecoveryActions.sourceIssueId)))
      .where(and(
        scope.companyId ? eq(issueRecoveryActions.companyId, scope.companyId) : undefined,
        scope.issueId ? eq(issueRecoveryActions.sourceIssueId, scope.issueId) : undefined,
        cursor ? gt(issueRecoveryActions.id, cursor) : undefined,
        eq(issueRecoveryActions.kind, WORKSPACE_VALIDATION_KIND), eq(issueRecoveryActions.cause, WORKSPACE_VALIDATION_FAILED),
        inArray(issueRecoveryActions.status, ["active", "escalated"]),
        sql`jsonb_typeof(${issueRecoveryActions.evidence}->'workspaceValidation'->'materializationFailures') = 'array'`,
        eq(issues.status, "blocked"), isNull(issues.hiddenAt), isNull(issues.assigneeUserId),
        sql`${issues.assigneeAgentId} is not null`,
      )).orderBy(asc(issueRecoveryActions.id)).limit(PAGE_SIZE) as Candidate[];
    candidates.push(...page.filter(candidate => isTransientSourceHold(candidate.evidence ?? {})));
    if (page.length < PAGE_SIZE) break;
    cursor = page.at(-1)!.actionId;
  }

  const continued: Array<{ issueId: string; trigger: WorkspaceSourceResumeTrigger }> = [];
  let budget = workspaceSourceResumeBatch();
  const groups = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const key = `${candidate.companyId}:${candidate.projectId ?? `issue:${candidate.issueId}`}`;
    groups.set(key, [...(groups.get(key) ?? []), candidate]);
  }
  for (const group of groups.values()) {
    if (budget <= 0) break;
    const closedRecoveryIssues = await closedRecoveryIssueIds(db, group);
    const sourceRecoveredSince = await latestProjectSuccessAfter(db, group);
    const ready: Array<{ candidate: Candidate; trigger: WorkspaceSourceResumeTrigger }> = [];
    for (const candidate of [...group].sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())) {
      const recoveryIssueId = candidate.recoveryIssueId ?? readString(candidate.evidence.recoveryIssueId);
      if (recoveryIssueId && closedRecoveryIssues.has(recoveryIssueId)) ready.push({ candidate, trigger: "recovery_issue_closed" });
      else if (sourceRecoveredSince && sourceRecoveredSince > candidate.updatedAt) ready.push({ candidate, trigger: "source_recovered" });
    }
    if (ready.length === 0) {
      const quietSince = Math.max(...group.map(candidate => candidate.updatedAt.getTime()));
      if (now.getTime() - quietSince >= workspaceSourceProbeIntervalMs()) {
        ready.push({ candidate: [...group].sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())[0]!, trigger: "probe" });
      }
    }
    for (const { candidate, trigger } of ready) {
      if (budget <= 0) break;
      let settled: Awaited<ReturnType<typeof continueOne>>;
      try {
        settled = await db.transaction(tx => continueOne(tx as unknown as Db, candidate, trigger));
      } catch (error) {
        logger.warn({ err: error, issueId: candidate.issueId }, "Task held by its workspace source stays blocked until the next sweep");
        continue;
      }
      if (!settled) continue;
      budget -= 1;
      continued.push({ issueId: candidate.issueId, trigger });
      recordWorkspaceSourceAutoResumed(trigger);
      logger.info({ event: "workspace_source_hold_auto_resumed", companyId: candidate.companyId, issueId: candidate.issueId,
        recoveryActionId: candidate.actionId, trigger }, "workspace source hold resumed automatically");
      try { publishActivity(settled.activity.publication); } catch { logger.warn({ issueId: candidate.issueId }, "Recovery activity delivery deferred"); }
      // A probe proves nothing yet: the rest of its group waits for its result.
      if (trigger === "probe") break;
    }
  }
  const nextWakeRetryAt = wake ? await deliverPendingRecoveryWakes(db, wake, scope, WAKE) : null;
  return { continued, nextWakeRetryAt };
}

async function closedRecoveryIssueIds(db: Db, group: Candidate[]) {
  const ids = [...new Set(group.map(candidate => candidate.recoveryIssueId ?? readString(candidate.evidence.recoveryIssueId))
    .filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return new Set<string>();
  const rows = await db.select({ id: issues.id }).from(issues).where(and(
    eq(issues.companyId, group[0]!.companyId), inArray(issues.id, ids), inArray(issues.status, ["done", "cancelled"])));
  return new Set(rows.map(row => row.id));
}

/** When a run on another task in the same project last succeeded, or null. */
async function latestProjectSuccessAfter(db: Db, group: Candidate[]): Promise<Date | null> {
  const projectId = group[0]!.projectId;
  if (!projectId) return null;
  const since = new Date(Math.min(...group.map(candidate => candidate.updatedAt.getTime())));
  const heldIssueIds = group.map(candidate => candidate.issueId);
  const [row] = await db.select({ at: sql<string | null>`max(${heartbeatRuns.finishedAt})` }).from(heartbeatRuns)
    .innerJoin(issues, and(eq(issues.companyId, heartbeatRuns.companyId), eq(issues.id, heartbeatRuns.issueId)))
    .where(and(eq(heartbeatRuns.companyId, group[0]!.companyId), eq(issues.projectId, projectId),
      eq(heartbeatRuns.status, "succeeded"), gt(heartbeatRuns.finishedAt, since),
      sql`${heartbeatRuns.issueId} not in (${sql.join(heldIssueIds.map(id => sql`${id}::uuid`), sql`, `)})`));
  return row?.at ? new Date(row.at) : null;
}

async function continueOne(tx: Db, input: Candidate, trigger: WorkspaceSourceResumeTrigger) {
  // Lock order: task, then recovery action.
  const [issue] = await tx.select().from(issues).where(and(eq(issues.companyId, input.companyId), eq(issues.id, input.issueId))).for("update");
  const [action] = await tx.select().from(issueRecoveryActions).where(and(eq(issueRecoveryActions.companyId, input.companyId),
    eq(issueRecoveryActions.id, input.actionId))).for("update");
  if (!issue || !action || issue.status !== "blocked" || issue.hiddenAt || issue.assigneeUserId || !issue.assigneeAgentId
    || action.sourceIssueId !== issue.id || action.kind !== WORKSPACE_VALIDATION_KIND || action.cause !== WORKSPACE_VALIDATION_FAILED
    || !["active", "escalated"].includes(action.status)
    // A hold refreshed since this pass read it has a newer failure to judge.
    || action.updatedAt.getTime() !== input.updatedAt.getTime()) return null;
  const latestRunId = action.evidence.latestRunId;
  if (typeof latestRunId !== "string") return null;
  const [run] = await tx.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, input.companyId),
    eq(heartbeatRuns.id, latestRunId)));
  // Only a transient source failure, before any agent work, by the current assignee.
  if (!run || run.agentId !== issue.assigneeAgentId || run.status !== "failed" || run.errorCode !== WORKSPACE_VALIDATION_FAILED
    || !readTransientWorkspaceSourceFailure(run.resultJson)
    || (run.nativeIssueId ?? run.issueId ?? run.contextSnapshot?.issueId) !== issue.id) return null;
  // That failed run is still the task's latest: nothing newer has started or queued for it.
  const [newer] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId), ne(heartbeatRuns.id, run.id), gt(heartbeatRuns.createdAt, run.createdAt),
    or(eq(heartbeatRuns.issueId, issue.id), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}::text`)))
    .limit(1);
  if (newer) return null;
  // The Blocked status belongs to this hold: set after that run, and no blocker keeps it.
  const blockedAt = issue.blockedTransitionAt?.getTime();
  if (blockedAt === undefined || !run.finishedAt || blockedAt < run.finishedAt.getTime() - 1_000
    || blockedAt > action.updatedAt.getTime() + BLOCK_OWNERSHIP_SLACK_MS) return null;
  // A status decision after the block owns the status now, unless it only kept the block it found.
  if (issue.lastStatusDecisionId) {
    const [decision] = await tx.select({ createdAt: statusDecisions.createdAt, fromStatus: statusDecisions.fromStatus,
      toStatus: statusDecisions.toStatus }).from(statusDecisions).where(and(
      eq(statusDecisions.companyId, input.companyId), eq(statusDecisions.id, issue.lastStatusDecisionId)));
    if (!decision || decision.createdAt.getTime() >= blockedAt
      && !(decision.fromStatus === "blocked" && decision.toStatus === "blocked")) return null;
  }
  // The shared dependency rule: any blocker that still forbids work keeps the task blocked.
  const readiness = await issueService(tx).listDependencyReadiness(input.companyId, [issue.id], tx);
  if (readiness.get(issue.id)?.isDependencyReady !== true) return null;
  const now = new Date();
  await tx.update(issueRecoveryActions).set({ status: "resolved", outcome: "restored", resolvedAt: now, updatedAt: now,
    ownerType: "system", ownerAgentId: null, ownerUserId: null, returnOwnerAgentId: issue.assigneeAgentId,
    resolutionNote: WORKSPACE_SOURCE_RESUME_OUTCOME, nextAction: WORKSPACE_SOURCE_RESUME_NOTE, wakePolicy: null, monitorPolicy: null,
    evidence: { ...action.evidence, [WAKE.key]: { schema: WORKSPACE_SOURCE_RESUME_SCHEMA, runId: run.id, trigger,
      recordedAt: now.toISOString(), wake: "pending" } },
  }).where(and(eq(issueRecoveryActions.companyId, input.companyId), eq(issueRecoveryActions.id, action.id)));
  await tx.update(issues).set({ status: "todo", unblockDescriptor: null, blockedTransitionAt: null,
    blockedOwnerNotifiedAt: null, updatedAt: now }).where(and(eq(issues.companyId, input.companyId), eq(issues.id, issue.id)));
  await notifyStatusCardIssueChange(tx, input.companyId);
  const activity = await persistActivity(tx, { companyId: input.companyId, actorType: "system", actorId: WAKE.actorId,
    action: "issue.workspace_source_recovered_continued", entityType: "issue", entityId: issue.id, runId: run.id,
    details: { recoveryActionId: action.id, status: "todo", trigger, note: WORKSPACE_SOURCE_RESUME_NOTE,
      _previous: { status: "blocked" } } });
  return { activity };
}
