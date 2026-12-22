import { and, eq, gt, inArray, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import {
  activityLog, agents, agentWakeupRequests, heartbeatRuns, issueRecoveryActions, issueRelations, issues, issueThreadInteractions, type Db,
} from "@paperclipai/db";
import { ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON } from "@paperclipai/shared";
import { inUuidArray, textAsUuid } from "../database-id-filter.js";
import { isHeartbeatWakeOnDemandEnabled } from "./heartbeat-policy.js";
import { parseIssueExecutionState } from "./issue-execution-policy.js";
import { NATIVE_WORKSPACE_OWNER_UNVERIFIED } from "./native-runtime/native-workspace-finalization-recovery-state.js";
import { OWNER_UNPROVABLE_CAUSE } from "./recovery/owner-gone-attestation.js";

export const HUMAN_RECOVERY_OWNER_TYPES = ["user", "board"] as const;
const OPEN_RECOVERY_ATTENTION_STATUSES = ["active", "escalated"] as const;

/**
 * Recovery causes that a terminal source issue does not settle: the board's
 * stop confirmation or a resumed save is still the only way out, so closing the
 * task leaves them open on their own record. The attention feed keeps showing
 * them, labelled stale (`issue_closed`, upstream Rule 10).
 */
export const TERMINAL_SOURCE_RETAINED_RECOVERY_CAUSES = [OWNER_UNPROVABLE_CAUSE, NATIVE_WORKSPACE_OWNER_UNVERIFIED] as const;

export function recoveryActionAttentionCondition() {
  return and(inArray(issueRecoveryActions.status, [...OPEN_RECOVERY_ATTENTION_STATUSES]),
    inArray(issueRecoveryActions.ownerType, [...HUMAN_RECOVERY_OWNER_TYPES]))!;
}

export const ATTENTION_BUDGET_WARNING_PERCENT = 85;
export const ATTENTION_AGENT_ERROR_STATUS = "error";

function confirmationAudienceKey(row: { issueId: string; addresseeUserId?: string | null; addresseeAgentId?: string | null }) {
  return `${row.issueId}:${row.addresseeUserId ?? ""}:${row.addresseeAgentId ?? ""}`;
}

function payloadFlag(payload: unknown, key: string) {
  return Boolean(payload && typeof payload === "object" && key in payload && (payload as Record<string, unknown>)[key]);
}

/** Payload keys that bind a confirmation to one specific action (tool call, secret, app connection). */
const GOVERNED_CONFIRMATION_PAYLOAD_KEYS = ["toolAction", "secretProposal", "connectionAuthorization"] as const;

/** Governed confirmations gate one action; answering one never answers an ordinary ask, and vice versa. */
function governedAction(payload: unknown) {
  // Truthy, not key presence: the summary read projects absent keys as JSON null.
  return GOVERNED_CONFIRMATION_PAYLOAD_KEYS.some((key) => payloadFlag(payload, key));
}

/**
 * A pending confirmation is superseded once the same issue has a newer
 * ordinary confirmation — pending, or already answered/expired. Without the
 * settled case, answering the newest card (from chat or anywhere else)
 * resurfaces the older ask it replaced. Quality approvals stay
 * independent; tool-action, secret-proposal and app-connection approvals gate
 * one specific action, so they neither hide nor are hidden by a settled
 * confirmation.
 * Only an ask to the same recipient settles it, so one person's answer never
 * hides a request addressed to someone else.
 */
export function collapsePendingConfirmationsToNewest<T extends {
  id: string;
  issueId: string;
  kind: string;
  createdAt: Date;
  payload: unknown;
  addresseeUserId?: string | null;
  addresseeAgentId?: string | null;
}>(rows: T[], newestSettledConfirmationAt: ReadonlyMap<string, Date> = new Map()) {
  const independent = (row: T) => payloadFlag(row.payload, "qualityReview") || governedAction(row.payload);
  const newestByGroup = new Map<string, T>();
  for (const row of rows) {
    if (row.kind !== "request_confirmation" || independent(row)) continue;
    const groupKey = confirmationAudienceKey(row);
    const newest = newestByGroup.get(groupKey);
    if (
      !newest
      || row.createdAt.getTime() > newest.createdAt.getTime()
      || (row.createdAt.getTime() === newest.createdAt.getTime() && row.id > newest.id)
    ) {
      newestByGroup.set(groupKey, row);
    }
  }

  return rows.filter((row) => {
    if (row.kind !== "request_confirmation" || independent(row)) return true;
    if (newestByGroup.get(confirmationAudienceKey(row))?.id !== row.id) return false;
    const settledAt = newestSettledConfirmationAt.get(confirmationAudienceKey(row));
    return !settledAt || settledAt.getTime() <= row.createdAt.getTime();
  });
}

// Cancelled/failed replacements do not settle the ask, so an older card returns.
const SETTLED_CONFIRMATION_STATUSES = ["accepted", "rejected", "answered", "expired"] as const;

/** Newest answered/expired ordinary confirmation per issue and recipient (see the collapse above). */
export async function loadNewestSettledConfirmationAt(db: Db, companyId: string, issueIds: string[]) {
  const ids = [...new Set(issueIds)];
  if (ids.length === 0) return new Map<string, Date>();
  const rows = await db.select({
    issueId: issueThreadInteractions.issueId,
    addresseeUserId: issueThreadInteractions.addresseeUserId,
    addresseeAgentId: issueThreadInteractions.addresseeAgentId,
    createdAt: sql<string>`max(${issueThreadInteractions.createdAt})::text`,
  }).from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, companyId),
    inUuidArray(issueThreadInteractions.issueId, ids),
    eq(issueThreadInteractions.kind, "request_confirmation"),
    inArray(issueThreadInteractions.status, [...SETTLED_CONFIRMATION_STATUSES]),
    sql`jsonb_typeof(${issueThreadInteractions.payload}->'qualityReview') is distinct from 'object'`,
    sql`not (${issueThreadInteractions.payload} ?| array['toolAction', 'secretProposal', 'connectionAuthorization'])`,
  )).groupBy(issueThreadInteractions.issueId, issueThreadInteractions.addresseeUserId, issueThreadInteractions.addresseeAgentId);
  return new Map(rows.map((row) => [confirmationAudienceKey(row), new Date(row.createdAt)]));
}

