import { and, asc, desc, eq, inArray, isNull, notInArray, or, sql, type SQLWrapper } from "drizzle-orm";
import {
  agentWakeupRequests,
  heartbeatRuns,
  issues,
  routineRuns,
  routines,
  routineTriggers,
  type Db,
} from "@paperclipai/db";
import { ROUTINE_DISPATCH_FAILURE_ORIGIN_KIND } from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { notifyApprovalWork } from "./approval-work-notifications.js";
import { notifyDecisionTargetIssueRemoval } from "./decision-targets.js";
import { PersistedExecutionWaitRefusal } from "./deferred-execution-wait.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { issueMonitorAgentHoldCause, type IssueMonitorAgentHoldCause } from "./heartbeat/issue-monitor-agent-hold.js";
import { pauseWakeIntentSql } from "./heartbeat/pause-wake-intents.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "./issue-assignment-wakeup.js";
import { issueService } from "./issues.js";
import { finalizeRoutineRun } from "./routine-run-status.js";
import { notifyStatusCardIssueChange } from "./status-card-notifications.js";

/**
 * APP-2772. What routine dispatch does when the assignee refuses the run's
 * assignment wake, kept out of routines.ts so the inline change stays small.
 *
 * - A refusal the wake system saved (a paused agent: a pause wake intent) keeps
 *   the run's issue. Resuming the agent delivers the wake once.
 * - A temporary hold that is not saved (pending approval, budget block; the
 *   same classification as issue monitors, `issueMonitorAgentHoldCause`) keeps
 *   the issue and records a hold on the run. The routine scheduler retries the
 *   wake until the hold lifts or the hold window ends, whichever comes first.
 *   When the window ends the run fails and is surfaced.
 * - Any other refusal fails the run. A failed automatic run is surfaced in one
 *   open issue per routine and cause for the routine's responsible user.
 */

type RoutineRow = typeof routines.$inferSelect;
type RoutineRunRow = typeof routineRuns.$inferSelect;
type RoutineTriggerRow = typeof routineTriggers.$inferSelect;
type RoutineRunSource = RoutineRunRow["source"];

export type RoutineDispatchHoldCause = IssueMonitorAgentHoldCause;

/** Longest a held run waits for its assignee, unless the next cron tick comes first. */
export const ROUTINE_DISPATCH_HOLD_MAX_MS = 6 * 60 * 60 * 1000;
/** How often the scheduler retries the wake of a held run. */
export const ROUTINE_DISPATCH_HOLD_RETRY_MS = 60 * 1000;
/** A retry claim older than this is treated as abandoned (a crashed process). */
const HOLD_CLAIM_STALE_MS = 5 * 60 * 1000;
/** A pending post-commit wakeup claim older than this is recovered by the scheduler. */
export const ROUTINE_DISPATCH_WAKEUP_CLAIM_STALE_MS = 60 * 1000;
const HOLD_KEY = "dispatchHold";
const WAKEUP_KEY = "dispatchWakeup";
const FAILURE_FINGERPRINT_PREFIX = "dispatch_failed:";

export interface RoutineDispatchHold {
  cause: RoutineDispatchHoldCause;
  refusal: string;
  since: string;
  deadline: string;
  lastAttemptAt?: string;
  claimedAt?: string | null;
  resolvedAt?: string;
  outcome?: "dispatched" | "superseded" | "wake_saved" | "expired";
}

/**
 * APP-3841: wakeup intent persisted atomically inside the routine dispatch
 * transaction and consumed after commit, so a transaction rollback never leaves
 * an accepted durable heartbeat wakeup behind.
 */
export interface RoutineDispatchWakeupIntent {
  issueId: string;
  mutation: "create" | "coalesce";
  responsibleUserId?: string | null;
  requestedByActorType?: "user" | "agent" | "system";
  requestedByActorId?: string | null;
  requestedByActorCompanyId?: string;
  source: RoutineRunSource;
  triggeredAt: string;
  nextRunAt?: string | null;
  claimedAt: string;
  hadTriggerPayload: boolean;
  previousLastEnqueuedAt?: string | null;
  triggerId?: string | null;
}

/** How dispatch handles a refused assignment wake. */
export type RoutineDispatchRefusal =
  | { kind: "wake_saved"; refusal: string; details: unknown }
  | { kind: "held"; hold: RoutineDispatchHold; details: unknown };

type TouchRoutine = (input: {
  routineId: string;
  triggerId?: string | null;
  triggeredAt: Date;
  status: string;
  issueId?: string | null;
  nextRunAt?: Date | null;
}, executor: Db) => Promise<void>;

const isAutomatic = (source: RoutineRunSource) => source === "schedule" || source === "webhook";

const openHoldSql = sql`${routineRuns.triggerPayload} -> ${HOLD_KEY} is not null
  and ${routineRuns.triggerPayload} -> ${HOLD_KEY} ->> 'resolvedAt' is null`;
const holdTimeSql = (field: "deadline" | "lastAttemptAt" | "since" | "claimedAt") =>
  sql`(${routineRuns.triggerPayload} -> ${HOLD_KEY} ->> ${field})::timestamptz`;

