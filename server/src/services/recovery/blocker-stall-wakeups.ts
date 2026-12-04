/**
 * Wake the issues waiting on a stalled one (`issue_blocker_stalled`).
 *
 * A parent hears about a child only when the child completes
 * (`issue_children_completed`), and a dependent hears about a blocker only when
 * every blocker is done (`issue_blockers_resolved`). When a child or blocker
 * instead stalls on a recovery action that needs the board (for example a run
 * whose retries are exhausted), nothing told the waiting agent: restart chaos
 * w-20261108T181313-s9701 t05 left a parent silently blocked for 50+ minutes.
 *
 * A stall is the issue's latest recovery action needing the board, on an
 * issue that is not done or cancelled:
 * - open (`active` or `escalated`) and board-owned or escalated; or
 * - board-owned and resolved with outcome `blocked` while the issue is still
 *   `blocked`. Recovery resolves its action this way when it gives the issue
 *   to the board (t05: created and resolved within six seconds), so an open
 *   action alone misses the common case.
 * Each open, agent-assigned waiter (the parent, and every issue the stalled
 * one `blocks`) is woken once per stall. The idempotency key names the
 * recovery action, so a repeated sweep never wakes twice, and a later stall
 * (a new action after a Retry or another failure) wakes again.
 *
 * A wake that did not deliver (refused, or its run failed before the agent
 * started) is retried with a doubling backoff. A run that failed for a reason
 * a retry cannot fix (an archived `reuse_existing` workspace, a missing model,
 * denied project access) settles every stall for that waiter until one of the
 * waiter's setup prerequisites changes (see `setupPrerequisitesKey`): APP-2521
 * saw one waiter woken 24 times in 3.5 h, each run failing setup the same way.
 * A waiter with a stall wake still pending gets no second one until it settles.
 */
import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, executionWorkspaces, heartbeatRuns, issueRecoveryActions, issueRelations, issues,
  projectAccessMembers, projects, projectWorkspaces, type Db } from "@paperclipai/db";
import { ISSUE_BLOCKER_STALLED_WAKE_REASON, type IssueBlockerStalledWakeContext, type IssueBlockerStallRelation } from "@paperclipai/shared";
import { logActivity } from "../activity-log.js";
import { parseHeartbeatPolicy } from "../heartbeat/timer-policy.js";
import { authorizationService } from "../authorization.js";
import { verifyBlockerCancelledWake } from "../issue-blocker-cancelled.js";
import { isConfigurationIncompleteFailedRun, WORKSPACE_VALIDATION_FAILURE_CODE } from "../../modules/wake-queue/domain/values.js";
import { PROJECT_ACCESS_DENIED } from "../project-access-denial.js";

const TERMINAL_ISSUE_STATUSES = ["done", "cancelled"];
/** Waiters that may be woken: not finished, and not parked in the backlog by the board. */
const WAKEABLE_WAITER_STATUSES = ["todo", "in_progress", "in_review", "blocked"];
const MAX_STALLS_PER_PASS = 200;
/** A wake row with one of these statuses was delivered or is still pending. */
const DELIVERED_OR_PENDING_WAKE_STATUSES = ["queued", "deferred_issue_execution", "claimed", "coalesced", "completed"];
/** Waiters of one stall read per page, and scanned per pass before a cursor resumes the rest. */
const MAX_WAITERS_PER_STALL = 100;
const MAX_WAITERS_SCANNED_PER_STALL = 500;
const waiterCursors = new Map<string, string>();
/** Runs that still hold, or already delivered, a stall prompt. A failed setup never did. */
const DELIVERING_RUN_STATUSES = ["queued", "scheduled_retry", "running", "succeeded"];
/** A wake that has not run yet: a second stall wake for its waiter waits for it. */
const PENDING_WAKE_STATUSES = ["queued", "deferred_issue_execution", "claimed"];
/** A refused wake (skipped, failed, cancelled) is retried, first after this, doubling per refusal. */
const REFUSED_WAKE_RETRY_MS = 10 * 60_000;
const REFUSED_WAKE_RETRY_MAX_MS = 6 * 60 * 60_000;
/** Refusals counted for the backoff; more than this keeps the maximum delay. */
const MAX_REFUSALS_READ = 8;