export function readRunIssueId(contextSnapshot: Record<string, unknown> | null) {
  const issueId = contextSnapshot?.issueId ?? contextSnapshot?.taskId;
  return typeof issueId === "string" && issueId.length > 0 ? issueId : null;
}

type FailedRunProbe = { id: string; agentId: string; issueId: string | null; createdAt: Date };

const FAILED_RUN_PROBE_BATCH_SIZE = 1000;

export async function listFailedRunsWithNewerRun(db: Db, companyId: string, failedRuns: FailedRunProbe[]) {
  const withNewerRun = new Set<string>();
  const keyed = failedRuns.filter((run): run is FailedRunProbe & { issueId: string } => run.issueId !== null);
  const unkeyed = failedRuns.filter((run) => run.issueId === null);

  const [keyedIds, unkeyedIds] = await Promise.all([
    listKeyedFailedRunsWithNewerRun(db, companyId, keyed),
    listUnkeyedFailedRunsWithNewerRun(db, companyId, unkeyed),
  ]);

  for (const id of keyedIds) withNewerRun.add(id);
  for (const id of unkeyedIds) withNewerRun.add(id);
  return withNewerRun;
}

async function listUnkeyedFailedRunsWithNewerRun(db: Db, companyId: string, unkeyed: FailedRunProbe[]) {
  if (unkeyed.length === 0) return [];
  const oldestByAgent = new Map<string, Date>();
  for (const run of unkeyed) {
    const existing = oldestByAgent.get(run.agentId);
    if (!existing || run.createdAt < existing) oldestByAgent.set(run.agentId, run.createdAt);
  }
  const agentEntries = [...oldestByAgent.entries()];
  const latestByAgent = new Map<string, Date>();
  for (let start = 0; start < agentEntries.length; start += FAILED_RUN_PROBE_BATCH_SIZE) {
    const batch = agentEntries.slice(start, start + FAILED_RUN_PROBE_BATCH_SIZE);
    const agentIds = batch.map(([agentId]) => agentId);
    const oldestDates = batch.map(([, createdAt]) => createdAt.toISOString());
    // Probe one newest unkeyed run per unique agent via LATERAL LIMIT 1 so
    // thousands of failed runs for one agent still execute one query while
    // stopping at the newest unkeyed run instead of scanning the full window.
    const rows = await db.execute(sql`
      select probe.agent_id as "agentId", latest.created_at as "createdAt"
      from unnest(
        ${sql.param(agentIds)}::uuid[],
        ${sql.param(oldestDates)}::text[]
      ) as probe(agent_id, oldest_created_at)
      cross join lateral (
        select ${heartbeatRuns.createdAt} as created_at
        from ${heartbeatRuns}
        where ${heartbeatRuns.companyId} = ${companyId}
          and ${heartbeatRuns.agentId} = probe.agent_id
          and ${heartbeatRuns.createdAt} > probe.oldest_created_at::timestamptz
          and coalesce(${heartbeatRuns.contextSnapshot} ->> 'issueId', ${heartbeatRuns.contextSnapshot} ->> 'taskId', '') = ''
        order by ${heartbeatRuns.createdAt} desc
        limit 1
      ) latest
    `) as unknown as Array<{ agentId: string; createdAt: Date | string }>;
    for (const row of rows) {
      latestByAgent.set(row.agentId, row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt));
    }
  }
  const withNewerRun: string[] = [];
  for (const run of unkeyed) {
    if ((latestByAgent.get(run.agentId)?.getTime() ?? 0) > run.createdAt.getTime()) {
      withNewerRun.push(run.id);
    }
  }
  return withNewerRun;
}

async function listKeyedFailedRunsWithNewerRun(
  db: Db,
  companyId: string,
  keyed: Array<FailedRunProbe & { issueId: string }>,
) {
  if (keyed.length === 0) return [];
  const boundsByPair = new Map<string, Map<string, { oldest: Date; newest: Date }>>();
  for (const run of keyed) {
    let byIssue = boundsByPair.get(run.agentId);
    if (!byIssue) {
      byIssue = new Map<string, { oldest: Date; newest: Date }>();
      boundsByPair.set(run.agentId, byIssue);
    }
    const existing = byIssue.get(run.issueId);
    if (!existing) {
      byIssue.set(run.issueId, { oldest: run.createdAt, newest: run.createdAt });
    } else {
      if (run.createdAt < existing.oldest) existing.oldest = run.createdAt;
      if (run.createdAt > existing.newest) existing.newest = run.createdAt;
    }
  }
  const pairEntries: Array<{ agentId: string; issueId: string; oldestCreatedAt: Date; newestCreatedAt: Date }> = [];
  for (const [agentId, byIssue] of boundsByPair) {
    for (const [issueId, bounds] of byIssue) {
      pairEntries.push({ agentId, issueId, oldestCreatedAt: bounds.oldest, newestCreatedAt: bounds.newest });
    }
  }
  const latestByPair = new Map<string, Map<string, number>>();
  for (let start = 0; start < pairEntries.length; start += FAILED_RUN_PROBE_BATCH_SIZE) {
    const batch = pairEntries.slice(start, start + FAILED_RUN_PROBE_BATCH_SIZE);
    const agentIds = batch.map((entry) => entry.agentId);
    const issueIds = batch.map((entry) => entry.issueId);
    const newerFromDates = batch.map((entry) => new Date(entry.oldestCreatedAt.getTime() + 1).toISOString());
    const newestFromDates = batch.map((entry) => new Date(entry.newestCreatedAt.getTime() + 1).toISOString());
    const rows = await db.execute(sql`
      select probe.agent_id as "agentId", probe.issue_id as "issueId", latest.created_at as "createdAt"
      from unnest(
        ${sql.param(agentIds)}::uuid[],
        ${sql.param(issueIds)}::text[],
        ${sql.param(newerFromDates)}::text[],
        ${sql.param(newestFromDates)}::text[]
      ) as probe(agent_id, issue_id, newer_from, newest_from)
      -- A newer run of the same agent, or a newer succeeded run of any agent
      -- (a handoff, app-2069), supersedes the failed run.
      cross join lateral (
        select coalesce(legacy_latest.created_at, native_latest.created_at) as created_at
        from (
          select ${textAsUuid(sql`probe.issue_id`)} as issue_uuid
        ) parsed
        left join lateral (
          select ${heartbeatRuns.createdAt} as created_at
          from ${heartbeatRuns}
          where parsed.issue_uuid is not null
            and ${heartbeatRuns.companyId} = ${companyId}
            and ${heartbeatRuns.nativeIssueId} = parsed.issue_uuid
            and ${heartbeatRuns.nativeIssueId} is not null
            and (${heartbeatRuns.agentId} = probe.agent_id or ${heartbeatRuns.status} = 'succeeded')
            and ${heartbeatRuns.createdAt} >= probe.newer_from::timestamptz
          order by ${heartbeatRuns.createdAt} desc nulls first, ${heartbeatRuns.id} desc nulls first
          limit 1
        ) native_latest on true
        left join lateral (
          select ${heartbeatRuns.createdAt} as created_at
          from ${heartbeatRuns}
          where (native_latest.created_at is null or native_latest.created_at < probe.newest_from::timestamptz)
            and ${heartbeatRuns.companyId} = ${companyId}
            and coalesce(${heartbeatRuns.contextSnapshot} ->> 'issueId', ${heartbeatRuns.contextSnapshot} ->> 'taskId') = probe.issue_id
            and (${heartbeatRuns.agentId} = probe.agent_id or ${heartbeatRuns.status} = 'succeeded')
            and ${heartbeatRuns.createdAt} >= greatest(probe.newer_from::timestamptz, coalesce(native_latest.created_at, '-infinity'::timestamptz))
          order by ${heartbeatRuns.createdAt} desc nulls first, ${heartbeatRuns.id} desc nulls first
          limit 1
        ) legacy_latest on true
        where native_latest.created_at is not null or legacy_latest.created_at is not null
      ) latest
    `) as unknown as Array<{ agentId: string; issueId: string; createdAt: Date | string }>;
    for (const row of rows) {
      let byIssue = latestByPair.get(row.agentId);
      if (!byIssue) {
        byIssue = new Map<string, number>();
        latestByPair.set(row.agentId, byIssue);
      }
      const latestMs = row.createdAt instanceof Date ? row.createdAt.getTime() : Date.parse(row.createdAt);
      byIssue.set(row.issueId, latestMs);
    }
  }
  const withNewerRun: string[] = [];
  for (const run of keyed) {
    const latestMs = latestByPair.get(run.agentId)?.get(run.issueId);
    if (latestMs !== undefined && latestMs >= run.createdAt.getTime() + 1) {
      withNewerRun.push(run.id);
    }
  }
  return withNewerRun;
}