const openPendingWakeupSql = sql`${routineRuns.triggerPayload} -> ${WAKEUP_KEY} is not null`;
const pendingWakeupTimeSql = (field: "claimedAt" | "triggeredAt") =>
  sql`(${routineRuns.triggerPayload} -> ${WAKEUP_KEY} ->> ${field})::timestamptz`;
const stripPendingWakeupPayloadSql = sql<Record<string, unknown> | null>`
  case
    when (${routineRuns.triggerPayload} -> ${WAKEUP_KEY} ->> 'hadTriggerPayload') = 'false'
      and (${routineRuns.triggerPayload} - ${WAKEUP_KEY}) = '{}'::jsonb
    then null
    else ${routineRuns.triggerPayload} - ${WAKEUP_KEY}
  end
`;

function readHold(payload: unknown): RoutineDispatchHold | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const hold = (payload as Record<string, unknown>)[HOLD_KEY];
  return hold && typeof hold === "object" && !Array.isArray(hold) ? hold as RoutineDispatchHold : null;
}

function readPendingWakeup(payload: unknown): RoutineDispatchWakeupIntent | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const intent = (payload as Record<string, unknown>)[WAKEUP_KEY];
  return intent && typeof intent === "object" && !Array.isArray(intent)
    ? intent as RoutineDispatchWakeupIntent
    : null;
}

function withHold(payload: unknown, hold: RoutineDispatchHold): Record<string, unknown> {
  const base = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  return { ...base, [HOLD_KEY]: hold };
}

export function withPendingDispatchWakeup(
  payload: unknown,
  intent: Omit<RoutineDispatchWakeupIntent, "hadTriggerPayload">,
): { triggerPayload: Record<string, unknown>; intent: RoutineDispatchWakeupIntent } {
  const hadTriggerPayload = Boolean(payload && typeof payload === "object" && !Array.isArray(payload));
  const base = hadTriggerPayload ? (payload as Record<string, unknown>) : {};
  const fullIntent: RoutineDispatchWakeupIntent = { ...intent, hadTriggerPayload };
  return {
    triggerPayload: { ...base, [WAKEUP_KEY]: fullIntent },
    intent: fullIntent,
  };
}

function stripPendingDispatchWakeup(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const intent = readPendingWakeup(record);
  const { [WAKEUP_KEY]: _removed, ...rest } = record;
  if (intent?.hadTriggerPayload === false && Object.keys(rest).length === 0) return null;
  return rest;
}

/** True when a committed routine run holds an unconsumed post-commit wakeup intent for the issue. */
export function hasPendingRoutineDispatchWakeupSql(
  companyIdCol: SQLWrapper,
  issueIdCol: SQLWrapper,
  statuses: readonly ("issue_created" | "coalesced")[] = ["issue_created", "coalesced"],
) {
  return sql`exists (
    select 1 from ${routineRuns} rr
    where rr.company_id = ${companyIdCol}
      and rr.linked_issue_id = ${issueIdCol}
      and rr.status in (${sql.join(statuses.map((s) => sql`${s}`), sql`, `)})
      and rr.trigger_payload -> ${WAKEUP_KEY} is not null
  )`;
}

/**
 * Classify a refused assignment wake. Returns null when the run should fail as
 * before. A saved refusal keeps the issue for any source (the saved wake names
 * it); a temporary hold is retried only for automatic runs, which have no
 * caller to report the refusal to.
 */
export function classifyRoutineDispatchRefusal(error: unknown, input: {
  source: RoutineRunSource;
  triggeredAt: Date;
  nextRunAt?: Date | null;
}): RoutineDispatchRefusal | null {
  if (!(error instanceof HttpError)) return null;
  if (error instanceof PersistedExecutionWaitRefusal) {
    return { kind: "wake_saved", refusal: error.message, details: error.details ?? null };
  }
  const cause = issueMonitorAgentHoldCause(error);
  if (!cause || !isAutomatic(input.source)) return null;
  const cap = input.triggeredAt.getTime() + ROUTINE_DISPATCH_HOLD_MAX_MS;
  const deadline = input.nextRunAt ? Math.min(cap, input.nextRunAt.getTime()) : cap;
  return {
    kind: "held",
    details: error.details ?? null,
    hold: {
      cause,
      refusal: error.message,
      since: input.triggeredAt.toISOString(),
      deadline: new Date(deadline).toISOString(),
      lastAttemptAt: input.triggeredAt.toISOString(),
    },
  };
}

/** The run patch that keeps a refused run's issue. */
export function heldRunPatch(refusal: RoutineDispatchRefusal, run: RoutineRunRow, issueId: string) {
  return {
    status: "issue_created",
    linkedIssueId: issueId,
    ...(refusal.kind === "held" ? { triggerPayload: withHold(run.triggerPayload, refusal.hold) } : {}),
  } satisfies Partial<typeof routineRuns.$inferInsert>;
}

