/**
 * Wake the owner of a stranded terminal blocker before the board hears about it
 * (APP-761, `issue_terminal_blocker_stranded`).
 *
 * Overnight 2026-11-27/28, 17 blocker_attention cards reached the board. Every
 * terminal blocker was `in_review` or `todo` on an idle, unpaused agent with no
 * run; each owner just needed a wake. The per-blocked-issue dependency sweep
 * (reconcileResolvedDependencyWakeBackstop) calls this for the issue it visits:
 * it finds that issue's terminal blocker the same way the Inbox does, and wakes
 * the blocker's agent when the shared gate in attention-source-eligibility.ts
 * says a wake is due. The gate keeps the board card back until a human is
 * needed or the attempts are used up.
 *
 * Bounded and debounced: at most `maxAttempts` wakes per stall fingerprint, one
 * idempotency key per terminal blocker + fingerprint + attempt, so N blocked
 * issues behind one blocker cost one wake. Admission is atomic across sweeps,
 * workers and replicas: the queue re-checks the key under the blocker's issue
 * row lock (`issueStateGuard.oncePerIdempotencyKey`), so concurrent sweeps that
 * compute the same attempt cannot both deliver, and this pass holds no lock or
 * extra connection of its own. (No unique index: the fork carries no
 * migrations.) Blocked issues
 * the woken agent cannot read are redacted. State lives in wake rows, so a
 * restart rebuilds it. A pending wake registers its real deadline with the
 * sweep; an exhausted or human-owned blocker registers none.
 *
 * Once the owner's wakes are used up, or the owner cannot take a wake, the
 * owner's manager (`agents.reportsTo`) is woken once per stall fingerprint
 * instead of the board seeing a card (APP-2066). Only an owner with no
 * reachable manager leaves the card to the board.
 */
import { and, eq, gt, sql } from "drizzle-orm";
import { activityLog, agents, agentWakeupRequests, issueRelations, issues, type Db } from "@paperclipai/db";
import {
  ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON,
  type IssueTerminalBlockerStrandedWakeContext,
} from "@paperclipai/shared";
import { logActivity } from "../activity-log.js";
import { authorizationService } from "../authorization.js";
import {
  loadTerminalBlockerAutoWakeStates,
  loadTerminalBlockerRouting,
  TERMINAL_BLOCKER_AUTO_WAKE,
  terminalBlockerAutoWakeFingerprint,
  terminalBlockerAutoWakeKey,
  terminalBlockerIsStranded,
  type TerminalBlockerHumanReason,
} from "../attention-source-eligibility.js";
import { issueService } from "../issues.js";
import { logger } from "../../middleware/logger.js";

const ACTOR_ID = "issue-terminal-blocker-auto-wake";
const BLOCKED_ISSUE_SAMPLE = 5;
/**
 * While an auto-wake runs, the blocked tree reads as live and names no
 * terminal blocker, so the pass cannot see which blocker it waits on. Keep
 * re-checking while any auto-wake in the company is this recent (longest run
 * still counted as active, plus the backoff), so attempt 2 or exhaustion is
 * noticed without waiting for an unrelated event.
 */
const FOLLOW_UP_WINDOW_MS = TERMINAL_BLOCKER_AUTO_WAKE.activeStaleMs + TERMINAL_BLOCKER_AUTO_WAKE.backoffMs;

export type TerminalBlockerAutoWakeup = (agentId: string, input: {
  source: "automation";
  triggerDetail: "system";
  reason: string;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  requestedByActorType: "system";
  requestedByActorId: string;
  contextSnapshot: Record<string, unknown>;
  allowRunCoalescing: false;
  issueStateGuard: { statuses: string[]; assigneeAgentId: string; statusVersion: number; oncePerIdempotencyKey: true };
}) => Promise<unknown>;

