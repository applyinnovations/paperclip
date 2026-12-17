/**
 * Bounded system-owned `transient_infra_wait` lane for stranded agent tasks,
 * and rate-limited auto-resume of non-reconciliation stranded holds once the
 * assignee agent is healthy again.
 *
 * A stranded task whose latest run failed with a transient infrastructure
 * failure (`setup_failed`, `adapter_failed`, `provider_transient`, or any
 * `transient_infra` continuation failure) rests on a system-owned hold that
 * retries on a fixed backoff (5m, 15m, 1h, 4h) instead of a Board-owned
 * Inbox card. Once those attempts are spent, the task is escalated to the
 * assignee's reachable manager chain without taking it over, and to the
 * Board only when no agent owner is reachable.
 *
 * All state lives in existing `issue_recovery_actions` columns (`attemptCount`,
 * `maxAttempts`, `timeoutAt`, `wakePolicy`, `evidence`); no schema change.
 */
import { and, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  heartbeatRuns,
  issueRecoveryActions,
  issueRelations,
  issues,
  type Db,
} from "@paperclipai/db";
import { requiresExecutionReconciliation } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { isAgentAwaitingSetup } from "../../modules/agent-lifecycle/index.js";
import { logActivity } from "../activity-log.js";
import { evaluateAgentInvokability } from "../agent-invokability.js";
import { isPersonOwnedFailureCode } from "../continuation-cause.js";
import { hasPendingAgentExecutionStage } from "../issue-execution-policy.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { issueService } from "../issues.js";
import { REMOTE_WORKSPACE_WRITER_PENDING_MESSAGE } from "../remote-workspace-writer-hold.js";
import { isAutomaticRecoverySuppressedByPauseHold } from "./pause-hold-guard.js";
import { STRANDED_KIND } from "./stranded-hold-continuation.js";
import {
  ensureDebouncedRuntimeRecoveryIssue,
  resolveStrandedRuntimeRecoveryOwner,
  runtimeOutageOriginId,
  STRANDED_RUNTIME_RECOVERY_POLICY,
  STRANDED_RUNTIME_RECOVERY_WAKE_POLICY_TYPE,
  wakeStrandedRuntimeRecoveryOwner,
  type StrandedRuntimeFailureClassification,
  type StrandedRuntimeRecoveryOwner,
  type StrandedRuntimeRecoveryWakeup,
} from "./stranded-runtime-routing.js";

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DbOrTransaction = Db | DbTransaction;
type RecoveryAction = typeof issueRecoveryActions.$inferSelect;

export const TRANSIENT_INFRA_WAIT_WAKE_POLICY_TYPE = "transient_infra_wait" as const;
export const TRANSIENT_INFRA_WAIT_POLICY = "system_transient_infra_wait_v1" as const;
export const TRANSIENT_INFRA_WAIT_MAX_ATTEMPTS = 4;
/** Delay before attempt 1, 2, 3 and 4. */
export const TRANSIENT_INFRA_WAIT_BACKOFF_MS = [
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
  240 * 60_000,
] as const;
export const TRANSIENT_INFRA_WAIT_RETRY_NOTE = "transient_infra_wait_retry";
export const AGENT_HEALTH_RECOVERED_AUTO_RESUME_NOTE = "agent_health_recovered_auto_resume";
export const TRANSIENT_INFRA_WAIT_RETRY_SOURCE = "issue.transient_infra_wait_retry";
export const AGENT_HEALTH_RECOVERED_RESUME_SOURCE = "issue.agent_health_recovered_auto_resume";
/** At most this many holds resume in one recovery pass; the rest follow after the stagger. */
export const AGENT_RECOVERY_AUTO_RESUME_PER_PASS = 5;
export const AGENT_RECOVERY_AUTO_RESUME_STAGGER_MS = 30_000;
/** A retry that has not recovered the task within this window starts a fresh chain. */
const TRANSIENT_INFRA_WAIT_CHAIN_WINDOW_MS = 24 * 60 * 60_000;

/** Run error codes that enter the wait lane in addition to `transient_infra` continuation failures. */
export const TRANSIENT_INFRA_WAIT_ERROR_CODES = new Set<string>([
  "setup_failed",
  "adapter_failed",
  "provider_transient",
]);

/**
 * Causes and failure codes that never enter the wait lane and are never
 * auto-resumed: reconciliation-required holds need execution reconciliation,
 * and authentication or configuration failures need a person.
 */