export function requiresReviewAttention(input: {
  hasHumanParticipant: boolean; hasUserAssignee: boolean; hasPendingApproval: boolean; stalled: boolean;
}) {
  return input.hasHumanParticipant || input.hasUserAssignee || input.hasPendingApproval || input.stalled;
}

/** The blocked tree is not moving and its terminal blocker is stalled or needs attention. */
export function terminalBlockerIsStranded<T extends { state?: string; blockingTreeLive?: boolean }>(
  attention: T | null | undefined,
): attention is T & { state: "stalled" | "needs_attention" } {
  return Boolean(attention && !attention.blockingTreeLive && ["stalled", "needs_attention"].includes(attention.state ?? ""));
}

/**
 * Whether a blocked issue has an unresolved upstream terminal blocker distinct
 * from itself (APP-5695). Intermediate blocked issues behind an upstream root
 * collapse onto the root blocker card rather than emitting separate
 * `blocked-owner:` cards.
 */
export function hasUnresolvedUpstreamTerminalBlocker(
  issueId: string,
  attention: { terminalBlockerIssueId?: string | null } | null | undefined,
) {
  return Boolean(attention?.terminalBlockerIssueId && attention.terminalBlockerIssueId !== issueId);
}

/**
 * Whether a human-owned `blocked-owner:` card collapses onto its upstream root
 * card (APP-5695). Only a stranded root the viewer can read has a root card;
 * behind a live blocking tree or a root the viewer cannot read, the owner
 * keeps their own card (a private blocker stays redacted on it).
 */
export function blockedOwnerCollapsesOntoRoot<T extends { state?: string; blockingTreeLive?: boolean; terminalBlockerIssueId?: string | null }>(
  issueId: string,
  attention: T | null | undefined,
  rootReadable: (rootIssueId: string) => boolean,
) {
  return hasUnresolvedUpstreamTerminalBlocker(issueId, attention)
    && terminalBlockerIsStranded(attention)
    && rootReadable(attention.terminalBlockerIssueId!);
}

/** Activity action recorded when a stranded terminal blocker is escalated to the owner's manager (APP-2066). */
export const TERMINAL_BLOCKER_MANAGER_ESCALATION_ACTION = "issue.terminal_blocker_manager_escalation";
/** Default SLA before an unresolved manager-escalated terminal blocker surfaces to the board (APP-5695). */
export const DEFAULT_BLOCKER_MANAGER_ESCALATION_SLA_MS = 24 * 60 * 60 * 1000;

export function resolveBlockerManagerEscalationSlaMs(env: NodeJS.ProcessEnv = process.env) {
  const raw = env.PAPERCLIP_BLOCKER_MANAGER_ESCALATION_SLA_MS;
  if (!raw) return DEFAULT_BLOCKER_MANAGER_ESCALATION_SLA_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_BLOCKER_MANAGER_ESCALATION_SLA_MS;
  return Math.floor(parsed);
}

/**
 * One key per terminal blocker and stall fingerprint. It is not an auto-wake
 * attempt key (`<reason>:<issueId>:…`), so it never counts as an owner attempt.
 */
export function terminalBlockerManagerWakeKey(issueId: string, fingerprint: string) {
  return `${ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON}:manager:${issueId}:${fingerprint}`;
}

/**
 * Whether a run's `contextSnapshot` marks a non-assignee manager escalation
 * wake for a stranded terminal blocker (APP-2066, APP-2322). Always pair with
 * `verifyTerminalBlockerManagerWake` before granting dispatch or tool
 * authority.
 */