export type TerminalBlockerAutoWakeResult = {
  terminalIssueId: string | null;
  woken: boolean;
  exhausted: boolean;
  /** The owner's manager was woken about the blocker (APP-2066). */
  escalated: boolean;
  failed: boolean;
  /** When the sweep must look at this blocked issue again; null when nothing is pending. */
  retryAt: number | null;
};

const sampleColumns = {
  id: issues.id, identifier: issues.identifier, title: issues.title, status: issues.status, projectId: issues.projectId,
  parentId: issues.parentId, assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId,
};
type SampledIssue = { id: string; identifier: string | null; title: string; status: string; projectId: string | null;
  parentId: string | null; assigneeAgentId: string | null; assigneeUserId: string | null };

/** What the woken agent may see of a blocked issue it cannot read: that it exists, nothing more. */
const REDACTED_BLOCKED_ISSUE_TITLE = "A task you cannot read";

async function blockedIssueSample(db: Db, companyId: string, terminalIssueId: string, parentId: string | null) {
  const open = sql`${issues.status} not in ('done', 'cancelled') and ${issues.hiddenAt} is null`;
  const blocked = await db.select({ ...sampleColumns, total: sql<number>`count(*) over()::int` }).from(issueRelations)
    .innerJoin(issues, and(eq(issues.id, issueRelations.relatedIssueId), eq(issues.companyId, issueRelations.companyId)))
    .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks"),
      eq(issueRelations.issueId, terminalIssueId), open))
    .orderBy(issues.id).limit(BLOCKED_ISSUE_SAMPLE);
  const sample: SampledIssue[] = blocked.map(({ total: _total, ...row }) => row);
  let count = blocked[0]?.total ?? 0;
  if (parentId) {
    const [parent] = await db.select(sampleColumns).from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, parentId), eq(issues.status, "blocked")));
    if (parent && !sample.some(row => row.id === parent.id)) { sample.unshift(parent); count += 1; }
  }
  return { sample: sample.slice(0, BLOCKED_ISSUE_SAMPLE), count };
}

/**
 * The sampled blocked issues as the woken agent may see them. A blocker can be
 * readable by an agent that cannot read the private work waiting on it, so
 * each entry is checked with issue:read under the wake's execution identity
 * (the agent, on behalf of the blocker's responsible user) and an unreadable
 * one keeps only its id, as blocker-stall-wakeups.ts does.
 */
async function readableBlockedIssues(db: Db, input: {
  companyId: string; agentId: string; onBehalfOfUserId: string | null; sample: SampledIssue[];
}) {
  const access = authorizationService(db);
  let withheld = 0;
  const entries = await Promise.all(input.sample.map(async (issue) => {
    const readable = (await access.decide({
      actor: { type: "agent", agentId: input.agentId, companyId: input.companyId, onBehalfOfUserId: input.onBehalfOfUserId },
      action: "issue:read",
      resource: { type: "issue", companyId: input.companyId, issueId: issue.id, projectId: issue.projectId,
        parentIssueId: issue.parentId, assigneeAgentId: issue.assigneeAgentId, assigneeUserId: issue.assigneeUserId,
        status: issue.status },
    })).allowed;
    if (!readable) withheld += 1;
    return readable ? { id: issue.id, identifier: issue.identifier, title: issue.title }
      : { id: issue.id, identifier: null, title: REDACTED_BLOCKED_ISSUE_TITLE };
  }));
  return { entries, withheld };
}

/**
 * Check the terminal blocker of one blocked issue and wake its owner if a wake
 * is due. Safe to call for every blocked issue on every pass.
 */