/** Delay before retrying a stall wake that has been refused `refusals` times (at least once). */
export function refusedStallWakeRetryDelayMs(refusals: number) {
  return Math.min(REFUSED_WAKE_RETRY_MS * 2 ** Math.max(0, refusals - 1), REFUSED_WAKE_RETRY_MAX_MS);
}

/**
 * Whether a run's failure code means re-running the same wake fails the same
 * way: the run stopped in setup for a configuration, workspace or access
 * reason that only a person (or a change to the issue) can fix.
 */
export function isDeterministicSetupFailureCode(errorCode: string | null | undefined) {
  if (!errorCode) return false;
  return isConfigurationIncompleteFailedRun({ errorCode }) || errorCode === WORKSPACE_VALIDATION_FAILURE_CODE
    || errorCode === PROJECT_ACCESS_DENIED || errorCode.startsWith("low_trust_");
}

type WaiterSetupInputs = {
  assigneeAgentId: string | null; projectId: string | null;
  executionWorkspaceId: string | null; executionWorkspacePreference: string | null;
  executionWorkspaceSettings: Record<string, unknown> | null;
};

/**
 * A digest of what a waiter's run setup depends on. A deterministic setup
 * failure is not retried while it is unchanged; repairing any input lets the
 * stall through again: the issue's workspace binding and settings, the bound
 * workspace's status (unarchived), the assignee (reassigned), the agent's
 * adapter, runtime configuration, environment and permissions (model or trust
 * fixed), the project, its visibility, git authority and repositories, and
 * the agent's access to it. Only fields a failed run does not itself touch are
 * read, so a failure never invalidates its own suppression.
 */
export async function setupPrerequisitesKey(db: Db, companyId: string, waiter: WaiterSetupInputs) {
  const [workspace] = waiter.executionWorkspaceId
    ? await db.select({ status: executionWorkspaces.status }).from(executionWorkspaces)
      .where(and(eq(executionWorkspaces.companyId, companyId), eq(executionWorkspaces.id, waiter.executionWorkspaceId))).limit(1)
    : [];
  const [agent] = waiter.assigneeAgentId
    ? await db.select({ adapterType: agents.adapterType, adapterConfig: agents.adapterConfig, runtimeConfig: agents.runtimeConfig,
      defaultEnvironmentId: agents.defaultEnvironmentId, permissions: agents.permissions }).from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.id, waiter.assigneeAgentId))).limit(1)
    : [];
  let project: unknown = null;
  if (waiter.projectId) {
    const [row] = await db.select({ visibility: projects.visibility, gitAuthorizedByUserId: projects.gitAuthorizedByUserId })
      .from(projects).where(and(eq(projects.companyId, companyId), eq(projects.id, waiter.projectId))).limit(1);
    const repositories = await db.select({ id: projectWorkspaces.id, sourceType: projectWorkspaces.sourceType,
      cwd: projectWorkspaces.cwd, repoUrl: projectWorkspaces.repoUrl, repoRef: projectWorkspaces.repoRef,
      remoteProvider: projectWorkspaces.remoteProvider, remoteWorkspaceRef: projectWorkspaces.remoteWorkspaceRef })
      .from(projectWorkspaces).where(and(eq(projectWorkspaces.companyId, companyId), eq(projectWorkspaces.projectId, waiter.projectId)))
      .orderBy(asc(projectWorkspaces.id));
    const [member] = waiter.assigneeAgentId
      ? await db.select({ id: projectAccessMembers.id }).from(projectAccessMembers)
        .where(and(eq(projectAccessMembers.projectId, waiter.projectId), eq(projectAccessMembers.subjectType, "agent"),
          eq(projectAccessMembers.subjectId, waiter.assigneeAgentId))).limit(1)
      : [];
    project = { ...row, repositories, agentIsMember: Boolean(member) };
  }
  return createHash("sha256").update(JSON.stringify([
    waiter.executionWorkspaceId, waiter.executionWorkspacePreference, waiter.executionWorkspaceSettings ?? null,
    workspace?.status ?? null, waiter.assigneeAgentId, agent ?? null, waiter.projectId, project,
  ])).digest("hex").slice(0, 32);
}
const NON_INVOKABLE_AGENT_STATUSES = ["paused", "terminated", "pending_approval"];
/** Company-wide passes resume after the last stall a capped pass reached, so every stall is visited. */
const companyCursors = new Map<string, string>();