export function isTerminalBlockerManagerWakeContext(
  contextSnapshot: Record<string, unknown> | null | undefined,
): boolean {
  if (!contextSnapshot || contextSnapshot.wakeReason !== ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON) {
    return false;
  }
  const stranded = contextSnapshot.terminalBlockerStranded;
  if (!stranded || typeof stranded !== "object" || Array.isArray(stranded)) return false;
  const escalation = (stranded as Record<string, unknown>).escalation;
  if (!escalation || typeof escalation !== "object" || Array.isArray(escalation)) return false;
  const ownerAgentId = (escalation as Record<string, unknown>).ownerAgentId;
  return typeof ownerAgentId === "string" && ownerAgentId.trim().length > 0;
}

export type TerminalBlockerManagerWakeVerification = "not_applicable" | "authorized" | "stale";

/**
 * Verifies a terminal-blocker manager escalation wake against its durable
 * server-created `agent_wakeup_requests` receipt (APP-2322).
 *
 * - Returns `"not_applicable"` for ordinary wakes (0 extra DB queries).
 * - When `currentIssue` is provided (pre-dispatch staleness and retry gates),
 *   requires the receipt's `idempotencyKey` to still match the blocker's
 *   current stall fingerprint (`status.statusVersion.assigneeAgentId`); any
 *   move on the blocker (including reassignment to the manager) returns
 *   `"stale"`.
 * - When `currentIssue` is omitted (active-run tool authority), requires only
 *   that the verified manager receipt belongs to this issue and run, so the
 *   manager can still comment or finish cleanly after reassigning the blocker.
 */
export async function verifyTerminalBlockerManagerWake(
  dbOrTx: Db,
  input: {
    companyId: string;
    issueId: string;
    agentId: string;
    runId?: string | null;
    wakeupRequestId?: string | null;
    contextSnapshot: Record<string, unknown> | null | undefined;
    currentIssue?: { status: string; statusVersion: number; assigneeAgentId: string | null } | null;
  },
): Promise<TerminalBlockerManagerWakeVerification> {
  if (!isTerminalBlockerManagerWakeContext(input.contextSnapshot)) return "not_applicable";
  if (!input.wakeupRequestId) return "stale";
  const [wake] = await dbOrTx
    .select({
      id: agentWakeupRequests.id,
      idempotencyKey: agentWakeupRequests.idempotencyKey,
      runId: agentWakeupRequests.runId,
    })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.id, input.wakeupRequestId),
      eq(agentWakeupRequests.companyId, input.companyId),
      eq(agentWakeupRequests.agentId, input.agentId),
      eq(agentWakeupRequests.requestedByActorType, "system"),
      eq(agentWakeupRequests.reason, ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON),
      inArray(agentWakeupRequests.status, ["queued", "claimed"]),
    ))
    .limit(1);
  if (!wake?.idempotencyKey) return "stale";
  const keyPrefix = `${ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON}:manager:${input.issueId}:`;
  if (!wake.idempotencyKey.startsWith(keyPrefix)) return "stale";
  if (input.runId && wake.runId && wake.runId !== input.runId) return "stale";
  if (input.currentIssue) {
    const expectedKey = terminalBlockerManagerWakeKey(
      input.issueId,
      terminalBlockerAutoWakeFingerprint(input.currentIssue),
    );
    if (wake.idempotencyKey !== expectedKey) return "stale";
  }
  return "authorized";
}

/**
 * Whether a stranded terminal blocker needs the board now. An agent-owned
 * blocker that Paperclip is still auto-waking (APP-761) does not: its owner
 * gets the wake first, and the card appears only once a human is needed.
 * attention.ts and decision-retention.ts both decide through here.
 */
export function terminalBlockerRequiresAttention<T extends { state?: string; blockingTreeLive?: boolean }>(
  attention: T | null | undefined,
  autoWake?: TerminalBlockerAutoWakeState | null,
  routing?: TerminalBlockerRouting | null,
  now = Date.now(),
  slaMs = resolveBlockerManagerEscalationSlaMs(),
): attention is T & { state: "stalled" | "needs_attention" } {
  return terminalBlockerIsStranded(attention) && !terminalBlockerAutoWakeHoldsCard(autoWake)
    && terminalBlockerRoutesToBoard(routing, now, slaMs);
}

/** Manager escalation state recorded for a terminal blocker's current stall fingerprint (APP-5695). */
export type TerminalBlockerManagerEscalation = {
  /** Timestamp (ms) when `issue.terminal_blocker_manager_escalation` was recorded for this stall fingerprint. */
  escalatedAt: number;
  /** True while a run or wake for this terminal blocker is still active within activeStaleMs. */
  active: boolean;
  /** Reachable manager's name, for the collapsed Board card's whyNow once the SLA expires. */
  managerAgentName?: string | null;
};

/** Who owns a terminal blocker and who hears about it when it stalls (APP-2066, APP-5695). */
export type TerminalBlockerRouting = {
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  /**
   * The owning agent's manager (`agents.reportsTo`) when it can take a wake.
   * Null for a root agent or an unreachable manager: then the board is the
   * manager and keeps the card.
   */
  managerAgentId: string | null;
  /** The blocker has at least one open, visible issue in its `blocks` relations. */
  blocksTasks: boolean;
  /** Present once the owner's manager has been escalated for the current stall fingerprint. */
  managerEscalation?: TerminalBlockerManagerEscalation | null;
};

/** Whether a manager-routed terminal blocker has exceeded its manager-escalation SLA without progress (APP-5695). */
export function terminalBlockerManagerEscalationSlaExpired(
  routing: TerminalBlockerRouting | null | undefined,
  now = Date.now(),
  slaMs = resolveBlockerManagerEscalationSlaMs(),
) {
  if (!routing?.assigneeAgentId || !routing.managerAgentId || !routing.blocksTasks) return false;
  const escalation = routing.managerEscalation;
  if (!escalation || escalation.active) return false;
  return now - escalation.escalatedAt >= slaMs;
}

/**
 * Whether a stranded terminal blocker's card goes to the board (APP-2066, APP-5695).
 *
 * - A user-assigned blocker always does: that user is a human owner.
 * - A blocker that blocks no task does not: there is nothing for the board to
 *   unblock ("Blocks 0 tasks").
 * - An agent-owned blocker with a reachable manager stays off the board while
 *   within the manager-escalation SLA (`PAPERCLIP_BLOCKER_MANAGER_ESCALATION_SLA_MS`,
 *   default 24h) after `issue.terminal_blocker_manager_escalation`, then surfaces
 *   one collapsed board card once the SLA expires on the same stall fingerprint
 *   with no live run.
 * - An unassigned blocker or one with no reachable manager surfaces immediately.
 *
 * Unknown routing (the blocker row could not be read) keeps the card.
 */