export async function wakeStrandedTerminalBlocker(db: Db, enqueueWakeup: TerminalBlockerAutoWakeup,
  input: { companyId: string; blockedIssueId: string; now?: number }): Promise<TerminalBlockerAutoWakeResult> {
  const now = input.now ?? Date.now();
  const result: TerminalBlockerAutoWakeResult = { terminalIssueId: null, woken: false, exhausted: false, escalated: false,
    failed: false, retryAt: null };
  const [blocked] = await db.select({ id: issues.id, companyId: issues.companyId, parentId: issues.parentId,
    identifier: issues.identifier, title: issues.title, status: issues.status, executionRunId: issues.executionRunId,
    assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId }).from(issues)
    .where(and(eq(issues.companyId, input.companyId), eq(issues.id, input.blockedIssueId), eq(issues.status, "blocked")));
  if (!blocked) return result;
  const attention = (await issueService(db).listBlockerAttention(input.companyId, [blocked])).get(blocked.id);
  if (!terminalBlockerIsStranded(attention)) {
    const [recent] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, input.companyId),
      eq(agentWakeupRequests.reason, ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON),
      gt(agentWakeupRequests.requestedAt, new Date(now - FOLLOW_UP_WINDOW_MS)))).limit(1);
    if (recent) result.retryAt = now + TERMINAL_BLOCKER_AUTO_WAKE.quietMs;
    return result;
  }
  const terminalIssueId = attention.terminalBlockerIssueId;
  if (!terminalIssueId || terminalIssueId === blocked.id) return result;
  result.terminalIssueId = terminalIssueId;

  const state = (await loadTerminalBlockerAutoWakeStates(db, input.companyId, [terminalIssueId], now)).get(terminalIssueId);
  if (!state) return result;
  if (state.kind === "human") {
    if (MANAGER_ESCALATION_REASONS.includes(state.reason)) {
      await wakeOwnerManager(db, enqueueWakeup, { companyId: input.companyId, terminalIssueId, blockedIssueId: blocked.id,
        cause: state.reason, attempts: 0, now }, result);
    }
    return result;
  }
  if (state.kind === "active") {
    // A run or wake is in flight. Look again after it could have ended.
    result.retryAt = now + TERMINAL_BLOCKER_AUTO_WAKE.quietMs;
    return result;
  }
  if (state.kind === "exhausted") {
    result.exhausted = true;
    await recordExhaustion(db, { companyId: input.companyId, terminalIssueId, agentId: state.agentId,
      fingerprint: state.fingerprint, attempts: state.attempts, blockedIssueId: blocked.id });
    await wakeOwnerManager(db, enqueueWakeup, { companyId: input.companyId, terminalIssueId, blockedIssueId: blocked.id,
      cause: "auto_wake_exhausted", attempts: state.attempts, now }, result);
    return result;
  }
  if (now < state.dueAt) { result.retryAt = state.dueAt; return result; }

  // Display and routing fields only. The wake's key and guard come from the
  // eligibility snapshot in `state`: a blocker that moved on after it was
  // judged stranded must not get that judgement's wake.
  const [terminal] = await db.select({ id: issues.id, identifier: issues.identifier, title: issues.title,
    parentId: issues.parentId, responsibleUserId: issues.responsibleUserId }).from(issues)
    .where(and(eq(issues.companyId, input.companyId), eq(issues.id, terminalIssueId)));
  if (!terminal) return result;
  const idempotencyKey = terminalBlockerAutoWakeKey(terminal.id, state.fingerprint, state.attempt);
  // Another blocked issue behind the same blocker may have sent this attempt already.
  const alreadySent = async () => (await db.select({ id: agentWakeupRequests.id })
    .from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, input.companyId),
      sql`${agentWakeupRequests.payload}->>'issueId' = ${terminal.id}`,
      // Not a guard-mismatch receipt under the same key: that attempt was dropped, not sent.
      eq(agentWakeupRequests.reason, ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON),
      eq(agentWakeupRequests.idempotencyKey, idempotencyKey))).limit(1)).length > 0;
  if (await alreadySent()) { result.retryAt = now + TERMINAL_BLOCKER_AUTO_WAKE.quietMs; return result; }

  const blockedIssues = await blockedIssueSample(db, input.companyId, terminal.id, terminal.parentId);
  const visible = await readableBlockedIssues(db, { companyId: input.companyId, agentId: state.agentId,
    onBehalfOfUserId: terminal.responsibleUserId, sample: blockedIssues.sample });
  const context: IssueTerminalBlockerStrandedWakeContext = {
    terminalIssueId: terminal.id,
    terminalIssueIdentifier: terminal.identifier,
    terminalIssueStatus: state.status,
    blockedIssues: visible.entries,
    blockedIssueCount: blockedIssues.count,
    attempt: state.attempt,
    maxAttempts: TERMINAL_BLOCKER_AUTO_WAKE.maxAttempts,
  };
  const log = { issueId: terminal.id, issueIdentifier: terminal.identifier, agentId: state.agentId, attempt: state.attempt,
    maxAttempts: TERMINAL_BLOCKER_AUTO_WAKE.maxAttempts, fingerprint: state.fingerprint, blockedIssueCount: blockedIssues.count,
    blockedIssuesWithheld: visible.withheld, companyId: input.companyId };
  try {
    // Admission happens inside the queue's own transaction, under the blocker's
    // issue row lock: a concurrent sweep that computed the same attempt waits
    // on that lock, then sees this attempt's row and gets null. This sweep
    // holds no lock or second connection across the enqueue, so it completes
    // on a one-connection pool.
    const wake = await enqueueWakeup(state.agentId, {
      source: "automation", triggerDetail: "system", reason: ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON,
      payload: { issueId: terminal.id, terminalBlockerStranded: context }, idempotencyKey,
      requestedByActorType: "system", requestedByActorId: ACTOR_ID,
      contextSnapshot: { issueId: terminal.id, taskId: terminal.id, wakeReason: ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON,
        source: "issue.terminal_blocker_stranded", terminalBlockerStranded: context },
      allowRunCoalescing: false,
      // A blocker that moved on since the eligibility snapshot (new status,
      // version or owner) drops the wake, and a second wake for this
      // attempt's key is never admitted.
      issueStateGuard: { statuses: [state.status], assigneeAgentId: state.agentId, statusVersion: state.statusVersion,
        oncePerIdempotencyKey: true },
    });
    if (!wake) {
      // Null is a deferral, a dropped guard, or a concurrent sweep that admitted
      // this attempt first. Either way the next pass looks again.
      if (await alreadySent()) logger.info({ event: "terminal_blocker_auto_wake_already_admitted", ...log },
        "auto-wake attempt for stranded terminal blocker already admitted");
      result.retryAt = now + TERMINAL_BLOCKER_AUTO_WAKE.quietMs;
      return result;
    }
    await logActivity(db, {
      companyId: input.companyId, actorType: "system", actorId: ACTOR_ID,
      action: "issue.terminal_blocker_auto_wake", entityType: "issue", entityId: terminal.id,
      agentId: state.agentId, issueId: terminal.id,
      details: { attempt: state.attempt, maxAttempts: TERMINAL_BLOCKER_AUTO_WAKE.maxAttempts, fingerprint: state.fingerprint,
        blockedIssueCount: blockedIssues.count, blockedIssuesWithheld: visible.withheld, visitedBlockedIssueId: blocked.id },
    });
    logger.info({ event: "terminal_blocker_auto_wake", ...log }, "auto-woke owner of stranded terminal blocker");
    result.woken = true;
    // Come back when the next attempt could be due, or to record exhaustion.
    result.retryAt = now + TERMINAL_BLOCKER_AUTO_WAKE.quietMs;
  } catch (err) {
    result.failed = true;
    logger.warn({ err, event: "terminal_blocker_auto_wake_failed", ...log }, "failed to auto-wake owner of stranded terminal blocker");
  }
  return result;
}