const PROTECTED_CAUSES = new Set<string>([
  "execution_reconciliation_required",
  "legacy_execution_requires_reconciliation",
  "native_continuation_requires_reconciliation",
  "provider_failure_meaning_unverified",
  "ai_authentication_blocked",
  "configuration_incomplete",
]);

const UNHEALTHY_AGENT_STATUSES = new Set(["error", "paused"]);
const HEALTHY_AGENT_STATUSES = new Set(["idle", "running"]);
const LOW_TRUST_POLICY_REFUSAL_RE = /low-trust execution requires/i;
const MANAGER_CHAIN_MAX_DEPTH = 8;
const ACTOR_ID = "transient-infra-wait";

function parseObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function isProtectedRecoveryCause(cause: string | null | undefined): boolean {
  if (!cause) return false;
  return PROTECTED_CAUSES.has(cause) || requiresExecutionReconciliation(cause);
}

export function isTransientInfraWaitAction(action: { ownerType: string; wakePolicy?: unknown }): boolean {
  return action.ownerType === "system"
    && readString(parseObject(action.wakePolicy).type) === TRANSIENT_INFRA_WAIT_WAKE_POLICY_TYPE;
}

export function transientInfraWaitBackoffMs(attemptCount: number): number {
  const index = Math.min(Math.max(0, Math.floor(attemptCount)), TRANSIENT_INFRA_WAIT_BACKOFF_MS.length - 1);
  return TRANSIENT_INFRA_WAIT_BACKOFF_MS[index]!;
}

/**
 * The run error code that enrolls this stranded escalation in the wait lane,
 * or null when it must keep its existing route. Fail-closed: anything that
 * is not plainly a transient infrastructure failure on an agent-owned task
 * stays out.
 */
export function classifyTransientInfraWaitFailure(input: {
  issue: { assigneeAgentId: string | null; assigneeUserId: string | null };
  recoveryKind: string;
  recoveryCause: string;
  hasUnavailableOwner: boolean;
  aiAuthenticationBlocked: boolean;
  continuationFailureKind: string;
  latestRun: { status: string; errorCode: string | null; error: string | null } | null;
}): string | null {
  if (!input.issue.assigneeAgentId || input.issue.assigneeUserId) return null;
  if (input.hasUnavailableOwner || input.aiAuthenticationBlocked) return null;
  if (input.recoveryKind !== STRANDED_KIND || input.recoveryCause !== STRANDED_KIND) return null;
  const run = input.latestRun;
  if (!run || run.status === "succeeded") return null;
  const errorCode = run.errorCode?.trim() || null;
  if (!errorCode || isProtectedRecoveryCause(errorCode) || isPersonOwnedFailureCode(errorCode)) return null;
  const errorText = run.error?.trim() ?? "";
  // Workspace-writer holds have their own pass; low-trust refusals are configuration.
  if (errorText === REMOTE_WORKSPACE_WRITER_PENDING_MESSAGE || LOW_TRUST_POLICY_REFUSAL_RE.test(errorText)) return null;
  if (TRANSIENT_INFRA_WAIT_ERROR_CODES.has(errorCode)) return errorCode;
  if (input.continuationFailureKind === "transient_infra" && errorCode !== "provider_quota") return errorCode;
  return null;
}

export type TransientInfraWaitPlan =
  | {
      mode: "wait";
      errorCode: string;
      attemptCount: number;
      timeoutAt: Date;
      assigneeAgentStatus: string | null;
      continuesActionId: string | null;
    }
  | { mode: "exhausted"; errorCode: string; attemptCount: number };

/**
 * Decide where an eligible failure goes. An active wait keeps its schedule.
 * Another active hold keeps its owner (returns null). Otherwise the attempt
 * count carries over from the latest wait of the same chain: one that a retry
 * or an agent-recovery resume closed within the chain window, with no
 * successful run on the task since.
 */