export function terminalBlockerRoutesToBoard(
  routing: TerminalBlockerRouting | null | undefined,
  now = Date.now(),
  slaMs = resolveBlockerManagerEscalationSlaMs(),
) {
  if (!routing) return true;
  if (routing.assigneeUserId) return true;
  if (!routing.blocksTasks) return false;
  if (routing.assigneeAgentId) {
    if (routing.managerAgentId === null) return true;
    return terminalBlockerManagerEscalationSlaExpired(routing, now, slaMs);
  }
  return true;
}

type ReachableManagerCandidate = Pick<typeof agents.$inferSelect, "id" | "status" | "runtimeConfig"> & {
  reportsTo?: string | null;
  companyId?: string | null;
};

/**
 * First invokable manager up `agent`'s `reportsTo` chain that may take a wake
 * about `agent`'s stalled work, or null (APP-2322). Skips non-invokable or
 * wake-disabled managers and stops on missing rows, cycles, self-links, or
 * company mismatches (same chain rule as `addAgentChainCandidates` in
 * `issue-graph-liveness.ts`).
 */
export function reachableManager<T extends ReachableManagerCandidate>(
  agent: { id?: string | null; companyId?: string | null; reportsTo: string | null } | undefined,
  managersById: ReadonlyMap<string, T>,
): T | null {
  if (!agent?.reportsTo) return null;
  const seen = new Set<string>();
  if (agent.id) seen.add(agent.id);
  const expectedCompanyId = agent.companyId ?? null;
  let nextManagerId: string | null | undefined = agent.reportsTo;
  while (nextManagerId) {
    if (seen.has(nextManagerId)) return null;
    seen.add(nextManagerId);
    const manager = managersById.get(nextManagerId);
    if (!manager) return null;
    if (expectedCompanyId && manager.companyId && manager.companyId !== expectedCompanyId) return null;
    if (!AUTO_WAKE_NON_INVOKABLE_AGENT_STATUSES.includes(manager.status) && isHeartbeatWakeOnDemandEnabled(manager)) {
      return manager;
    }
    nextManagerId = manager.reportsTo ?? null;
  }
  return null;
}

const MAX_MANAGER_CHAIN_HOPS = 32;

/**
 * Routing of each terminal blocker, from durable rows only, so the Inbox feed,
 * its badge count and decision retention route a blocker the same way.
 */