export type BlockerStallWakeup = (agentId: string, input: {
  source: "automation";
  triggerDetail: "system";
  reason: string;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  requestedByActorType: "system";
  requestedByActorId: string;
  contextSnapshot: Record<string, unknown>;
  allowRunCoalescing: false;
  issueStateGuard: { statuses: string[]; assigneeAgentId: string };
}) => Promise<unknown>;

export function issueBlockerStalledWakeKey(input: { waiterIssueId: string; stalledIssueId: string; recoveryActionId: string }) {
  return [ISSUE_BLOCKER_STALLED_WAKE_REASON, input.waiterIssueId, input.stalledIssueId, input.recoveryActionId].join(":");
}

/**
 * Recovery-action rows that keep a company in the recovery-action sweep: open
 * actions, and a board action resolved as "blocked" on an issue that is still
 * blocked (a stall with no open action left). Without the second case, an
 * unassigned stalled blocker with a todo waiter is visited by no sweep.
 */
export function recoveryActionSweepCondition() {
  return or(
    inArray(issueRecoveryActions.status, ["active", "escalated"]),
    and(eq(issueRecoveryActions.status, "resolved"), eq(issueRecoveryActions.outcome, "blocked"),
      eq(issueRecoveryActions.ownerType, "board"),
      sql`exists (select 1 from ${issues} stalled where stalled.id = ${issueRecoveryActions.sourceIssueId}
        and stalled.company_id = ${issueRecoveryActions.companyId} and stalled.status = 'blocked')`),
  )!;
}

type StallFilter = { companyId?: string | null; issueId?: string | null; issueIds?: readonly string[]; afterActionId?: string | null };

/** The stalled issues matching `filter` and the recovery action each one waits on. */
async function readStalls(db: Db, filter: StallFilter, limit = MAX_STALLS_PER_PASS) {
  if (filter.issueIds && filter.issueIds.length === 0) return [];
  return db.select({
    actionId: issueRecoveryActions.id, companyId: issueRecoveryActions.companyId,
    kind: issueRecoveryActions.kind, cause: issueRecoveryActions.cause, status: issueRecoveryActions.status,
    ownerType: issueRecoveryActions.ownerType, nextAction: issueRecoveryActions.nextAction,
    issueId: issues.id, identifier: issues.identifier, title: issues.title, issueStatus: issues.status, parentId: issues.parentId,
    projectId: issues.projectId, assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId,
  }).from(issueRecoveryActions)
    .innerJoin(issues, and(eq(issues.id, issueRecoveryActions.sourceIssueId), eq(issues.companyId, issueRecoveryActions.companyId)))
    .where(and(
      filter.companyId ? eq(issueRecoveryActions.companyId, filter.companyId) : undefined,
      filter.issueId ? eq(issueRecoveryActions.sourceIssueId, filter.issueId) : undefined,
      filter.issueIds ? inArray(issueRecoveryActions.sourceIssueId, [...filter.issueIds]) : undefined,
      filter.afterActionId ? gt(issueRecoveryActions.id, filter.afterActionId) : undefined,
      notInArray(issues.status, TERMINAL_ISSUE_STATUSES),
      or(
        and(inArray(issueRecoveryActions.status, ["active", "escalated"]),
          or(eq(issueRecoveryActions.ownerType, "board"), eq(issueRecoveryActions.status, "escalated"))),
        and(eq(issueRecoveryActions.status, "resolved"), eq(issueRecoveryActions.outcome, "blocked"),
          eq(issueRecoveryActions.ownerType, "board"), eq(issues.status, "blocked")),
      ),
      // Only the issue's latest action describes its current state.
      sql`not exists (select 1 from ${issueRecoveryActions} newer
        where newer.company_id = ${issueRecoveryActions.companyId}
          and newer.source_issue_id = ${issueRecoveryActions.sourceIssueId}
          and newer.created_at > ${issueRecoveryActions.createdAt})`,
    ))
    .orderBy(issueRecoveryActions.id)
    .limit(limit);
}

type StallRow = Awaited<ReturnType<typeof readStalls>>[number];