export async function planTransientInfraWait(
  database: DbOrTransaction,
  input: { companyId: string; issueId: string; assigneeAgentId: string; errorCode: string; now?: Date },
): Promise<TransientInfraWaitPlan | null> {
  const now = input.now ?? new Date();
  const [active] = await database.select().from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, input.companyId),
    eq(issueRecoveryActions.sourceIssueId, input.issueId),
    inArray(issueRecoveryActions.status, ["active", "escalated"]),
  )).limit(1);
  const [assignee] = await database.select({ status: agents.status }).from(agents)
    .where(and(eq(agents.companyId, input.companyId), eq(agents.id, input.assigneeAgentId))).limit(1);
  const assigneeAgentStatus = assignee?.status ?? null;
  if (active) {
    if (!isTransientInfraWaitAction(active) || active.status !== "active") return null;
    return {
      mode: "wait",
      errorCode: input.errorCode,
      attemptCount: active.attemptCount,
      timeoutAt: active.timeoutAt ?? new Date(now.getTime() + transientInfraWaitBackoffMs(active.attemptCount)),
      assigneeAgentStatus,
      continuesActionId: active.id,
    };
  }
  const [previous] = await database.select({
    id: issueRecoveryActions.id,
    attemptCount: issueRecoveryActions.attemptCount,
    resolvedAt: issueRecoveryActions.resolvedAt,
  }).from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, input.companyId),
    eq(issueRecoveryActions.sourceIssueId, input.issueId),
    eq(issueRecoveryActions.status, "resolved"),
    sql`${issueRecoveryActions.evidence} ? 'transientInfraWait'`,
    or(
      sql`${issueRecoveryActions.resolutionNote} like ${`${TRANSIENT_INFRA_WAIT_RETRY_NOTE}:%`}`,
      eq(issueRecoveryActions.resolutionNote, AGENT_HEALTH_RECOVERED_AUTO_RESUME_NOTE),
    ),
    gt(issueRecoveryActions.resolvedAt, new Date(now.getTime() - TRANSIENT_INFRA_WAIT_CHAIN_WINDOW_MS)),
  )).orderBy(desc(issueRecoveryActions.resolvedAt)).limit(1);
  let attemptCount = 0;
  if (previous?.resolvedAt) {
    const resolvedAtIso = previous.resolvedAt.toISOString();
    const [succeeded] = await database.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      eq(heartbeatRuns.status, "succeeded"),
      or(
        eq(heartbeatRuns.issueId, input.issueId),
        sql`coalesce(${heartbeatRuns.contextSnapshot} ->> 'issueId', ${heartbeatRuns.contextSnapshot} ->> 'taskId') = ${input.issueId}`,
      ),
      sql`coalesce(${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt}) > ${resolvedAtIso}::timestamptz`,
    )).limit(1);
    if (!succeeded) attemptCount = previous.attemptCount;
  }
  if (attemptCount >= TRANSIENT_INFRA_WAIT_MAX_ATTEMPTS) {
    return { mode: "exhausted", errorCode: input.errorCode, attemptCount };
  }
  return {
    mode: "wait",
    errorCode: input.errorCode,
    attemptCount,
    timeoutAt: new Date(now.getTime() + transientInfraWaitBackoffMs(attemptCount)),
    assigneeAgentStatus,
    continuesActionId: null,
  };
}

export function transientInfraWaitNextAction(plan: { attemptCount: number; timeoutAt: Date }): string {
  return `A temporary infrastructure failure stopped this task. Paperclip retries it automatically at ${plan.timeoutAt.toISOString()} `
    + `(attempt ${plan.attemptCount + 1} of ${TRANSIENT_INFRA_WAIT_MAX_ATTEMPTS}); `
    + "press Retry to try sooner.";
}

/** Fields `ensureSourceScopedStrandedRecoveryAction` writes for a wait. */
export function transientInfraWaitActionFields(input: {
  plan: Extract<TransientInfraWaitPlan, { mode: "wait" }>;
  recoveryCause: string;
  now: Date;
}) {
  const { plan } = input;
  return {
    ownerType: "system" as const,
    attemptCount: plan.attemptCount,
    maxAttempts: TRANSIENT_INFRA_WAIT_MAX_ATTEMPTS,
    timeoutAt: plan.timeoutAt,
    nextAction: transientInfraWaitNextAction(plan),
    wakePolicy: {
      type: TRANSIENT_INFRA_WAIT_WAKE_POLICY_TYPE,
      reason: input.recoveryCause,
      errorCode: plan.errorCode,
      preservesSourceAssignee: true,
    },
    evidence: {
      transientInfraWait: {
        state: "waiting",
        errorCode: plan.errorCode,
        attempt: plan.attemptCount,
        maxAttempts: TRANSIENT_INFRA_WAIT_MAX_ATTEMPTS,
        backoffMs: [...TRANSIENT_INFRA_WAIT_BACKOFF_MS],
        nextAttemptAt: plan.timeoutAt.toISOString(),
      },
      ...(plan.assigneeAgentStatus
        ? { assigneeAgentHealth: { status: plan.assigneeAgentStatus, observedAt: input.now.toISOString() } }
        : {}),
    },
    evidenceOnCreate: { routingPolicy: TRANSIENT_INFRA_WAIT_POLICY },
  };
}