export async function loadTerminalBlockerRouting(db: Db, companyId: string, issueIds: readonly string[], now = Date.now()) {
  const ids = [...new Set(issueIds)];
  const routing = new Map<string, TerminalBlockerRouting>();
  if (ids.length === 0) return routing;
  const rows = await db.select({
    id: issues.id, status: issues.status, statusVersion: issues.statusVersion,
    assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId,
    executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId,
  }).from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, ids)));
  if (rows.length === 0) return routing;
  const ownerIds = [...new Set(rows.map(row => row.assigneeAgentId).filter((id): id is string => Boolean(id)))];
  const agentSelect = {
    id: agents.id,
    name: agents.name,
    status: agents.status,
    runtimeConfig: agents.runtimeConfig,
    reportsTo: agents.reportsTo,
    companyId: agents.companyId,
  };
  const [owners, blocking] = await Promise.all([
    ownerIds.length === 0 ? [] : db.select(agentSelect).from(agents)
      .where(and(eq(agents.companyId, companyId), inArray(agents.id, ownerIds))),
    // The same edges blockedWorkCountMap (attention.ts) starts from.
    db.selectDistinct({ id: issueRelations.issueId }).from(issueRelations)
      .innerJoin(issues, and(eq(issues.id, issueRelations.relatedIssueId), eq(issues.companyId, issueRelations.companyId)))
      .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks"),
        inArray(issueRelations.issueId, rows.map(row => row.id)),
        sql`${issueRelations.relatedIssueId} <> ${issueRelations.issueId}`,
        notInArray(issues.status, ["done", "cancelled"]), isNull(issues.hiddenAt))),
  ]);
  const ownersById = new Map(owners.map(owner => [owner.id, owner]));
  const managersById = new Map(owners.map(owner => [owner.id, owner]));
  const fetchedIds = new Set(owners.map(owner => owner.id));
  let pendingManagerIds = [...new Set(
    owners
      .map(owner => owner.reportsTo)
      .filter((id): id is string => typeof id === "string" && id.length > 0 && !fetchedIds.has(id)),
  )];
  for (let hop = 0; hop < MAX_MANAGER_CHAIN_HOPS && pendingManagerIds.length > 0; hop += 1) {
    for (const id of pendingManagerIds) fetchedIds.add(id);
    const fetched = await db.select(agentSelect).from(agents)
      .where(and(eq(agents.companyId, companyId), inArray(agents.id, pendingManagerIds)));
    const nextIds = new Set<string>();
    for (const manager of fetched) {
      managersById.set(manager.id, manager);
      const invokable = !AUTO_WAKE_NON_INVOKABLE_AGENT_STATUSES.includes(manager.status)
        && isHeartbeatWakeOnDemandEnabled(manager);
      if (!invokable && manager.reportsTo && !fetchedIds.has(manager.reportsTo)) {
        nextIds.add(manager.reportsTo);
      }
    }
    pendingManagerIds = [...nextIds];
  }
  const blockingIds = new Set(blocking.map(row => row.id));

  const managerRouted = rows.flatMap((row) => {
    if (row.assigneeUserId || !row.assigneeAgentId || !blockingIds.has(row.id)) return [];
    const owner = ownersById.get(row.assigneeAgentId);
    const manager = reachableManager(owner, managersById);
    if (!manager) return [];
    return [{ row, managerName: managersById.get(manager.id)?.name ?? null }];
  });

  const escalationByIssueId = new Map<string, TerminalBlockerManagerEscalation>();
  if (managerRouted.length > 0) {
    const routedIds = managerRouted.map(entry => entry.row.id);
    const lockRunIds = [...new Set(managerRouted.flatMap(entry =>
      [entry.row.executionRunId, entry.row.checkoutRunId].filter((id): id is string => Boolean(id))))];
    const staleBefore = new Date(now - TERMINAL_BLOCKER_AUTO_WAKE.activeStaleMs);
    const staleBeforeSql = sql`${staleBefore.toISOString()}::timestamptz`;
    const runIssueId = sql<string>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`;
    const wakeIssueId = sql<string>`${agentWakeupRequests.payload} ->> 'issueId'`;
    const activityFingerprint = sql<string | null>`${activityLog.details} ->> 'fingerprint'`;
    const [escalationActivities, managerWakes, activeRunRows, activeLockRuns, activeWakeRows] = await Promise.all([
      db.select({ issueId: activityLog.entityId, fingerprint: activityFingerprint, createdAt: activityLog.createdAt })
        .from(activityLog).where(and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, "issue"),
          inArray(activityLog.entityId, routedIds),
          eq(activityLog.action, TERMINAL_BLOCKER_MANAGER_ESCALATION_ACTION),
        )),
      db.select({ issueId: wakeIssueId, idempotencyKey: agentWakeupRequests.idempotencyKey, requestedAt: agentWakeupRequests.requestedAt })
        .from(agentWakeupRequests).where(and(
          eq(agentWakeupRequests.companyId, companyId),
          inArray(wakeIssueId, routedIds),
          eq(agentWakeupRequests.reason, ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON),
          or(...routedIds.map(id => sql`${agentWakeupRequests.idempotencyKey} like ${`${ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON}:manager:${id}:%`}`)),
        )),
      db.selectDistinct({ issueId: runIssueId }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, companyId),
        inArray(runIssueId, routedIds),
        inArray(heartbeatRuns.status, AUTO_WAKE_ACTIVE_RUN_STATUSES),
        sql`greatest(${heartbeatRuns.updatedAt}, coalesce(${heartbeatRuns.scheduledRetryAt}, ${heartbeatRuns.updatedAt})) > ${staleBeforeSql}`,
      )),
      lockRunIds.length === 0 ? [] : db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, companyId),
        inArray(heartbeatRuns.id, lockRunIds),
        inArray(heartbeatRuns.status, AUTO_WAKE_ACTIVE_RUN_STATUSES),
        gt(heartbeatRuns.updatedAt, staleBefore),
      )),
      db.selectDistinct({ issueId: wakeIssueId }).from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, companyId),
        inArray(wakeIssueId, routedIds),
        inArray(agentWakeupRequests.status, AUTO_WAKE_PENDING_WAKE_STATUSES),
        gt(agentWakeupRequests.updatedAt, staleBefore),
      )),
    ]);
    const activeRunIssues = new Set(activeRunRows.map(row => row.issueId));
    const activeLockRunIds = new Set(activeLockRuns.map(row => row.id));
    const activeWakeIssues = new Set(activeWakeRows.map(row => row.issueId));
    for (const { row, managerName } of managerRouted) {
      const fingerprint = terminalBlockerAutoWakeFingerprint(row);
      const expectedKey = terminalBlockerManagerWakeKey(row.id, fingerprint);
      const activityTimes = escalationActivities
        .filter(entry => entry.issueId === row.id && entry.fingerprint === fingerprint)
        .map(entry => entry.createdAt.getTime());
      const wakeTimes = activityTimes.length === 0
        ? managerWakes
          .filter(entry => entry.issueId === row.id && entry.idempotencyKey === expectedKey)
          .map(entry => entry.requestedAt.getTime())
        : [];
      const escalatedAt = activityTimes.length > 0
        ? Math.min(...activityTimes)
        : wakeTimes.length > 0
          ? Math.min(...wakeTimes)
          : null;
      if (escalatedAt === null) continue;
      const active = activeRunIssues.has(row.id)
        || activeWakeIssues.has(row.id)
        || [row.executionRunId, row.checkoutRunId].some(id => id !== null && activeLockRunIds.has(id));
      escalationByIssueId.set(row.id, { escalatedAt, active, managerAgentName: managerName });
    }
  }

  for (const row of rows) {
    const owner = row.assigneeAgentId ? ownersById.get(row.assigneeAgentId) : undefined;
    const manager = reachableManager(owner, managersById);
    routing.set(row.id, {
      assigneeAgentId: row.assigneeAgentId, assigneeUserId: row.assigneeUserId,
      managerAgentId: manager?.id ?? null,
      blocksTasks: blockingIds.has(row.id),
      managerEscalation: escalationByIssueId.get(row.id) ?? null,
    });
  }
  return routing;
}

/**
 * Auto-wake of stranded terminal blockers (APP-761).
 *
 * A terminal blocker is the leaf a blocked tree waits on. When it is `todo` or
 * `in_review`, owned by an agent that takes wakes, and nothing has touched it
 * for `quietMs`, the recovery sweep wakes that agent (attempt 1). If the wake
 * ends with no progress, it wakes once more after `backoffMs` (attempt 2).
 * After that, or as soon as a human is needed, the board card appears.
 *
 * "No progress" means the stall fingerprint is unchanged: same status, same
 * status version and same assignee. Any status change or reassignment starts a
 * new fingerprint with fresh attempts.
 */
export const TERMINAL_BLOCKER_AUTO_WAKE = {
  quietMs: 5 * 60_000,
  backoffMs: 15 * 60_000,
  maxAttempts: 2,
  /**
   * A due wake that has not been sent this long after its deadline (no sweep
   * visited it, for example because every downstream issue is user-owned)
   * stops holding the card, so the safety net never hides a blocker.
   */
  overdueGraceMs: 10 * 60_000,
  /** An "active" run or wake untouched this long no longer counts as progress. */
  activeStaleMs: 60 * 60_000,
} as const;

const AUTO_WAKE_ISSUE_STATUSES = ["todo", "in_review"];
/** Not invokable for auto-wake. `error` is included: an errored agent needs a human, not another wake. */
export const AUTO_WAKE_NON_INVOKABLE_AGENT_STATUSES = ["paused", "terminated", "pending_approval", ATTENTION_AGENT_ERROR_STATUS];
const AUTO_WAKE_ACTIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"];
const AUTO_WAKE_PENDING_WAKE_STATUSES = ["queued", "deferred_issue_execution", "claimed"];

export type TerminalBlockerHumanReason =
  | "not_blocking" | "not_agent_recoverable" | "user_owned" | "unassigned" | "human_review"
  | "agent_unavailable" | "agent_takes_no_wakes";

export type TerminalBlockerAutoWakeState =
  | { kind: "human"; reason: TerminalBlockerHumanReason }
  | { kind: "active" }
  | {
      kind: "pending"; agentId: string; agentName: string; fingerprint: string; attempt: number; dueAt: number; overdue: boolean;
      /** The blocker as this decision saw it; a wake must be guarded on exactly this, not on a later read. */
      status: string; statusVersion: number;
    }
  | { kind: "exhausted"; agentId: string; agentName: string; fingerprint: string; attempts: number };

export type TerminalBlockerAutoWakeFacts = {
  issue: {
    status: string; statusVersion: number; assigneeAgentId: string | null; assigneeUserId: string | null;
    reviewPolicy: string | null; executionState: unknown; hiddenAt: Date | null;
  };
  agent: { id: string; name: string; status: string; wakeOnDemand: boolean } | null;
  blocksOpenWork: boolean;
  /** A run or wake for this issue is in flight and was touched within activeStaleMs. */
  active: boolean;
  /** Latest run, wake or issue update for this issue. */
  lastActivityAt: number;
  /** Auto-wakes already requested for the current fingerprint. */
  attempts: number;
};

export function terminalBlockerAutoWakeFingerprint(issue: { status: string; statusVersion: number; assigneeAgentId: string | null }) {
  return `${issue.status}.${issue.statusVersion}.${issue.assigneeAgentId ?? "none"}`;
}

/** One key per terminal blocker, stall fingerprint and attempt: one cause, one wake. */
export function terminalBlockerAutoWakeKey(issueId: string, fingerprint: string, attempt: number) {
  return `${ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON}:${issueId}:${fingerprint}:${attempt}`;
}

export function decideTerminalBlockerAutoWake(facts: TerminalBlockerAutoWakeFacts, now: number): TerminalBlockerAutoWakeState {
  const { issue, agent } = facts;
  if (!facts.blocksOpenWork) return { kind: "human", reason: "not_blocking" };
  if (issue.hiddenAt || !AUTO_WAKE_ISSUE_STATUSES.includes(issue.status)) return { kind: "human", reason: "not_agent_recoverable" };
  if (issue.assigneeUserId) return { kind: "human", reason: "user_owned" };
  if (!issue.assigneeAgentId) return { kind: "human", reason: "unassigned" };
  if (issue.status === "in_review") {
    const state = parseIssueExecutionState(issue.executionState);
    const participant = state?.status === "pending" ? state.currentParticipant : null;
    if (participant?.type === "user" || issue.reviewPolicy === "human_only") return { kind: "human", reason: "human_review" };
  }
  if (!agent || agent.id !== issue.assigneeAgentId || AUTO_WAKE_NON_INVOKABLE_AGENT_STATUSES.includes(agent.status)) {
    return { kind: "human", reason: "agent_unavailable" };
  }
  if (!agent.wakeOnDemand) return { kind: "human", reason: "agent_takes_no_wakes" };
  if (facts.active) return { kind: "active" };
  const fingerprint = terminalBlockerAutoWakeFingerprint(issue);
  if (facts.attempts >= TERMINAL_BLOCKER_AUTO_WAKE.maxAttempts) {
    return { kind: "exhausted", agentId: agent.id, agentName: agent.name, fingerprint, attempts: facts.attempts };
  }
  const dueAt = facts.lastActivityAt + (facts.attempts === 0 ? TERMINAL_BLOCKER_AUTO_WAKE.quietMs : TERMINAL_BLOCKER_AUTO_WAKE.backoffMs);
  return { kind: "pending", agentId: agent.id, agentName: agent.name, fingerprint, attempt: facts.attempts + 1, dueAt,
    overdue: now > dueAt + TERMINAL_BLOCKER_AUTO_WAKE.overdueGraceMs, status: issue.status, statusVersion: issue.statusVersion };
}

/** Auto-wake is still pending or in progress, so the board card waits. */
export function terminalBlockerAutoWakeHoldsCard(state: TerminalBlockerAutoWakeState | null | undefined) {
  return state?.kind === "active" || (state?.kind === "pending" && !state.overdue);
}

function formatManagerEscalationAge(elapsedMs: number) {
  const totalMinutes = Math.floor(elapsedMs / 60_000);
  if (totalMinutes < 60) return `${Math.max(1, totalMinutes)}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 48) return `${totalHours}h`;
  const totalDays = Math.floor(totalHours / 24);
  const remainingHours = totalHours % 24;
  return remainingHours > 0 ? `${totalDays}d ${remainingHours}h` : `${totalDays}d`;
}