/** What a waiter's agent may see of a stalled issue it cannot read: that it is stalled, nothing more. */
function redactedStallContext(stall: StallRow, relation: IssueBlockerStallRelation): IssueBlockerStalledWakeContext {
  return {
    stalledIssueId: stall.issueId, stalledIssueIdentifier: null, stalledIssueTitle: "A task you cannot read",
    stalledIssueStatus: stall.issueStatus, relation,
    recoveryAction: { id: stall.actionId, kind: "", cause: "", status: stall.status, ownerType: stall.ownerType,
      nextAction: "Ask the board to act on it; its details are not available to you." },
  };
}

function stallContext(stall: StallRow, relation: IssueBlockerStallRelation): IssueBlockerStalledWakeContext {
  return {
    stalledIssueId: stall.issueId,
    stalledIssueIdentifier: stall.identifier,
    stalledIssueTitle: stall.title,
    stalledIssueStatus: stall.issueStatus,
    relation,
    recoveryAction: { id: stall.actionId, kind: stall.kind, cause: stall.cause, status: stall.status,
      ownerType: stall.ownerType, nextAction: stall.nextAction },
  };
}

/**
 * The children and blockers of `issueId` that are stalled on the board, for
 * the waiting issue's own page: the board sees them without opening each one.
 */
export async function listStalledDependencies(db: Db, input: { companyId: string; issueId: string }): Promise<IssueBlockerStalledWakeContext[]> {
  const children = await db.select({ id: issues.id }).from(issues)
    .where(and(eq(issues.companyId, input.companyId), eq(issues.parentId, input.issueId), isNull(issues.hiddenAt)));
  const blockers = await db.select({ id: issueRelations.issueId }).from(issueRelations)
    .where(and(eq(issueRelations.companyId, input.companyId), eq(issueRelations.type, "blocks"),
      eq(issueRelations.relatedIssueId, input.issueId)));
  const childIds = new Set(children.map(row => row.id));
  const stalls = await readStalls(db, { companyId: input.companyId, issueIds: [...new Set([...childIds, ...blockers.map(row => row.id)])] }, 50);
  return stalls.map(stall => stallContext(stall, childIds.has(stall.issueId) ? "child" : "blocker"));
}