/** After dispatch commits: log a kept run, or surface a failed automatic run. */
export async function reportRoutineDispatchOutcome(db: Db, input: {
  routine: RoutineRow;
  run: RoutineRunRow;
  assigneeAgentId: string;
  refusal: RoutineDispatchRefusal | null;
  failureDetails: unknown;
}) {
  const { routine, run, refusal } = input;
  if (refusal) {
    logger.info({
      event: "routine.run_deferred",
      companyId: routine.companyId,
      routineId: routine.id,
      routineRunId: run.id,
      issueId: run.linkedIssueId,
      assigneeAgentId: input.assigneeAgentId,
      source: run.source,
      refusal: refusal.kind === "held" ? refusal.hold.refusal : refusal.refusal,
      cause: refusal.kind === "held" ? refusal.hold.cause : "agent_paused",
      deadline: refusal.kind === "held" ? refusal.hold.deadline : null,
      details: refusal.details,
    }, "routine run kept until its assignee can run");
    return;
  }
  if (run.status === "failed" && isAutomatic(run.source)) {
    await surfaceRoutineDispatchFailure(db, routine, run, input.failureDetails);
  }
}

/**
 * A scheduled firing whose assignee cannot be assigned at all. Record it as a
 * failed run and surface it, instead of aborting the scheduler tick with no
 * trace of the firing.
 */
export async function recordUndispatchableScheduledRun(db: Db, input: {
  routine: RoutineRow;
  trigger: RoutineTriggerRow;
  error: HttpError;
  nextRunAt?: Date | null;
  touch: TouchRoutine;
}) {
  const triggeredAt = new Date();
  const run = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await tx.execute(
      sql`select id from ${routines} where ${routines.id} = ${input.routine.id} and ${routines.companyId} = ${input.routine.companyId} for update`,
    );
    const [created] = await txDb.insert(routineRuns).values({
      companyId: input.routine.companyId,
      routineId: input.routine.id,
      triggerId: input.trigger.id,
      source: "schedule",
      status: "failed",
      triggeredAt,
      failureReason: input.error.message,
      completedAt: triggeredAt,
      routineRevisionId: input.routine.latestRevisionId,
      responsibleUserId: input.routine.responsibleUserId ?? null,
    }).returning();
    await input.touch({
      routineId: input.routine.id,
      triggerId: input.trigger.id,
      triggeredAt,
      status: "failed",
      nextRunAt: input.nextRunAt,
    }, txDb);
    return created!;
  });
  await surfaceRoutineDispatchFailure(db, input.routine, run, input.error.details ?? null);
  return run;
}

/**
 * Make an automatic run that could not be dispatched visible to the routine's
 * responsible user: one open issue per routine and refusal cause. A repeat of
 * the same cause adds a comment to that issue. Never throws: the run is
 * already recorded as failed.
 */
export async function surfaceRoutineDispatchFailure(db: Db, routine: RoutineRow, run: RoutineRunRow, details: unknown) {
  const failureReason = run.failureReason ?? "Routine run could not be dispatched";
  const detailReason = details && typeof details === "object" && !Array.isArray(details)
    ? (details as Record<string, unknown>).reason
    : undefined;
  const cause = typeof detailReason === "string" && detailReason.trim()
    ? detailReason.trim()
    : failureReason.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80) || "unknown";
  const fingerprint = `${FAILURE_FINGERPRINT_PREFIX}${cause}`;
  logger.warn({
    event: "routine.run_dispatch_failed",
    companyId: routine.companyId,
    routineId: routine.id,
    routineRunId: run.id,
    source: run.source,
    assigneeAgentId: routine.assigneeAgentId,
    cause,
    failureReason,
  }, "routine run could not be dispatched");
  const runLine = `- Run \`${run.id}\` (${run.source}, ${run.triggeredAt.toISOString()}): ${failureReason}`;
  try {
    const outcome = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      // Serialize with other dispatches of this routine so one cause gets one issue.
      await tx.execute(
        sql`select id from ${routines} where ${routines.id} = ${routine.id} and ${routines.companyId} = ${routine.companyId} for update`,
      );
      const existing = await txDb
        .select({ id: issues.id })
        .from(issues)
        .where(and(
          eq(issues.companyId, routine.companyId),
          eq(issues.originKind, ROUTINE_DISPATCH_FAILURE_ORIGIN_KIND),
          eq(issues.originId, routine.id),
          eq(issues.originFingerprint, fingerprint),
          notInArray(issues.status, ["done", "cancelled"]),
          isNull(issues.hiddenAt),
        ))
        .orderBy(desc(issues.createdAt))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (existing) {
        await issueService(txDb).addComment(
          existing.id,
          `Another run of this routine could not be dispatched for the same reason.\n\n${runLine}`,
          {},
          { authorType: "system" },
          tx,
        );
        return { issueId: existing.id, created: false };
      }
      const responsibleUserId = run.responsibleUserId ?? routine.responsibleUserId ?? null;
      const created = await issueService(txDb).create(routine.companyId, {
        projectId: routine.projectId,
        title: `Routine "${routine.title}" could not dispatch a run`,
        description: [
          `Paperclip could not start routine \`${routine.id}\` ("${routine.title}"), so this firing did no work.`,
          "",
          `- Assignee agent: \`${routine.assigneeAgentId ?? "none"}\``,
          `- Cause: \`${cause}\``,
          "",
          "Runs:",
          runLine,
          "",
          "Make the assignee able to run (or reassign the routine), then close this issue. " +
            "Further runs that fail for the same reason are added here as comments.",
        ].join("\n"),
        status: "todo",
        priority: routine.priority,
        ...(responsibleUserId ? { assigneeUserId: responsibleUserId, responsibleUserId, trustExplicitResponsibleUserId: true } : {}),
        originKind: ROUTINE_DISPATCH_FAILURE_ORIGIN_KIND,
        originId: routine.id,
        originRunId: run.id,
        originFingerprint: fingerprint,
      });
      return { issueId: created.id, created: true };
    });
    logger.info({
      event: "routine.run_dispatch_failure_surfaced",
      companyId: routine.companyId,
      routineId: routine.id,
      routineRunId: run.id,
      issueId: outcome.issueId,
      created: outcome.created,
      cause,
    }, "routine dispatch failure surfaced to its owner");
  } catch (err) {
    logger.error({ err, event: "routine.run_dispatch_failure_surface_failed", routineId: routine.id, routineRunId: run.id },
      "failed to surface routine dispatch failure");
  }
}