/** The board card's whyNow when auto-wake gave up, manager SLA expired, or wake never ran. Null keeps the default text. */
export function terminalBlockerAutoWakeWhyNow(
  state: TerminalBlockerAutoWakeState | null | undefined,
  routing?: TerminalBlockerRouting | null,
  now = Date.now(),
  slaMs = resolveBlockerManagerEscalationSlaMs(),
) {
  if (terminalBlockerManagerEscalationSlaExpired(routing, now, slaMs) && routing?.managerEscalation) {
    const age = formatManagerEscalationAge(Math.max(0, now - routing.managerEscalation.escalatedAt));
    const manager = routing.managerEscalation.managerAgentName ?? "manager";
    return `Manager escalation (${manager}) unresolved for ${age}.`;
  }
  if (state?.kind === "exhausted") return `Auto-woke ${state.agentName} ${state.attempts}×, no progress.`;
  if (state?.kind === "pending" && state.overdue) return `Auto-wake of ${state.agentName} is overdue.`;
  return null;
}

/**
 * The auto-wake state of each issue, read from durable rows only (issue, agent,
 * runs, wakes), so the sweep, the Inbox and decision retention agree and a
 * restart reconstructs it.
 */
export async function loadTerminalBlockerAutoWakeStates(db: Db, companyId: string, issueIds: readonly string[], now = Date.now()) {
  const ids = [...new Set(issueIds)];
  const states = new Map<string, TerminalBlockerAutoWakeState>();
  if (ids.length === 0) return states;
  const rows = await db.select({
    id: issues.id, status: issues.status, statusVersion: issues.statusVersion, parentId: issues.parentId,
    assigneeAgentId: issues.assigneeAgentId, assigneeUserId: issues.assigneeUserId, reviewPolicy: issues.reviewPolicy,
    executionState: issues.executionState, hiddenAt: issues.hiddenAt, updatedAt: issues.updatedAt,
    executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId,
  }).from(issues).where(and(eq(issues.companyId, companyId), inArray(issues.id, ids)));
  if (rows.length === 0) return states;
  const rowIds = rows.map(row => row.id);
  const agentIds = [...new Set(rows.map(row => row.assigneeAgentId).filter((id): id is string => Boolean(id)))];
  const parentIds = [...new Set(rows.map(row => row.parentId).filter((id): id is string => Boolean(id)))];
  const lockRunIds = [...new Set(rows.flatMap(row => [row.executionRunId, row.checkoutRunId]).filter((id): id is string => Boolean(id)))];
  const staleBefore = new Date(now - TERMINAL_BLOCKER_AUTO_WAKE.activeStaleMs);
  const staleBeforeSql = sql`${staleBefore.toISOString()}::timestamptz`;
  const runIssueId = sql<string>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`;
  const wakeIssueId = sql<string>`${agentWakeupRequests.payload} ->> 'issueId'`;
  const [agentRows, blockingRows, blockedParents, runRows, lockRuns, wakeRows, attemptRows] = await Promise.all([
    agentIds.length === 0 ? [] : db.select({ id: agents.id, name: agents.name, status: agents.status, runtimeConfig: agents.runtimeConfig })
      .from(agents).where(and(eq(agents.companyId, companyId), inArray(agents.id, agentIds))),
    db.selectDistinct({ id: issueRelations.issueId }).from(issueRelations)
      .innerJoin(issues, and(eq(issues.id, issueRelations.relatedIssueId), eq(issues.companyId, issueRelations.companyId)))
      .where(and(eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks"), inArray(issueRelations.issueId, rowIds),
        notInArray(issues.status, ["done", "cancelled"]), isNull(issues.hiddenAt))),
    parentIds.length === 0 ? [] : db.select({ id: issues.id }).from(issues)
      .where(and(eq(issues.companyId, companyId), inArray(issues.id, parentIds), eq(issues.status, "blocked"))),
    // Runs keyed to the issue: latest activity, and whether one is still in flight.
    db.select({
      issueId: runIssueId,
      lastAt: sql<string | null>`max(coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt}))::text`,
      active: sql<boolean>`coalesce(bool_or(${inArray(heartbeatRuns.status, AUTO_WAKE_ACTIVE_RUN_STATUSES)}
        and greatest(${heartbeatRuns.updatedAt}, coalesce(${heartbeatRuns.scheduledRetryAt}, ${heartbeatRuns.updatedAt})) > ${staleBeforeSql}), false)`,
    }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), inArray(runIssueId, rowIds))).groupBy(runIssueId),
    lockRunIds.length === 0 ? [] : db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, lockRunIds),
      inArray(heartbeatRuns.status, AUTO_WAKE_ACTIVE_RUN_STATUSES), gt(heartbeatRuns.updatedAt, staleBefore))),
    db.select({
      issueId: wakeIssueId,
      lastAt: sql<string | null>`max(coalesce(${agentWakeupRequests.finishedAt}, ${agentWakeupRequests.updatedAt}, ${agentWakeupRequests.requestedAt}))::text`,
      active: sql<boolean>`coalesce(bool_or(${inArray(agentWakeupRequests.status, AUTO_WAKE_PENDING_WAKE_STATUSES)}
        and ${agentWakeupRequests.updatedAt} > ${staleBeforeSql}), false)`,
    }).from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, companyId), inArray(wakeIssueId, rowIds)))
      .groupBy(wakeIssueId),
    db.select({ issueId: wakeIssueId, idempotencyKey: agentWakeupRequests.idempotencyKey }).from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), inArray(wakeIssueId, rowIds),
        eq(agentWakeupRequests.reason, ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON),
        or(...rowIds.map(id => sql`${agentWakeupRequests.idempotencyKey} like ${`${ISSUE_TERMINAL_BLOCKER_STRANDED_WAKE_REASON}:${id}:%`}`)))),
  ]);
  const agentsById = new Map(agentRows.map(agent => [agent.id, agent]));
  const blocking = new Set(blockingRows.map(row => row.id));
  const blockedParentIds = new Set(blockedParents.map(row => row.id));
  const runsByIssue = new Map(runRows.map(row => [row.issueId, row]));
  const activeLockRuns = new Set(lockRuns.map(row => row.id));
  const wakesByIssue = new Map(wakeRows.map(row => [row.issueId, row]));
  const time = (value: string | null | undefined) => value ? new Date(value).getTime() : 0;
  for (const row of rows) {
    const agent = row.assigneeAgentId ? agentsById.get(row.assigneeAgentId) : undefined;
    const runs = runsByIssue.get(row.id);
    const wakes = wakesByIssue.get(row.id);
    const prefix = terminalBlockerAutoWakeKey(row.id, terminalBlockerAutoWakeFingerprint(row), 0).slice(0, -1);
    const attempts = new Set(attemptRows.filter(wake => wake.issueId === row.id && wake.idempotencyKey?.startsWith(prefix))
      .map(wake => wake.idempotencyKey)).size;
    states.set(row.id, decideTerminalBlockerAutoWake({
      issue: row,
      agent: agent ? { id: agent.id, name: agent.name, status: agent.status, wakeOnDemand: isHeartbeatWakeOnDemandEnabled(agent) } : null,
      blocksOpenWork: blocking.has(row.id) || (row.parentId !== null && blockedParentIds.has(row.parentId)),
      active: Boolean(runs?.active) || Boolean(wakes?.active)
        || [row.executionRunId, row.checkoutRunId].some(id => id !== null && activeLockRuns.has(id)),
      lastActivityAt: Math.max(row.updatedAt.getTime(), time(runs?.lastAt), time(wakes?.lastAt)),
      attempts,
    }, now));
  }
  return states;
}