export async function wakeWaitersOfStalledIssues(db: Db, enqueueWakeup: BlockerStallWakeup,
  opts: { companyId?: string | null; issueId?: string | null; maxStalls?: number } = {}) {
  const result = { stalls: 0, woken: 0, alreadyWoken: 0, deferred: 0, failed: 0, retryAt: null as number | null };
  const retryAt = (at: number) => { result.retryAt = result.retryAt === null ? at : Math.min(result.retryAt, at); };
  const maxStalls = opts.maxStalls ?? MAX_STALLS_PER_PASS;
  let stalled: StallRow[];
  if (opts.issueId) {
    // The per-issue sweep checks the issue itself and its own children and
    // blockers, so a stalled dependency that this sweep never visits (for
    // example an unassigned blocker) still reaches the waiting issue.
    const scope = opts.companyId ? [eq(issues.companyId, opts.companyId)] : [];
    const children = await db.select({ id: issues.id }).from(issues).where(and(...scope, eq(issues.parentId, opts.issueId)));
    const blockers = await db.select({ id: issueRelations.issueId }).from(issueRelations)
      .where(and(eq(issueRelations.type, "blocks"), eq(issueRelations.relatedIssueId, opts.issueId),
        opts.companyId ? eq(issueRelations.companyId, opts.companyId) : undefined));
    stalled = await readStalls(db, { companyId: opts.companyId,
      issueIds: [...new Set([opts.issueId, ...children.map(row => row.id), ...blockers.map(row => row.id)])] }, maxStalls);
  } else {
    const cursorKey = opts.companyId ?? "*";
    stalled = await readStalls(db, { companyId: opts.companyId, afterActionId: companyCursors.get(cursorKey) ?? null }, maxStalls);
    if (stalled.length >= maxStalls) companyCursors.set(cursorKey, stalled.at(-1)!.actionId);
    else companyCursors.delete(cursorKey);
  }
  const access = authorizationService(db);
  const agentCanRead = async (agentId: string, onBehalfOfUserId: string | null, stall: StallRow) => (await access.decide({
    actor: { type: "agent", agentId, companyId: stall.companyId, onBehalfOfUserId },
    action: "issue:read",
    resource: { type: "issue", companyId: stall.companyId, issueId: stall.issueId, projectId: stall.projectId,
      parentIssueId: stall.parentId, assigneeAgentId: stall.assigneeAgentId, assigneeUserId: stall.assigneeUserId,
      status: stall.issueStatus },
  })).allowed;
  const agentAcceptsWakes = new Map<string, boolean>();
  const acceptsWakes = async (agentId: string) => {
    if (!agentAcceptsWakes.has(agentId)) {
      const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
      agentAcceptsWakes.set(agentId, Boolean(agent) && !NON_INVOKABLE_AGENT_STATUSES.includes(agent!.status)
        && parseHeartbeatPolicy(agent!).wakeOnDemand);
    }
    return agentAcceptsWakes.get(agentId)!;
  };

  for (const stall of stalled) {
    result.stalls += 1;
    const cursorKey = `${stall.actionId}:${opts.issueId ?? "*"}`;
    let after = waiterCursors.get(cursorKey) ?? null;
    let scanned = 0;
    for (;;) {
      const waiters = await db.select({ id: issues.id, identifier: issues.identifier, assigneeAgentId: issues.assigneeAgentId,
        status: issues.status, responsibleUserId: issues.responsibleUserId,
        projectId: issues.projectId, executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference, executionWorkspaceSettings: issues.executionWorkspaceSettings,
        relation: sql<"child" | "blocker">`case when ${issues.id} = ${stall.parentId ?? null} then 'child' else 'blocker' end` })
        .from(issues)
        .where(and(
          eq(issues.companyId, stall.companyId),
          ne(issues.id, stall.issueId),
          inArray(issues.status, WAKEABLE_WAITER_STATUSES),
          isNull(issues.hiddenAt),
          sql`${issues.assigneeAgentId} is not null`,
          // A waiter's own sweep wakes only that waiter for its children and
          // blockers; the stalled issue's own pass covers all of its waiters.
          opts.issueId && stall.issueId !== opts.issueId ? eq(issues.id, opts.issueId) : undefined,
          after ? gt(issues.id, after) : undefined,
          sql`not exists (select 1 from ${agentWakeupRequests} w where w.company_id = ${stall.companyId}
            and w.idempotency_key = 'issue_blocker_stalled:' || ${issues.id}::text || ${`:${stall.issueId}:${stall.actionId}`}
            and w.status in (${sql.join(DELIVERED_OR_PENDING_WAKE_STATUSES.map(status => sql`${status}`), sql`, `)}))`,
          or(
            stall.parentId ? eq(issues.id, stall.parentId) : sql`false`,
            sql`exists (select 1 from ${issueRelations} r where r.company_id = ${stall.companyId}
              and r.type = 'blocks' and r.issue_id = ${stall.issueId} and r.related_issue_id = ${issues.id})`,
          ),
        )).orderBy(issues.id).limit(MAX_WAITERS_PER_STALL);
      for (const waiter of waiters) {
        const idempotencyKey = issueBlockerStalledWakeKey({ waiterIssueId: waiter.id, stalledIssueId: stall.issueId, recoveryActionId: stall.actionId });
        let prerequisites: string | undefined;
        const prerequisitesKey = async () => (prerequisites ??= await setupPrerequisitesKey(db, stall.companyId, waiter));
        // (company_id, payload->>'issueId') is indexed; the key narrows to this stall.
        // A delivered or pending wake ends it. A refused one (wake-on-demand off,
        // agent paused, run failed before the agent started) is retried with a
        // doubling backoff, so re-enabling wakes still delivers the stall.
        const attempts = await db.select({ status: agentWakeupRequests.status, requestedAt: agentWakeupRequests.requestedAt })
          .from(agentWakeupRequests)
          .where(and(eq(agentWakeupRequests.companyId, stall.companyId),
            sql`${agentWakeupRequests.payload}->>'issueId' = ${waiter.id}`,
            eq(agentWakeupRequests.idempotencyKey, idempotencyKey)))
          .orderBy(desc(agentWakeupRequests.requestedAt)).limit(MAX_REFUSALS_READ);
        if (attempts.some(attempt => (DELIVERED_OR_PENDING_WAKE_STATUSES as readonly string[]).includes(attempt.status))) {
          result.alreadyWoken += 1;
          continue;
        }
        // The waiter's latest stall wake that ran, for any stall or recovery
        // action: if its setup failed in a way a retry cannot fix, every stall
        // for this waiter would fail the same way until a prerequisite changes.
        const [lastRun] = await db.select({ payload: agentWakeupRequests.payload, runErrorCode: heartbeatRuns.errorCode })
          .from(agentWakeupRequests)
          .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, agentWakeupRequests.runId))
          .where(and(eq(agentWakeupRequests.companyId, stall.companyId),
            sql`${agentWakeupRequests.payload}->>'issueId' = ${waiter.id}`,
            sql`${agentWakeupRequests.idempotencyKey} like ${`${ISSUE_BLOCKER_STALLED_WAKE_REASON}:${waiter.id}:%`}`,
            isNotNull(agentWakeupRequests.runId)))
          .orderBy(desc(agentWakeupRequests.requestedAt)).limit(1);
        if (lastRun && isDeterministicSetupFailureCode(lastRun.runErrorCode)
          && (lastRun.payload as Record<string, unknown> | null)?.waiterSetupPrerequisites === await prerequisitesKey()) {
          result.alreadyWoken += 1;
          continue;
        }
        const latest = attempts[0];
        if (latest) {
          const retryDueAt = latest.requestedAt.getTime() + refusedStallWakeRetryDelayMs(attempts.length);
          if (retryDueAt > Date.now()) {
            result.alreadyWoken += 1;
            retryAt(retryDueAt);
            continue;
          }
        }
        // One stall wake at a time per waiter: another stall's wake still
        // waiting to run makes this one wait for the next pass.
        const [pendingStallWake] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests)
          .where(and(eq(agentWakeupRequests.companyId, stall.companyId),
            sql`${agentWakeupRequests.payload}->>'issueId' = ${waiter.id}`,
            sql`${agentWakeupRequests.idempotencyKey} like ${`${ISSUE_BLOCKER_STALLED_WAKE_REASON}:${waiter.id}:%`}`,
            inArray(agentWakeupRequests.status, PENDING_WAKE_STATUSES))).limit(1);
        if (pendingStallWake) {
          result.deferred += 1;
          retryAt(Date.now() + 60_000);
          continue;
        }
        // A resource wait cancels the stall wake's run and schedules a retry
        // with no idempotency key; the retry keeps the stall in its context.
        const [carried] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.companyId, stall.companyId), eq(heartbeatRuns.agentId, waiter.assigneeAgentId!),
            inArray(heartbeatRuns.status, DELIVERING_RUN_STATUSES),
            sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${waiter.id}`,
            sql`${heartbeatRuns.contextSnapshot}#>>'{blockerStall,stalledIssueId}' = ${stall.issueId}`,
            sql`${heartbeatRuns.contextSnapshot}#>>'{blockerStall,recoveryAction,id}' = ${stall.actionId}`)).limit(1);
        if (carried) { result.alreadyWoken += 1; continue; }
        if (!(await acceptsWakes(waiter.assigneeAgentId!))) {
          result.deferred += 1;
          retryAt(Date.now() + REFUSED_WAKE_RETRY_MS);
          continue;
        }
        // A private stalled issue's details never reach an agent that cannot read it.
        const readable = await agentCanRead(waiter.assigneeAgentId!, waiter.responsibleUserId, stall);
        const context = readable ? stallContext(stall, waiter.relation) : redactedStallContext(stall, waiter.relation);
        try {
          const wake = await enqueueWakeup(waiter.assigneeAgentId!, {
            source: "automation", triggerDetail: "system", reason: ISSUE_BLOCKER_STALLED_WAKE_REASON,
            payload: { issueId: waiter.id, ...context, waiterSetupPrerequisites: await prerequisitesKey() }, idempotencyKey,
            requestedByActorType: "system", requestedByActorId: "issue-blocker-stall",
            contextSnapshot: { issueId: waiter.id, taskId: waiter.id, wakeReason: ISSUE_BLOCKER_STALLED_WAKE_REASON,
              source: "issue.blocker_stalled", blockerStall: context },
            // One stall per run: coalescing would keep only the last blockerStall
            // context while marking every merged stall as delivered.
            allowRunCoalescing: false,
            issueStateGuard: { statuses: WAKEABLE_WAITER_STATUSES, assigneeAgentId: waiter.assigneeAgentId! },
          });
          // Null is a normal deferral (for example wake-on-demand disabled): no
          // wake row exists yet, so a later sweep tries again.
          if (!wake) { result.deferred += 1; continue; }
          await logActivity(db, {
            companyId: stall.companyId, actorType: "system", actorId: "issue-blocker-stall",
            action: "issue.blocker_stalled_wake", entityType: "issue", entityId: waiter.id,
            agentId: waiter.assigneeAgentId, issueId: waiter.id,
            details: { stalledIssueId: stall.issueId, stalledIssueIdentifier: readable ? stall.identifier : null,
              relation: waiter.relation, recoveryActionId: stall.actionId,
              recoveryActionKind: readable ? stall.kind : null, recoveryActionStatus: stall.status, detailsWithheld: !readable },
          });
          result.woken += 1;
        } catch {
          // The next sweep retries: no wake row with this key exists yet.
          result.failed += 1;
        }
      }
      scanned += waiters.length;
      if (waiters.length < MAX_WAITERS_PER_STALL) { waiterCursors.delete(cursorKey); break; }
      after = waiters.at(-1)!.id;
      // Skipped waiters (agents taking no wakes) never pin later ones: the next pass resumes here.
      if (scanned >= MAX_WAITERS_SCANNED_PER_STALL) { waiterCursors.set(cursorKey, after); retryAt(Date.now()); break; }
    }
  }
  return result;
}