/** Earliest time a held run or stale pending wakeup intent is due for retry, or null when none exists. */
export async function nextHeldRoutineRunRetryAt(db: Db): Promise<number | null> {
  const [holdRow] = await db
    .select({
      at: sql<string | null>`min(least(
        coalesce(${holdTimeSql("lastAttemptAt")}, ${holdTimeSql("since")}) + ${`${ROUTINE_DISPATCH_HOLD_RETRY_MS} milliseconds`}::interval,
        ${holdTimeSql("deadline")}))`,
    })
    .from(routineRuns)
    .where(and(eq(routineRuns.status, "issue_created"), openHoldSql));
  const [pendingRow] = await db
    .select({
      at: sql<string | null>`min(
        coalesce(${pendingWakeupTimeSql("claimedAt")}, ${routineRuns.triggeredAt})
          + ${`${ROUTINE_DISPATCH_WAKEUP_CLAIM_STALE_MS} milliseconds`}::interval)`,
    })
    .from(routineRuns)
    .where(and(inArray(routineRuns.status, ["issue_created", "coalesced"]), openPendingWakeupSql));
  const holdAt = holdRow?.at ? new Date(holdRow.at).getTime() : null;
  const pendingAt = pendingRow?.at ? new Date(pendingRow.at).getTime() : null;
  if (holdAt === null) return pendingAt;
  if (pendingAt === null) return holdAt;
  return Math.min(holdAt, pendingAt);
}

function resolveHoldPayload(run: { triggerPayload: unknown }, hold: RoutineDispatchHold, outcome: NonNullable<RoutineDispatchHold["outcome"]>, now: Date) {
  return withHold(run.triggerPayload, { ...hold, claimedAt: null, lastAttemptAt: now.toISOString(), resolvedAt: now.toISOString(), outcome });
}

async function issueHasExecutionPath(db: Db, companyId: string, issueId: string) {
  const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId),
    or(
      eq(heartbeatRuns.issueId, issueId),
      sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
    ),
  )).limit(1);
  if (run) return true;
  const [wake] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId),
    inArray(agentWakeupRequests.status, ["queued", "claimed", "deferred_issue_execution"]),
    sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
  )).limit(1);
  return Boolean(wake);
}