export function transientInfraExhaustedFailure(errorCode: string): StrandedRuntimeFailureClassification {
  return {
    group: "transient_infra",
    originId: runtimeOutageOriginId("transient_infra"),
    title: "Runtime recovery: transient infrastructure retries exhausted",
    summary: `temporary infrastructure failure still failing after ${TRANSIENT_INFRA_WAIT_MAX_ATTEMPTS} automatic retries`,
    errorCode,
  };
}

/**
 * The first reachable agent up the assignee's `reportsTo` chain, then the
 * company's Platform Reliability agent; null when no agent owner is reachable
 * (the caller falls back to the Board).
 */
export async function resolveTransientInfraEscalationOwner(
  database: DbOrTransaction,
  companyId: string,
  assigneeAgentId: string,
): Promise<StrandedRuntimeRecoveryOwner | null> {
  const direct = await resolveStrandedRuntimeRecoveryOwner(database, companyId, assigneeAgentId);
  if (direct?.routedVia === "assignee_manager") return direct;
  const visited = new Set<string>([assigneeAgentId]);
  let currentId: string | null = assigneeAgentId;
  for (let depth = 0; currentId && depth < MANAGER_CHAIN_MAX_DEPTH; depth += 1) {
    const [current]: Array<{ reportsTo: string | null }> = await database.select({ reportsTo: agents.reportsTo }).from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.id, currentId))).limit(1);
    const managerId: string | null = current?.reportsTo ?? null;
    if (!managerId || visited.has(managerId)) break;
    visited.add(managerId);
    // The manager's own manager is reachable from the manager's point of view.
    const candidate = await resolveStrandedRuntimeRecoveryOwner(database, companyId, managerId);
    if (candidate?.routedVia === "assignee_manager" && !visited.has(candidate.agentId)) return candidate;
    currentId = managerId;
  }
  return direct;
}

export type TransientInfraWaitDeps = {
  enqueueWakeup: StrandedRuntimeRecoveryWakeup;
  /** Queue a continuation wake for the source task; null when admission refused it. */
  enqueueContinuation: (input: {
    issueId: string;
    agentId: string;
    source: string;
    extraContext: Record<string, unknown>;
  }) => Promise<unknown>;
};

export type HoldPassBudget = { remaining: number; deferredUntil: number | null };

export function createHoldPassBudget(now = Date.now()): HoldPassBudget & { now: number } {
  return { remaining: AGENT_RECOVERY_AUTO_RESUME_PER_PASS, deferredUntil: null, now };
}

type SourceIssue = { id: string; companyId: string; identifier: string | null; status: string; assigneeAgentId: string | null;
  assigneeUserId: string | null };

export type HoldReconcileOutcome = "requeued" | "resolved" | "escalated" | "skipped";