/**
 * Whether a wake's `issue_blocker_stalled` context is real, so it may run past
 * the waiter's unresolved blockers. The reason string alone is not trusted:
 * the wake must come from the system, name a recovery action that is the
 * stalled issue's current stall, and that issue must be a child or blocker of
 * the waking issue. Anything else falls back to the ordinary dependency gate.
 */
export async function verifyBlockerStallWake(db: Db, input: {
  companyId: string;
  issueId: string;
  contextSnapshot: Record<string, unknown> | null | undefined;
  requestedByActorType: string | null | undefined;
}): Promise<boolean> {
  const context = input.contextSnapshot;
  // A resource wait (AI connection busy, workspace busy) replaces the run with
  // a server-created retry that keeps the context but not the wake reason or
  // request. It carries the stall that admitted the original run.
  const serverRetry = typeof context?.retryOfRunId === "string" && context.retryOfRunId.length > 0;
  if (!context || (context.wakeReason !== ISSUE_BLOCKER_STALLED_WAKE_REASON && !serverRetry)) return false;
  if (!serverRetry && input.requestedByActorType !== "system") return false;
  const stall = context.blockerStall as Partial<IssueBlockerStalledWakeContext> | undefined;
  const stalledIssueId = typeof stall?.stalledIssueId === "string" ? stall.stalledIssueId : null;
  const actionId = typeof stall?.recoveryAction?.id === "string" ? stall.recoveryAction.id : null;
  if (!stalledIssueId || !actionId || stalledIssueId === input.issueId) return false;
  const [current] = await readStalls(db, { companyId: input.companyId, issueIds: [stalledIssueId] }, 1);
  if (!current || current.actionId !== actionId) return false;
  if (current.parentId === input.issueId) return true;
  const [edge] = await db.select({ id: issueRelations.id }).from(issueRelations)
    .where(and(eq(issueRelations.companyId, input.companyId), eq(issueRelations.type, "blocks"),
      eq(issueRelations.issueId, stalledIssueId), eq(issueRelations.relatedIssueId, input.issueId))).limit(1);
  return Boolean(edge);
}

/**
 * Whether a wake may run past its issue's unresolved blockers because the
 * server verified its cause: a stalled child or blocker
 * (`issue_blocker_stalled`) or a cancelled blocker (`issue_blocker_cancelled`).
 * Each owner must be able to re-delegate, re-point, clear or close while the
 * dependency is stuck; a wake that reports a blocker must not be held by it.
 */
export async function verifyDependencyBlockedExceptionWake(db: Db, input: {
  companyId: string;
  issueId: string;
  contextSnapshot: Record<string, unknown> | null | undefined;
  requestedByActorType: string | null | undefined;
}): Promise<boolean> {
  if (input.contextSnapshot?.blockerCancelled) return verifyBlockerCancelledWake(db, input);
  return verifyBlockerStallWake(db, input);
}