/** Record once per fingerprint that auto-wake gave up, so the board card's cause is on the blocker. */
async function recordExhaustion(db: Db, input: {
  companyId: string; terminalIssueId: string; agentId: string; fingerprint: string; attempts: number; blockedIssueId: string;
}) {
  const [recorded] = await db.select({ id: activityLog.id }).from(activityLog).where(and(
    eq(activityLog.companyId, input.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, input.terminalIssueId),
    eq(activityLog.action, "issue.terminal_blocker_auto_wake_exhausted"),
    sql`${activityLog.details}->>'fingerprint' = ${input.fingerprint}`)).limit(1);
  if (recorded) return;
  await logActivity(db, {
    companyId: input.companyId, actorType: "system", actorId: ACTOR_ID,
    action: "issue.terminal_blocker_auto_wake_exhausted", entityType: "issue", entityId: input.terminalIssueId,
    agentId: input.agentId, issueId: input.terminalIssueId,
    details: { attempts: input.attempts, maxAttempts: TERMINAL_BLOCKER_AUTO_WAKE.maxAttempts, fingerprint: input.fingerprint,
      visitedBlockedIssueId: input.blockedIssueId },
  });
  logger.warn({ event: "terminal_blocker_auto_wake_exhausted", companyId: input.companyId, issueId: input.terminalIssueId,
    agentId: input.agentId, attempts: input.attempts, fingerprint: input.fingerprint },
  "auto-wake of stranded terminal blocker exhausted; escalating to the owner's manager or the board");
}