export function transientInfraWaitService(db: Db, deps: TransientInfraWaitDeps) {
  async function loadAssignee(companyId: string, agentId: string) {
    const companyAgents = await db.select().from(agents).where(eq(agents.companyId, companyId));
    const agent = companyAgents.find((row) => row.id === agentId) ?? null;
    if (!agent) return null;
    const ready = !isAgentAwaitingSetup(agent) && (agent.lifecycleHolds ?? []).length === 0;
    return { agent, invokable: ready && evaluateAgentInvokability(agent, companyAgents).invokable };
  }

  async function hasLivePath(companyId: string, issueId: string) {
    const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId),
      inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
      or(eq(heartbeatRuns.issueId, issueId), sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`),
    )).limit(1);
    if (run) return true;
    const [wake] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId),
      inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution", "claimed"]),
      sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
    )).limit(1);
    return Boolean(wake);
  }

  async function hasUnresolvedBlockers(companyId: string, issueId: string) {
    const [row] = await db.select({ id: issueRelations.id }).from(issueRelations)
      .innerJoin(issues, and(eq(issues.id, issueRelations.issueId), eq(issues.companyId, issueRelations.companyId)))
      .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.relatedIssueId, issueId),
        eq(issueRelations.type, "blocks"), sql`${issues.status} <> 'done'`)).limit(1);
    return Boolean(row);
  }

  /** True when the latest move of the task to `blocked` was made by a person. */
  async function blockedByUser(companyId: string, issueId: string) {
    const [latest] = await db.select({ actorType: activityLog.actorType }).from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issueId),
      sql`(${activityLog.details} ->> 'status' = 'blocked' or ${activityLog.details} ->> 'toStatus' = 'blocked')`,
    )).orderBy(desc(activityLog.createdAt)).limit(1);
    return latest?.actorType === "user";
  }

  async function writeObservation(action: RecoveryAction, status: string, at: Date) {
    await db.update(issueRecoveryActions).set({
      evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify({
        assigneeAgentHealth: { status, observedAt: at.toISOString() },
      })}::jsonb`,
    }).where(and(eq(issueRecoveryActions.companyId, action.companyId), eq(issueRecoveryActions.id, action.id),
      inArray(issueRecoveryActions.status, ["active", "escalated"])));
  }

  /**
   * Restore the task to `todo` (or `in_review` with a pending agent stage),
   * resolve the hold with `note`, and queue its continuation. Returns false
   * when the task or hold changed under us.
   */
  async function resumeHold(input: {
    action: RecoveryAction;
    issue: SourceIssue;
    note: string;
    source: string;
    attemptCount: number;
    evidence: Record<string, unknown>;
    at: Date;
  }): Promise<boolean> {
    const { action, issue, at } = input;
    const resumed = await db.transaction(async (tx) => {
      const [current] = await tx.select().from(issues)
        .where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id))).for("update");
      if (!current || current.status !== "blocked" || current.hiddenAt || current.assigneeUserId
        || current.assigneeAgentId !== issue.assigneeAgentId) return null;
      const touched = await tx.update(issueRecoveryActions).set({
        attemptCount: input.attemptCount,
        lastAttemptAt: at,
        evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify(input.evidence)}::jsonb`,
        updatedAt: at,
      }).where(and(eq(issueRecoveryActions.companyId, action.companyId), eq(issueRecoveryActions.id, action.id),
        eq(issueRecoveryActions.status, "active"))).returning({ id: issueRecoveryActions.id });
      if (touched.length === 0) return null;
      const resolved = await issueRecoveryActionService(tx as unknown as Db).resolveActiveForIssue({
        companyId: action.companyId,
        sourceIssueId: action.sourceIssueId,
        actionId: action.id,
        status: "resolved",
        outcome: "restored",
        resolutionNote: input.note,
      }, tx);
      if (!resolved) return null;
      const status = hasPendingAgentExecutionStage(current, current.assigneeAgentId) ? "in_review" : "todo";
      await issueService(tx as unknown as Db).update(issue.id, { status }, tx);
      await logActivity(tx as unknown as Db, {
        companyId: issue.companyId,
        actorType: "system",
        actorId: ACTOR_ID,
        agentId: issue.assigneeAgentId,
        runId: null,
        action: "issue.updated",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          status,
          previousStatus: "blocked",
          source: input.source,
          recoveryActionId: action.id,
          resolutionNote: input.note,
          attempt: input.attemptCount,
        },
      });
      return status;
    });
    if (!resumed) return false;
    if (resumed === "todo" && issue.assigneeAgentId) {
      const wake = await deps.enqueueContinuation({
        issueId: issue.id,
        agentId: issue.assigneeAgentId,
        source: input.source,
        extraContext: { recoveryActionId: action.id, recoveryResumeNote: input.note, recoveryAttempt: input.attemptCount },
      }).catch((err) => {
        logger.warn({ err, companyId: issue.companyId, issueId: issue.id, recoveryActionId: action.id },
          "transient recovery continuation was not admitted");
        return null;
      });
      if (!wake) {
        // The assigned-work invariant continues a todo task with no path.
        logger.warn({ event: "transient_infra_wait.continuation_not_admitted", companyId: issue.companyId,
          issueId: issue.id, recoveryActionId: action.id }, "transient recovery continuation was not admitted");
      }
    }
    return true;
  }

  async function escalateExhaustedWait(action: RecoveryAction, issue: SourceIssue, at: Date): Promise<boolean> {
    const errorCode = readString(parseObject(parseObject(action.evidence).transientInfraWait).errorCode)
      ?? readString(parseObject(action.wakePolicy).errorCode) ?? "transient_infra";
    const failure = transientInfraExhaustedFailure(errorCode);
    const exhausted = {
      transientInfraWait: {
        ...parseObject(parseObject(action.evidence).transientInfraWait),
        state: "exhausted",
        attemptsUsed: action.attemptCount,
        exhaustedAt: at.toISOString(),
      },
    };
    const routed = await db.transaction(async (tx) => {
      const owner = issue.assigneeAgentId
        ? await resolveTransientInfraEscalationOwner(tx, issue.companyId, issue.assigneeAgentId)
        : null;
      const [current] = await tx.select({ title: issues.title, visibility: issues.visibility,
        responsibleUserId: issues.responsibleUserId }).from(issues)
        .where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id))).limit(1);
      if (!current) return null;
      const recoveryIssue = owner
        ? await ensureDebouncedRuntimeRecoveryIssue(tx, {
            companyId: issue.companyId,
            failure,
            owner,
            sourceIssue: { id: issue.id, identifier: issue.identifier, title: current.title,
              visibility: current.visibility, responsibleUserId: current.responsibleUserId },
          })
        : null;
      const [updated] = await tx.update(issueRecoveryActions).set(recoveryIssue
        ? {
            ownerType: "agent",
            ownerAgentId: recoveryIssue.ownerAgentId,
            recoveryIssueId: recoveryIssue.recoveryIssue.id,
            timeoutAt: null,
            nextAction: `Automatic retries are spent after ${action.attemptCount} attempts; routed to `
              + `${recoveryIssue.ownerAgentName}${recoveryIssue.recoveryIssue.identifier ? ` (${recoveryIssue.recoveryIssue.identifier})` : ""}. `
              + "Source ownership is unchanged; Retry resumes once the infrastructure is healthy.",
            wakePolicy: {
              type: STRANDED_RUNTIME_RECOVERY_WAKE_POLICY_TYPE,
              reason: action.cause,
              runtimeOutageGroup: failure.group,
              recoveryIssueId: recoveryIssue.recoveryIssue.id,
              preservesSourceAssignee: true,
            },
            evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify({
              ...exhausted,
              routingPolicy: STRANDED_RUNTIME_RECOVERY_POLICY,
              runtimeOutageGroup: failure.group,
              runtimeRecoveryOwnerRoutedVia: recoveryIssue.routedVia,
              recoveryIssueId: recoveryIssue.recoveryIssue.id,
              recoveryIssueIdentifier: recoveryIssue.recoveryIssue.identifier,
            })}::jsonb`,
            updatedAt: at,
          }
        : {
            ownerType: "board",
            ownerAgentId: null,
            timeoutAt: null,
            nextAction: `Automatic retries are spent after ${action.attemptCount} attempts and no manager is reachable. `
              + "Check the infrastructure, then press Retry.",
            wakePolicy: { type: "board_escalation", reason: action.cause, preservesSourceAssignee: true },
            evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify({
              ...exhausted,
              routingPolicy: "board_escalation_no_takeover_v1",
            })}::jsonb`,
            updatedAt: at,
          })
        .where(and(eq(issueRecoveryActions.companyId, action.companyId), eq(issueRecoveryActions.id, action.id),
          eq(issueRecoveryActions.status, "active")))
        .returning();
      if (!updated) return null;
      await logActivity(tx as unknown as Db, {
        companyId: issue.companyId,
        actorType: "system",
        actorId: ACTOR_ID,
        agentId: null,
        runId: null,
        action: "issue.transient_infra_wait_exhausted",
        entityType: "issue",
        entityId: issue.id,
        details: {
          identifier: issue.identifier,
          recoveryActionId: action.id,
          attemptsUsed: action.attemptCount,
          errorCode,
          recoveryOwnerType: updated.ownerType,
          recoveryOwnerAgentId: updated.ownerAgentId,
          recoveryIssueId: updated.recoveryIssueId,
        },
      });
      return { updated, recoveryIssue };
    });
    if (!routed) return false;
    logger.info({ event: "transient_infra_wait.exhausted", companyId: issue.companyId, issueId: issue.id,
      recoveryActionId: action.id, attemptsUsed: action.attemptCount, ownerType: routed.updated.ownerType,
      ownerAgentId: routed.updated.ownerAgentId }, "transient infrastructure retries exhausted; escalated");
    if (routed.recoveryIssue) {
      await wakeStrandedRuntimeRecoveryOwner(db, deps.enqueueWakeup, {
        companyId: issue.companyId,
        recoveryIssueId: routed.recoveryIssue.recoveryIssue.id,
        recoveryIssueIdentifier: routed.recoveryIssue.recoveryIssue.identifier,
        recoveryActionId: action.id,
        ownerAgentId: routed.recoveryIssue.ownerAgentId,
        runtimeOutageGroup: failure.group,
        causeSummary: failure.summary,
        sourceIssueId: issue.id,
        sourceIssueIdentifier: issue.identifier,
      });
    }
    return true;
  }

  /** Common eligibility of a resume: nothing but the hold keeps the task blocked. */
  async function resumeAllowed(action: RecoveryAction, issue: SourceIssue) {
    if (issue.status !== "blocked" || !issue.assigneeAgentId || issue.assigneeUserId) return false;
    if (isProtectedRecoveryCause(action.cause)) return false;
    if (isProtectedRecoveryCause(readString(parseObject(action.evidence).latestRunErrorCode))) return false;
    if (await hasUnresolvedBlockers(issue.companyId, issue.id)) return false;
    if (await isAutomaticRecoverySuppressedByPauseHold(db, issue.companyId, issue.id)) return false;
    if (await blockedByUser(issue.companyId, issue.id)) return false;
    if (await hasLivePath(issue.companyId, issue.id)) return false;
    return true;
  }

  /**
   * Resume the hold when its assignee went from `error`/`paused` to
   * `idle`/`running` since the last observation. The last observed status
   * is kept on the hold, so the transition survives a server restart.
   */
  async function resumeIfAssigneeRecovered(
    action: RecoveryAction,
    issue: SourceIssue,
    budget: HoldPassBudget & { now: number },
  ): Promise<HoldReconcileOutcome | null> {
    if (!issue.assigneeAgentId || issue.status !== "blocked") return null;
    const assignee = await loadAssignee(issue.companyId, issue.assigneeAgentId);
    if (!assignee) return null;
    const at = new Date(budget.now);
    const observed = readString(parseObject(parseObject(action.evidence).assigneeAgentHealth).status);
    const status = assignee.agent.status;
    const recovered = observed !== null && UNHEALTHY_AGENT_STATUSES.has(observed) && HEALTHY_AGENT_STATUSES.has(status);
    if (!recovered) {
      if (observed !== status) await writeObservation(action, status, at);
      return null;
    }
    if (!assignee.invokable || !(await resumeAllowed(action, issue))) return null;
    if (budget.remaining <= 0) {
      budget.deferredUntil ??= budget.now + AGENT_RECOVERY_AUTO_RESUME_STAGGER_MS;
      return "skipped";
    }
    budget.remaining -= 1;
    const isWait = isTransientInfraWaitAction(action);
    const attemptCount = isWait ? action.attemptCount + 1 : action.attemptCount;
    const resumed = await resumeHold({
      action,
      issue,
      note: AGENT_HEALTH_RECOVERED_AUTO_RESUME_NOTE,
      source: AGENT_HEALTH_RECOVERED_RESUME_SOURCE,
      attemptCount,
      evidence: {
        assigneeAgentHealth: { status, observedAt: at.toISOString(), recoveredFrom: observed },
        ...(isWait ? { transientInfraWait: { ...parseObject(parseObject(action.evidence).transientInfraWait),
          state: "resumed", attempt: attemptCount, resumedAt: at.toISOString() } } : {}),
      },
      at,
    });
    if (!resumed) return "skipped";
    logger.info({ event: "stranded_hold.agent_health_recovered_auto_resume", companyId: issue.companyId,
      issueId: issue.id, agentId: issue.assigneeAgentId, recoveryActionId: action.id, recoveredFrom: observed,
      agentStatus: status, holdKind: isWait ? TRANSIENT_INFRA_WAIT_WAKE_POLICY_TYPE : action.kind },
    "assignee recovered; stranded hold auto-resumed");
    return "requeued";
  }

  /** One pass over an active `transient_infra_wait` hold. */
  async function reconcileWait(
    action: RecoveryAction,
    issue: SourceIssue,
    budget: HoldPassBudget & { now: number },
  ): Promise<{ outcome: HoldReconcileOutcome; retryAt: number | null }> {
    const at = new Date(budget.now);
    if (issue.status !== "blocked") {
      // A person or another path moved the task on; the wait has no job left.
      const resolved = await issueRecoveryActionService(db).resolveActiveForIssue({
        companyId: action.companyId,
        sourceIssueId: action.sourceIssueId,
        actionId: action.id,
        status: "resolved",
        outcome: "restored",
        resolutionNote: `source_unblocked:${issue.status}`,
      });
      return { outcome: resolved ? "resolved" : "skipped", retryAt: null };
    }
    const recovered = await resumeIfAssigneeRecovered(action, issue, budget);
    if (recovered === "requeued") return { outcome: "requeued", retryAt: null };
    if (recovered === "skipped") return { outcome: "skipped", retryAt: budget.deferredUntil };

    const dueAt = action.timeoutAt?.getTime() ?? at.getTime();
    if (dueAt > at.getTime()) return { outcome: "skipped", retryAt: dueAt };
    if (action.attemptCount >= TRANSIENT_INFRA_WAIT_MAX_ATTEMPTS) {
      return { outcome: await escalateExhaustedWait(action, issue, at) ? "escalated" : "skipped", retryAt: null };
    }
    if (!(await resumeAllowed(action, issue))) {
      // A blocker, pause hold, live run or person's block owns the task now;
      // look again on the next backstop pass without spending an attempt.
      return { outcome: "skipped", retryAt: null };
    }
    const attempt = action.attemptCount + 1;
    const assignee = issue.assigneeAgentId ? await loadAssignee(issue.companyId, issue.assigneeAgentId) : null;
    if (!assignee?.invokable) {
      // The assignee cannot take the retry. Spend the slot so a task whose
      // agent never comes back still reaches its escalation.
      if (attempt >= TRANSIENT_INFRA_WAIT_MAX_ATTEMPTS) {
        const spent = { ...action, attemptCount: attempt };
        await db.update(issueRecoveryActions).set({ attemptCount: attempt, lastAttemptAt: at, updatedAt: at })
          .where(and(eq(issueRecoveryActions.id, action.id), eq(issueRecoveryActions.status, "active")));
        return { outcome: await escalateExhaustedWait(spent, issue, at) ? "escalated" : "skipped", retryAt: null };
      }
      const nextAt = new Date(at.getTime() + transientInfraWaitBackoffMs(attempt));
      await db.update(issueRecoveryActions).set({
        attemptCount: attempt,
        lastAttemptAt: at,
        timeoutAt: nextAt,
        nextAction: transientInfraWaitNextAction({ attemptCount: attempt, timeoutAt: nextAt }),
        evidence: sql`${issueRecoveryActions.evidence} || ${JSON.stringify({
          transientInfraWait: { ...parseObject(parseObject(action.evidence).transientInfraWait), state: "waiting",
            attempt, nextAttemptAt: nextAt.toISOString(), lastSkippedReason: "assignee_not_invokable" },
        })}::jsonb`,
        updatedAt: at,
      }).where(and(eq(issueRecoveryActions.id, action.id), eq(issueRecoveryActions.status, "active")));
      logger.info({ event: "transient_infra_wait.retry_skipped", companyId: issue.companyId, issueId: issue.id,
        recoveryActionId: action.id, attempt, nextAttemptAt: nextAt.toISOString() },
      "transient infrastructure retry skipped: assignee not invokable");
      return { outcome: "skipped", retryAt: nextAt.getTime() };
    }
    if (budget.remaining <= 0) {
      budget.deferredUntil ??= budget.now + AGENT_RECOVERY_AUTO_RESUME_STAGGER_MS;
      return { outcome: "skipped", retryAt: budget.deferredUntil };
    }
    budget.remaining -= 1;
    const resumed = await resumeHold({
      action,
      issue,
      note: `${TRANSIENT_INFRA_WAIT_RETRY_NOTE}:${attempt}`,
      source: TRANSIENT_INFRA_WAIT_RETRY_SOURCE,
      attemptCount: attempt,
      evidence: {
        transientInfraWait: { ...parseObject(parseObject(action.evidence).transientInfraWait), state: "retrying",
          attempt, retriedAt: at.toISOString() },
      },
      at,
    });
    if (!resumed) return { outcome: "skipped", retryAt: null };
    logger.info({ event: "transient_infra_wait.retry", companyId: issue.companyId, issueId: issue.id,
      agentId: issue.assigneeAgentId, recoveryActionId: action.id, attempt,
      maxAttempts: TRANSIENT_INFRA_WAIT_MAX_ATTEMPTS }, "transient infrastructure wait retried");
    return { outcome: "requeued", retryAt: null };
  }

  /**
   * Auto-resume a non-reconciliation stranded hold (Board escalation or
   * agent-routed runtime recovery) whose assignee became healthy again.
   */
  async function reconcileStrandedHold(
    action: RecoveryAction,
    issue: SourceIssue,
    budget: HoldPassBudget & { now: number },
  ): Promise<{ outcome: HoldReconcileOutcome; retryAt: number | null } | null> {
    if (action.kind !== STRANDED_KIND || action.status !== "active") return null;
    const wakePolicyType = readString(parseObject(action.wakePolicy).type);
    if (wakePolicyType !== "board_escalation" && wakePolicyType !== STRANDED_RUNTIME_RECOVERY_WAKE_POLICY_TYPE) return null;
    if (isProtectedRecoveryCause(action.cause)) return null;
    const outcome = await resumeIfAssigneeRecovered(action, issue, budget);
    if (!outcome) return null;
    return { outcome, retryAt: outcome === "skipped" ? budget.deferredUntil : null };
  }

  return { reconcileWait, reconcileStrandedHold, escalateExhaustedWait, resumeIfAssigneeRecovered };
}