async function issueHasLiveExecutionPath(db: Db, companyId: string, issueId: string) {
  const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId),
    inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
    or(
      eq(heartbeatRuns.issueId, issueId),
      sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
    ),
  )).limit(1);
  if (run) return true;
  const [wake] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId),
    inArray(agentWakeupRequests.status, ["queued", "claimed", "deferred_issue_execution"]),
    sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`,
  )).limit(1);
  return Boolean(wake);
}

async function clearPendingDispatchWakeup(db: Db, run: RoutineRunRow, now: Date): Promise<RoutineRunRow> {
  try {
    const [updated] = await db
      .update(routineRuns)
      .set({
        triggerPayload: stripPendingWakeupPayloadSql,
        updatedAt: now,
      })
      .where(and(eq(routineRuns.id, run.id), openPendingWakeupSql))
      .returning();
    if (updated) return updated;
  } catch (err) {
    logger.warn({ err, routineId: run.routineId, routineRunId: run.id },
      "failed to clear routine dispatch wakeup intent; scheduler will reconcile");
  }
  return { ...run, triggerPayload: stripPendingDispatchWakeup(run.triggerPayload) };
}

/**
 * APP-3841: consume a wakeup intent that was persisted atomically inside the
 * routine dispatch transaction. Called immediately after commit by
 * `dispatchRoutineRun`, and on crash recovery by `retryHeldRoutineRuns`.
 */
export async function consumeRoutineDispatchWakeup(db: Db, input: {
  run: RoutineRunRow;
  intent: RoutineDispatchWakeupIntent;
  heartbeat: IssueAssignmentWakeupDeps;
  retryTransientErrors?: boolean;
  now?: Date;
}): Promise<{
  run: RoutineRunRow;
  refusal: RoutineDispatchRefusal | null;
  failureDetails: unknown;
  outcome: "dispatched" | "wake_saved" | "held" | "failed" | "superseded" | "retry_later";
}> {
  const now = input.now ?? new Date();
  const { run, intent } = input;
  const [issue] = await db.select().from(issues).where(eq(issues.id, intent.issueId));
  const alreadyHasPath = issue
    ? (intent.mutation === "coalesce"
      ? await issueHasLiveExecutionPath(db, issue.companyId, issue.id)
      : await issueHasExecutionPath(db, issue.companyId, issue.id))
    : false;
  if (!issue || issue.status !== "todo" || !issue.assigneeAgentId || issue.hiddenAt || alreadyHasPath) {
    const cleared = await clearPendingDispatchWakeup(db, run, now);
    return { run: cleared, refusal: null, failureDetails: null, outcome: "superseded" };
  }

  let wakeError: unknown;
  try {
    await queueIssueAssignmentWakeup({
      heartbeat: input.heartbeat,
      issue,
      reason: "issue_assigned",
      mutation: intent.mutation,
      contextSource: "routine.dispatch",
      responsibleUserId: intent.responsibleUserId ?? null,
      requestedByActorType: intent.requestedByActorType,
      requestedByActorId: intent.requestedByActorId ?? null,
      requestedByActorCompanyId: intent.requestedByActorCompanyId,
      rethrowOnError: true,
    });
  } catch (error) {
    wakeError = error;
  }

  if (wakeError === undefined) {
    const cleared = await clearPendingDispatchWakeup(db, run, now);
    return { run: cleared, refusal: null, failureDetails: null, outcome: "dispatched" };
  }

  const triggeredAt = new Date(intent.triggeredAt);
  const nextRunAt = intent.nextRunAt ? new Date(intent.nextRunAt) : null;
  const refusal = classifyRoutineDispatchRefusal(wakeError, {
    source: intent.source,
    triggeredAt,
    nextRunAt,
  });

  if (intent.mutation === "coalesce") {
    if (refusal) {
      const cleared = await clearPendingDispatchWakeup(db, run, now);
      return { run: cleared, refusal: null, failureDetails: null, outcome: "wake_saved" };
    }
    if (input.retryTransientErrors && !(wakeError instanceof HttpError)) {
      logger.warn({ err: wakeError, routineId: run.routineId, routineRunId: run.id, issueId: issue.id },
        "routine coalesce wakeup intent retry errored; retrying after claim expires");
      return { run, refusal: null, failureDetails: null, outcome: "retry_later" };
    }
    const failureReason = wakeError instanceof Error ? wakeError.message : String(wakeError);
    const failureDetails = wakeError instanceof HttpError ? wakeError.details ?? null : null;
    const failed = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      await tx.execute(
        sql`select id from ${routines} where ${routines.id} = ${run.routineId} and ${routines.companyId} = ${run.companyId} for update`,
      );
      const [updated] = await txDb
        .update(routineRuns)
        .set({
          status: "failed",
          linkedIssueId: null,
          coalescedIntoRunId: null,
          failureReason,
          completedAt: now,
          triggerPayload: stripPendingWakeupPayloadSql,
          updatedAt: now,
        })
        .where(eq(routineRuns.id, run.id))
        .returning();
      await txDb
        .update(routines)
        .set({
          lastEnqueuedAt: intent.previousLastEnqueuedAt ? new Date(intent.previousLastEnqueuedAt) : null,
          updatedAt: now,
        })
        .where(and(eq(routines.id, run.routineId), eq(routines.lastEnqueuedAt, triggeredAt)));
      if (intent.triggerId) {
        await txDb
          .update(routineTriggers)
          .set({ lastResult: "Execution failed", updatedAt: now })
          .where(and(eq(routineTriggers.id, intent.triggerId), eq(routineTriggers.lastFiredAt, triggeredAt)));
      }
      return updated ?? run;
    });
    return { run: failed, refusal: null, failureDetails, outcome: "failed" };
  }

  // mutation === "create"
  if (refusal?.kind === "wake_saved") {
    const cleared = await clearPendingDispatchWakeup(db, run, now);
    return { run: cleared, refusal, failureDetails: null, outcome: "wake_saved" };
  }

  if (refusal?.kind === "held") {
    const hold: RoutineDispatchHold = { ...refusal.hold, lastAttemptAt: now.toISOString() };
    const recordedRefusal: RoutineDispatchRefusal = { ...refusal, hold };
    try {
      const updated = await db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await notifyDeliveryWork(txDb, DELIVERY_QUEUES.routineSchedules);
        const [row] = await txDb
          .update(routineRuns)
          .set({
            triggerPayload: sql`coalesce(${routineRuns.triggerPayload} - ${WAKEUP_KEY}, '{}'::jsonb) || jsonb_build_object(${HOLD_KEY}::text, ${JSON.stringify(hold)}::jsonb)`,
            updatedAt: now,
          })
          .where(and(eq(routineRuns.id, run.id), openPendingWakeupSql))
          .returning();
        return row ?? null;
      });
      return {
        run: updated ?? { ...run, triggerPayload: withHold(stripPendingDispatchWakeup(run.triggerPayload), hold) },
        refusal: recordedRefusal,
        failureDetails: null,
        outcome: "held",
      };
    } catch (err) {
      logger.warn({ err, routineId: run.routineId, routineRunId: run.id },
        "failed to transition routine dispatch wakeup intent to hold; scheduler will retry");
      return { run, refusal: recordedRefusal, failureDetails: null, outcome: "held" };
    }
  }

  if (input.retryTransientErrors && !(wakeError instanceof HttpError)) {
    logger.warn({ err: wakeError, routineId: run.routineId, routineRunId: run.id, issueId: issue.id },
      "routine dispatch wakeup intent retry errored; retrying after claim expires");
    return { run, refusal: null, failureDetails: null, outcome: "retry_later" };
  }

  const failureReason = wakeError instanceof Error ? wakeError.message : String(wakeError);
  const failureDetails = wakeError instanceof HttpError ? wakeError.details ?? null : null;
  const settled = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await tx.execute(
      sql`select id from ${routines} where ${routines.id} = ${run.routineId} and ${routines.companyId} = ${run.companyId} for update`,
    );
    // Never remove an issue that already has an execution path.
    if (await issueHasExecutionPath(txDb, issue.companyId, issue.id)) {
      const [kept] = await txDb
        .update(routineRuns)
        .set({ triggerPayload: stripPendingWakeupPayloadSql, updatedAt: now })
        .where(and(eq(routineRuns.id, run.id), openPendingWakeupSql))
        .returning();
      return { kept: true as const, run: kept ?? { ...run, triggerPayload: stripPendingDispatchWakeup(run.triggerPayload) } };
    }
    await notifyApprovalWork(txDb, issue.companyId);
    await notifyDecisionTargetIssueRemoval(txDb, issue.id);
    await notifyStatusCardIssueChange(txDb, issue.companyId);
    await txDb.delete(issues).where(and(eq(issues.id, issue.id), eq(issues.status, "todo")));
    const [failed] = await txDb
      .update(routineRuns)
      .set({
        status: "failed",
        linkedIssueId: null,
        failureReason,
        completedAt: now,
        triggerPayload: stripPendingWakeupPayloadSql,
        updatedAt: now,
      })
      .where(eq(routineRuns.id, run.id))
      .returning();
    await txDb
      .update(routines)
      .set({
        lastEnqueuedAt: intent.previousLastEnqueuedAt ? new Date(intent.previousLastEnqueuedAt) : null,
        updatedAt: now,
      })
      .where(and(eq(routines.id, run.routineId), eq(routines.lastEnqueuedAt, triggeredAt)));
    if (intent.triggerId) {
      await txDb
        .update(routineTriggers)
        .set({ lastResult: "Execution failed", updatedAt: now })
        .where(and(eq(routineTriggers.id, intent.triggerId), eq(routineTriggers.lastFiredAt, triggeredAt)));
    }
    return { kept: false as const, run: failed ?? run };
  });
  if (settled.kept) {
    return { run: settled.run, refusal: null, failureDetails: null, outcome: "superseded" };
  }
  return { run: settled.run, refusal: null, failureDetails, outcome: "failed" };
}

async function retryPendingWakeupRun(db: Db, runId: string, heartbeat: IssueAssignmentWakeupDeps, now: Date) {
  const [claimed] = await db
    .update(routineRuns)
    .set({
      triggerPayload: sql`jsonb_set(${routineRuns.triggerPayload}, ${`{${WAKEUP_KEY},claimedAt}`}::text[], to_jsonb(${now.toISOString()}::text))`,
      updatedAt: now,
    })
    .where(and(
      eq(routineRuns.id, runId),
      inArray(routineRuns.status, ["issue_created", "coalesced"]),
      openPendingWakeupSql,
      sql`coalesce(${pendingWakeupTimeSql("claimedAt")}, ${routineRuns.triggeredAt})
        <= ${now.toISOString()}::timestamptz - ${`${ROUTINE_DISPATCH_WAKEUP_CLAIM_STALE_MS} milliseconds`}::interval`,
    ))
    .returning();
  if (!claimed) return null;
  const intent = readPendingWakeup(claimed.triggerPayload);
  if (!intent) return null;
  const consumed = await consumeRoutineDispatchWakeup(db, {
    run: claimed,
    intent,
    heartbeat,
    retryTransientErrors: true,
    now,
  });
  if (consumed.outcome === "failed" || consumed.outcome === "held" || consumed.outcome === "wake_saved") {
    const [routine] = await db.select().from(routines).where(eq(routines.id, claimed.routineId));
    if (routine) {
      try {
        await reportRoutineDispatchOutcome(db, {
          routine,
          run: consumed.run,
          assigneeAgentId: routine.assigneeAgentId ?? "",
          refusal: consumed.refusal,
          failureDetails: consumed.failureDetails,
        });
      } catch (err) {
        logger.warn({ err, routineId: routine.id, runId: claimed.id },
          "failed to report recovered routine dispatch outcome");
      }
    }
  }
  if (consumed.outcome === "dispatched") return "dispatched" as const;
  if (consumed.outcome === "held" || consumed.outcome === "retry_later") return "waiting" as const;
  if (consumed.outcome === "failed") return "expired" as const;
  return "superseded" as const;
}

/**
 * Retry any stale post-commit dispatch wakeup intents (e.g. after a crash
 * between dispatch commit and wakeup) and then retry held routine runs that are
 * due. A run whose hold lifted is dispatched once; a run whose window ended
 * fails, its issue is removed (as dispatch does for any refused run) and the
 * failure is surfaced. Called from the routine scheduler tick, before due
 * triggers fire, so an expired run never coalesces the next firing into its
 * issue.
 */
export async function retryHeldRoutineRuns(db: Db, input: {
  heartbeat: IssueAssignmentWakeupDeps;
  now?: Date;
  canContinue?: () => boolean;
}) {
  const now = input.now ?? new Date();
  const result = { dispatched: 0, waiting: 0, expired: 0, superseded: 0 };
  const duePendingWakeups = await db
    .select({ id: routineRuns.id })
    .from(routineRuns)
    .where(and(
      inArray(routineRuns.status, ["issue_created", "coalesced"]),
      openPendingWakeupSql,
      sql`coalesce(${pendingWakeupTimeSql("claimedAt")}, ${routineRuns.triggeredAt})
        <= ${now.toISOString()}::timestamptz - ${`${ROUTINE_DISPATCH_WAKEUP_CLAIM_STALE_MS} milliseconds`}::interval`,
    ))
    .orderBy(asc(routineRuns.createdAt))
    .limit(50);
  for (const { id } of duePendingWakeups) {
    if (input.canContinue && !input.canContinue()) break;
    try {
      const outcome = await retryPendingWakeupRun(db, id, input.heartbeat, now);
      if (outcome) result[outcome] += 1;
    } catch (err) {
      logger.error({ err, event: "routine.run_wakeup_intent_retry_failed", routineRunId: id },
        "failed to retry a pending routine dispatch wakeup intent");
    }
  }
  const due = await db
    .select({ id: routineRuns.id })
    .from(routineRuns)
    .where(and(
      eq(routineRuns.status, "issue_created"),
      openHoldSql,
      sql`(coalesce(${holdTimeSql("lastAttemptAt")}, ${holdTimeSql("since")})
          <= ${now.toISOString()}::timestamptz - ${`${ROUTINE_DISPATCH_HOLD_RETRY_MS} milliseconds`}::interval
        or ${holdTimeSql("deadline")} <= ${now.toISOString()}::timestamptz)`,
    ))
    .orderBy(asc(routineRuns.createdAt))
    .limit(50);
  for (const { id } of due) {
    if (input.canContinue && !input.canContinue()) break;
    try {
      const outcome = await retryHeldRun(db, id, input.heartbeat, now);
      if (outcome) result[outcome] += 1;
    } catch (err) {
      // One run's failure must not stop the others or the scheduler tick; its claim goes stale and it is retried.
      logger.error({ err, event: "routine.run_hold_retry_failed", routineRunId: id }, "failed to retry a held routine run");
    }
  }
  return result;
}

async function retryHeldRun(db: Db, runId: string, heartbeat: IssueAssignmentWakeupDeps, now: Date) {
  // Claim without holding a lock across the wake: the wake path can sync this
  // run's status from its issue.
  const [claimed] = await db.update(routineRuns).set({
    triggerPayload: sql`jsonb_set(${routineRuns.triggerPayload}, ${`{${HOLD_KEY},claimedAt}`}::text[], to_jsonb(${now.toISOString()}::text))`,
    updatedAt: now,
  }).where(and(
    eq(routineRuns.id, runId),
    eq(routineRuns.status, "issue_created"),
    openHoldSql,
    sql`coalesce(${holdTimeSql("claimedAt")}, 'epoch'::timestamptz)
      < ${now.toISOString()}::timestamptz - ${`${HOLD_CLAIM_STALE_MS} milliseconds`}::interval`,
  )).returning();
  if (!claimed) return null;
  const hold = readHold(claimed.triggerPayload)!;
  const issue = claimed.linkedIssueId
    ? await db.select().from(issues).where(eq(issues.id, claimed.linkedIssueId)).then((rows) => rows[0] ?? null)
    : null;
  const log = { companyId: claimed.companyId, routineId: claimed.routineId, routineRunId: claimed.id,
    issueId: claimed.linkedIssueId, assigneeAgentId: issue?.assigneeAgentId ?? null, cause: hold.cause };
  /**
   * Record the hold's state. Best effort: a failed write leaves the claim in
   * place, and once it goes stale the next retry finds the issue's execution
   * path (or the hold still open) and settles it. A failed write is never a
   * dispatch refusal, so it must not reach the failure cleanup below.
   */
  const record = async (payload: Record<string, unknown>) => {
    try {
      await db.update(routineRuns).set({ triggerPayload: payload, updatedAt: now }).where(eq(routineRuns.id, claimed.id));
    } catch (err) {
      logger.error({ err, event: "routine.run_hold_update_failed", ...log }, "failed to record a routine run hold; it is retried when its claim goes stale");
    }
  };
  const resolve = (outcome: NonNullable<RoutineDispatchHold["outcome"]>) =>
    record(resolveHoldPayload(claimed, hold, outcome, now));

  // Someone else moved the work on (a comment wake, a reassignment, a close).
  if (!issue || issue.status !== "todo" || !issue.assigneeAgentId || issue.hiddenAt ||
      await issueHasExecutionPath(db, issue.companyId, issue.id)) {
    await resolve("superseded");
    return "superseded" as const;
  }

  let refusal: unknown;
  try {
    await queueIssueAssignmentWakeup({
      heartbeat,
      issue,
      reason: "issue_assigned",
      mutation: "create",
      contextSource: "routine.dispatch",
      requestedByActorType: "system",
      rethrowOnError: true,
    });
  } catch (error) {
    refusal = error;
  }
  if (refusal === undefined) {
    // The wake is queued; from here on the issue must survive whatever happens to the hold record.
    await resolve("dispatched");
    logger.info({ event: "routine.run_resumed", ...log }, "held routine run dispatched once its assignee could run");
    return "dispatched" as const;
  }
  if (refusal instanceof PersistedExecutionWaitRefusal) {
    // The agent was paused meanwhile; its pause wake intent now owns the issue.
    await resolve("wake_saved");
    return "superseded" as const;
  }

  // A refusal is an HttpError. Anything else (a database or network error) says
  // nothing about the assignee, so the run keeps waiting like a temporary hold.
  const stillHeld = refusal instanceof HttpError ? issueMonitorAgentHoldCause(refusal) : hold.cause;
  const message = refusal instanceof Error ? refusal.message : String(refusal);
  if (!(refusal instanceof HttpError)) {
    logger.warn({ err: refusal, event: "routine.run_hold_retry_errored", ...log }, "routine run hold retry failed; retrying");
  }
  if (stillHeld && now.getTime() < new Date(hold.deadline).getTime()) {
    await record(withHold(claimed.triggerPayload, {
      ...hold, cause: stillHeld, refusal: refusal instanceof HttpError ? message : hold.refusal,
      lastAttemptAt: now.toISOString(), claimedAt: null,
    }));
    return "waiting" as const;
  }

  const failureReason = stillHeld
    ? `Assignee could not run before the hold window ended (${hold.cause}): ${message}`
    : message;
  const failed = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    // Never remove an issue that has a way to run, whatever the refusal said.
    if (await issueHasExecutionPath(txDb, issue.companyId, issue.id)) return "has_execution_path" as const;
    await notifyApprovalWork(txDb, issue.companyId);
    await notifyDecisionTargetIssueRemoval(txDb, issue.id);
    await notifyStatusCardIssueChange(txDb, issue.companyId);
    await txDb.delete(issues).where(and(eq(issues.id, issue.id), eq(issues.status, "todo")));
    return finalizeRoutineRun(txDb, claimed.id, {
      status: "failed",
      failureReason,
      completedAt: now,
      triggerPayload: resolveHoldPayload(claimed, hold, "expired", now),
    });
  });
  if (failed === "has_execution_path") {
    await resolve("superseded");
    return "superseded" as const;
  }
  const [routine] = await db.select().from(routines).where(eq(routines.id, claimed.routineId));
  if (failed && routine) {
    await surfaceRoutineDispatchFailure(db, routine, failed,
      refusal instanceof HttpError ? refusal.details ?? null : null);
  }
  return "expired" as const;
}

/**
 * Recovery must leave an assigned issue alone while a routine hold or a pause
 * wake intent owns its next run; escalating it would fight that path.
 */
export async function assigneeHoldOwnsIssue(db: Db, input: {
  companyId: string;
  issueId: string;
  agentId: string;
  agentPaused: boolean;
}) {
  if (input.agentPaused) {
    const [intent] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, input.companyId),
      eq(agentWakeupRequests.agentId, input.agentId),
      eq(agentWakeupRequests.status, "deferred_issue_execution"),
      isNull(agentWakeupRequests.runId),
      sql`${agentWakeupRequests.payload} ->> 'issueId' = ${input.issueId}`,
      pauseWakeIntentSql,
    )).limit(1);
    if (intent) return true;
  }
  const [held] = await db.select({ id: routineRuns.id }).from(routineRuns).where(and(
    eq(routineRuns.companyId, input.companyId),
    eq(routineRuns.linkedIssueId, input.issueId),
    inArray(routineRuns.status, ["issue_created", "coalesced"]),
    sql`(${openHoldSql} or ${openPendingWakeupSql})`,
  )).limit(1);
  return Boolean(held);
}