/**
 * Why an agent-owned terminal blocker goes to its owner's manager: the owner
 * was woken and did nothing, or cannot be woken, or the blocker is in a status
 * an owner wake does not move. A human review or a blocker that blocks only a
 * parent stays where it is.
 */
type ManagerEscalationCause = "auto_wake_exhausted" | TerminalBlockerHumanReason;
const MANAGER_ESCALATION_REASONS: TerminalBlockerHumanReason[] = ["agent_unavailable", "agent_takes_no_wakes", "not_agent_recoverable"];

/**
 * One key per terminal blocker and stall fingerprint. It is not an auto-wake
 * attempt key (`<reason>:<issueId>:…`), so it never counts as an owner attempt.
 */
export function terminalBlockerManagerWakeKey(issueId: string, fingerprint: string) {
  return `${ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON}:manager:${issueId}:${fingerprint}`;
}

/**
 * Route a stalled agent-owned terminal blocker to the owner's manager
 * (`agents.reportsTo`) instead of the board (APP-2066). The Inbox hides the
 * card exactly when a reachable manager exists (terminalBlockerRoutesToBoard),
 * so the blocker is always in front of someone. One wake per stall
 * fingerprint: a status change or reassignment starts a new one.
 */
async function wakeOwnerManager(db: Db, enqueueWakeup: TerminalBlockerAutoWakeup, input: {
  companyId: string; terminalIssueId: string; blockedIssueId: string; cause: ManagerEscalationCause; attempts: number; now: number;
}, result: TerminalBlockerAutoWakeResult) {
  const [terminal] = await db.select({ ...sampleColumns, statusVersion: issues.statusVersion, hiddenAt: issues.hiddenAt,
    responsibleUserId: issues.responsibleUserId }).from(issues)
    .where(and(eq(issues.companyId, input.companyId), eq(issues.id, input.terminalIssueId)));
  if (!terminal?.assigneeAgentId || terminal.assigneeUserId || terminal.hiddenAt) return;
  const routing = (await loadTerminalBlockerRouting(db, input.companyId, [terminal.id])).get(terminal.id);
  const managerAgentId = routing?.managerAgentId;
  // No manager: the board is the manager and the Inbox card stays.
  if (!managerAgentId || !routing.blocksTasks) return;
  const ownerAgentId = terminal.assigneeAgentId;
  const fingerprint = terminalBlockerAutoWakeFingerprint(terminal);
  const idempotencyKey = terminalBlockerManagerWakeKey(terminal.id, fingerprint);
  const alreadySent = async () => (await db.select({ id: agentWakeupRequests.id })
    .from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, input.companyId),
      sql`${agentWakeupRequests.payload}->>'issueId' = ${terminal.id}`,
      eq(agentWakeupRequests.reason, ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON),
      eq(agentWakeupRequests.idempotencyKey, idempotencyKey))).limit(1)).length > 0;
  if (await alreadySent()) return;

  const [owner] = await db.select({ name: agents.name }).from(agents)
    .where(and(eq(agents.companyId, input.companyId), eq(agents.id, ownerAgentId)));
  const blockedIssues = await blockedIssueSample(db, input.companyId, terminal.id, terminal.parentId);
  const visible = await readableBlockedIssues(db, { companyId: input.companyId, agentId: managerAgentId,
    onBehalfOfUserId: terminal.responsibleUserId, sample: [terminal, ...blockedIssues.sample] });
  const log = { issueId: terminal.id, issueIdentifier: terminal.identifier, agentId: managerAgentId, ownerAgentId,
    cause: input.cause, fingerprint, blockedIssueCount: blockedIssues.count, companyId: input.companyId };
  if (visible.entries[0]?.title === REDACTED_BLOCKED_ISSUE_TITLE) {
    // A manager who cannot read the blocker cannot act on it; never wake it with the blocker's details.
    logger.warn({ event: "terminal_blocker_manager_escalation_unreadable", ...log },
      "owner's manager cannot read stalled terminal blocker; not escalating");
    return;
  }
  const blockedEntries = visible.entries.slice(1);
  const context: IssueTerminalBlockerStrandedWakeContext = {
    terminalIssueId: terminal.id,
    terminalIssueIdentifier: terminal.identifier,
    terminalIssueStatus: terminal.status,
    blockedIssues: blockedEntries,
    blockedIssueCount: blockedIssues.count,
    attempt: 0,
    maxAttempts: TERMINAL_BLOCKER_AUTO_WAKE.maxAttempts,
    escalation: { ownerAgentId, ownerAgentName: owner?.name ?? null, cause: input.cause, ownerWakeAttempts: input.attempts },
  };
  try {
    const wake = await enqueueWakeup(managerAgentId, {
      source: "automation", triggerDetail: "system", reason: ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON,
      payload: { issueId: terminal.id, terminalBlockerStranded: context }, idempotencyKey,
      requestedByActorType: "system", requestedByActorId: ACTOR_ID,
      contextSnapshot: { issueId: terminal.id, taskId: terminal.id, wakeReason: ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON,
        source: "issue.terminal_blocker_stranded", terminalBlockerStranded: context },
      allowRunCoalescing: false,
      // Only for the stall this decision saw: same status, version and owner.
      issueStateGuard: { statuses: [terminal.status], assigneeAgentId: ownerAgentId, statusVersion: terminal.statusVersion,
        oncePerIdempotencyKey: true },
    });
    if (!wake) { result.retryAt = input.now + TERMINAL_BLOCKER_AUTO_WAKE.quietMs; return; }
    await logActivity(db, {
      companyId: input.companyId, actorType: "system", actorId: ACTOR_ID,
      action: "issue.terminal_blocker_manager_escalation", entityType: "issue", entityId: terminal.id,
      agentId: managerAgentId, issueId: terminal.id,
      details: { ownerAgentId, cause: input.cause, ownerWakeAttempts: input.attempts, fingerprint,
        blockedIssueCount: blockedIssues.count, blockedIssuesWithheld: visible.withheld, visitedBlockedIssueId: input.blockedIssueId },
    });
    logger.info({ event: "terminal_blocker_manager_escalation", ...log }, "woke owner's manager about stalled terminal blocker");
    result.escalated = true;
  } catch (err) {
    result.failed = true;
    logger.warn({ err, event: "terminal_blocker_manager_escalation_failed", ...log },
      "failed to wake owner's manager about stalled terminal blocker");
  }
}
