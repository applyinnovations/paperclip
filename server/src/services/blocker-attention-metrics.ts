import { createHash } from "node:crypto";
import { Counter, Gauge, type Registry } from "@prometheus-io/client";
import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { companies, issueRecoveryActions, issueRelations, issues, type Db } from "@paperclipai/db";
import { logger as defaultLogger } from "../middleware/logger.js";
import { providerHoldRuns, scheduledProviderWaits } from "./attention-provider-limits.js";
import { createAttentionReadTiming } from "./attention-read-timing.js";
import {
  hasUnresolvedUpstreamTerminalBlocker, loadTerminalBlockerAutoWakeStates, loadTerminalBlockerRouting,
  recoveryActionAttentionCondition, resolveBlockerManagerEscalationSlaMs, terminalBlockerAutoWakeHoldsCard,
  terminalBlockerIsStranded, terminalBlockerManagerEscalationSlaExpired, terminalBlockerRequiresAttention,
  terminalBlockerRoutesToBoard, type TerminalBlockerAutoWakeState, type TerminalBlockerRouting,
} from "./attention-source-eligibility.js";
import { ATTENTION_READ_CONCURRENCY, createStatementLimitedDb } from "./attention-summary-enrichment.js";
import { isProspectiveBlockedTransition } from "./routable-blocked.js";

const DEFAULT_REFRESH_INTERVAL_MS = 60_000;
const LOG_INTERVAL_MS = 30 * 60_000;
const LOG_LIMIT = 50;
const kinds = ["terminal_blocker", "blocked_owner", "cancelled_blocker"] as const;
const suppressedStates = [
  "suppressed_provider_limit", "suppressed_auto_wake_active", "suppressed_auto_wake_pending",
  "suppressed_zero_impact", "suppressed_manager_active", "suppressed_manager_within_sla",
  "suppressed_manager_not_escalated",
] as const;
const surfacedStates = ["surfaced_manager_sla_expired", "surfaced_human_or_unmanaged"] as const;
type TerminalState = typeof suppressedStates[number] | typeof surfacedStates[number];

type Card = {
  dedupKey: string;
  cardKind: typeof kinds[number];
  rootIssueId: string;
  rootIdentifier: string | null;
  blockedTaskCount: number;
  ownerKind: "user" | "agent" | "unassigned";
  hasReachableManager: boolean;
  escalationState: TerminalState | "leaf_blocked_owner" | "cancelled_blocker";
  managerEscalatedAt: string | null;
  managerEscalationAgeSeconds: number | null;
  surfaced: boolean;
};

type CompanySnapshot = {
  companyId: string;
  company: string;
  companyPrefix: string;
  cards: Card[];
  duplicateRootCount: number;
  suppressedIntermediateBlockedOwnerCount: number;
};
export type BlockerAttentionSnapshot = { companies: CompanySnapshot[]; slaSeconds: number };
type Logger = { info: (record: Record<string, unknown>, message: string) => void };
export type BlockerAttentionMetricsOptions = {
  now?: () => number;
  slaMs?: number;
  loadSnapshot?: () => Promise<BlockerAttentionSnapshot>;
  logger?: Logger;
  onError?: (error: unknown) => void;
};

async function providerLimitTasks(db: Db, companyId: string, ids: string[]) {
  const tasks = new Set<string>();
  if (!ids.length) return tasks;
  const [scheduled, holds] = await Promise.all([
    scheduledProviderWaits(db, companyId),
    db.select({
      issueId: issueRecoveryActions.sourceIssueId,
      runId: sql<string | null>`${issueRecoveryActions.evidence}->>'runId'`,
    }).from(issueRecoveryActions).where(and(
      eq(issueRecoveryActions.companyId, companyId), recoveryActionAttentionCondition(),
      eq(issueRecoveryActions.cause, "native_provider_usage_limit"), inArray(issueRecoveryActions.sourceIssueId, ids),
    )),
  ]);
  for (const row of scheduled) tasks.add(row.taskId);
  const runIds = holds.flatMap(({ runId }) => runId && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(runId) ? [runId] : []);
  const runs = await providerHoldRuns(db, companyId, runIds);
  for (const { issueId, runId } of holds) {
    const run = runId && runs.get(runId);
    if (run && run.taskId === issueId && !run.resumed) tasks.add(issueId);
  }
  return tasks;
}

async function cancelledRoots(db: Db, companyId: string) {
  const root = alias(issues, "cancelled_blocker");
  const edges = await db.select({ id: root.id, dependentId: issues.id }).from(issueRelations)
    .innerJoin(root, and(eq(root.id, issueRelations.issueId), eq(root.companyId, issueRelations.companyId)))
    .innerJoin(issues, and(eq(issues.id, issueRelations.relatedIssueId), eq(issues.companyId, issueRelations.companyId)))
    .where(and(
      eq(issueRelations.companyId, companyId), eq(issueRelations.type, "blocks"), eq(root.status, "cancelled"),
      notInArray(issues.status, ["done", "cancelled"]), isNull(issues.hiddenAt), isNull(issues.assigneeAgentId),
    ));
  const dependents = new Map<string, Set<string>>();
  for (const { id, dependentId } of edges) {
    const group = dependents.get(id) ?? new Set<string>();
    group.add(dependentId);
    dependents.set(id, group);
  }
  return dependents;
}

function terminalState(
  state: "stalled" | "needs_attention", autoWake: TerminalBlockerAutoWakeState | undefined,
  routing: TerminalBlockerRouting | undefined, providerHold: boolean, now: number, slaMs: number,
): TerminalState {
  if (terminalBlockerRequiresAttention({ state, blockingTreeLive: false }, autoWake, routing, now, slaMs)) {
    if (providerHold) return "suppressed_provider_limit";
    return terminalBlockerManagerEscalationSlaExpired(routing, now, slaMs)
      ? "surfaced_manager_sla_expired" : "surfaced_human_or_unmanaged";
  }
  if (terminalBlockerAutoWakeHoldsCard(autoWake)) {
    return autoWake?.kind === "active" ? "suppressed_auto_wake_active" : "suppressed_auto_wake_pending";
  }
  if (!terminalBlockerRoutesToBoard(routing, now, slaMs)) {
    if (routing && !routing.assigneeUserId && !routing.blocksTasks) return "suppressed_zero_impact";
    if (routing?.managerEscalation?.active) return "suppressed_manager_active";
    return routing?.managerEscalation ? "suppressed_manager_within_sla" : "suppressed_manager_not_escalated";
  }
  throw new Error("Unclassified stranded terminal blocker");
}

async function companyCards(readDb: Db, companyId: string, now: number, slaMs: number) {
  // Defer the full issue service dependency until the first database scrape.
  const { loadBlockedLane } = await import("./attention-source-lanes.js");
  const { blockedWorkCountMap } = await import("./attention.js");
  const readCondition = sql<boolean>`true`;
  const { blockedIssues, countedBlockerAttention } = await loadBlockedLane({
    readDb, companyId, readCondition, dismissals: new Map(), timing: createAttentionReadTiming(),
    summaryOnly: true, countsOnly: false, includeQueues: false, includeApprovals: false,
    includeAllSources: true, includeJoins: false, openDecisionLimit: 1,
  });
  const cards: Card[] = [];
  const owners = new Set<string>();
  const cancelled = await cancelledRoots(readDb, companyId);
  const candidates = new Map<string, { state: "stalled" | "needs_attention"; updatedAt: Date }>();
  let suppressedIntermediateBlockedOwnerCount = 0;
  const defaults = {
    surfaced: true, hasReachableManager: false, managerEscalatedAt: null, managerEscalationAgeSeconds: null,
  };
  for (const issue of blockedIssues) {
    const attention = countedBlockerAttention ? countedBlockerAttention.get(issue.id) : issue.blockerAttention;
    const owner = issue.unblockDescriptor?.owner;
    if ((owner === "board" || (owner && typeof owner === "object" && "userId" in owner))
      && isProspectiveBlockedTransition(issue)) {
      if (hasUnresolvedUpstreamTerminalBlocker(issue.id, attention)) {
        suppressedIntermediateBlockedOwnerCount++;
      } else {
        owners.add(issue.id);
        cards.push({
          ...defaults, dedupKey: `blocked-owner:${issue.id}:${issue.blockedTransitionAt.toISOString()}`,
          cardKind: "blocked_owner", rootIssueId: issue.id, rootIdentifier: issue.identifier,
          blockedTaskCount: 0, ownerKind: owner === "board" ? "unassigned" : "user", escalationState: "leaf_blocked_owner",
        });
      }
    }
    if (!terminalBlockerIsStranded(attention)) continue;
    const id = attention.terminalBlockerIssueId ?? issue.id;
    const current = candidates.get(id);
    if (!current || issue.updatedAt > current.updatedAt) {
      candidates.set(id, { state: attention.state, updatedAt: issue.updatedAt });
    }
  }

  const ids = [...candidates.keys()].filter(id => !owners.has(id) && !cancelled.has(id));
  const metadataIds = [...ids, ...cancelled.keys()];
  const [wakes, routes, holds, metadata, counts] = await Promise.all([
    loadTerminalBlockerAutoWakeStates(readDb, companyId, ids, now),
    loadTerminalBlockerRouting(readDb, companyId, ids, now),
    providerLimitTasks(readDb, companyId, ids),
    readDb.select({ id: issues.id, identifier: issues.identifier, status: issues.status }).from(issues)
      .where(and(eq(issues.companyId, companyId), inArray(issues.id, metadataIds))),
    blockedWorkCountMap(readDb, companyId, [...owners, ...metadataIds], readCondition),
  ]);
  for (const card of cards) card.blockedTaskCount = counts.get(card.rootIssueId) ?? 0;
  for (const { id, identifier, status } of metadata) {
    const blockedTaskCount = counts.get(id) ?? 0;
    const dependents = cancelled.get(id);
    if (dependents) {
      cards.push({
        ...defaults, dedupKey: `cancelled-blocker:${id}`, cardKind: "cancelled_blocker",
        rootIssueId: id, rootIdentifier: identifier, ownerKind: "unassigned", escalationState: "cancelled_blocker",
        blockedTaskCount: Math.max(blockedTaskCount, dependents.size),
      });
      continue;
    }
    const routing = routes.get(id);
    const at = routing?.managerEscalation?.escalatedAt;
    const state = terminalState(candidates.get(id)!.state, wakes.get(id), routing,
      holds.has(id) && status !== "done" && status !== "cancelled", now, slaMs);
    cards.push({
      dedupKey: `blocker:${id}`, cardKind: "terminal_blocker", rootIssueId: id, rootIdentifier: identifier,
      blockedTaskCount, ownerKind: routing?.assigneeUserId ? "user" : routing?.assigneeAgentId ? "agent" : "unassigned",
      hasReachableManager: Boolean(routing?.managerAgentId), escalationState: state, surfaced: state.startsWith("surfaced_"),
      managerEscalatedAt: at == null ? null : new Date(at).toISOString(),
      managerEscalationAgeSeconds: at == null ? null : Math.max(0, Math.floor((now - at) / 1000)),
    });
  }
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { surfaced, rootIssueId } of cards) {
    if (!surfaced) continue;
    if (seen.has(rootIssueId)) duplicates.add(rootIssueId);
    seen.add(rootIssueId);
  }
  return { cards, suppressedIntermediateBlockedOwnerCount, duplicateRootCount: duplicates.size };
}

export async function queryBlockerAttentionSnapshot(db: Db, options: BlockerAttentionMetricsOptions = {}): Promise<BlockerAttentionSnapshot> {
  const now = options.now?.() ?? Date.now();
  const slaMs = options.slaMs ?? resolveBlockerManagerEscalationSlaMs();
  const readDb = createStatementLimitedDb(db, ATTENTION_READ_CONCURRENCY);
  const tenants = await readDb.select({
    companyId: companies.id, company: companies.name, companyPrefix: companies.issuePrefix,
  }).from(companies).orderBy(companies.id);
  const rows: CompanySnapshot[] = [];
  for (const tenant of tenants) {
    rows.push({ ...tenant, ...await companyCards(readDb, tenant.companyId, now, slaMs) });
  }
  return { companies: rows, slaSeconds: slaMs / 1000 };
}

// Explicit projection keeps future loader fields out of logs. Age changes every
// scrape, so fingerprint the escalation instant instead, before truncation.
function logCard(card: Card) {
  return {
    dedupKey: card.dedupKey, cardKind: card.cardKind, rootIssueId: card.rootIssueId,
    rootIdentifier: card.rootIdentifier, blockedTaskCount: card.blockedTaskCount,
    ownerKind: card.ownerKind, hasReachableManager: card.hasReachableManager,
    escalationState: card.escalationState, managerEscalatedAt: card.managerEscalatedAt,
    managerEscalationAgeSeconds: card.managerEscalationAgeSeconds,
  };
}

function createSnapshotLogger(logger: Logger) {
  const last = new Map<string, { fingerprint: string; at: number }>();
  return ({ companies, slaSeconds }: BlockerAttentionSnapshot, now: number) => {
    const current = new Set(companies.map(row => row.companyId));
    for (const id of last.keys()) if (!current.has(id)) last.delete(id);
    for (const row of companies) {
      const { companyId, company, companyPrefix, cards, suppressedIntermediateBlockedOwnerCount, duplicateRootCount } = row;
      const sorted = [...cards].sort((a, b) => a.dedupKey.localeCompare(b.dedupKey));
      const fingerprint = createHash("sha256").update(JSON.stringify({
        company, companyPrefix, slaSeconds, suppressedIntermediateBlockedOwnerCount, duplicateRootCount,
        cards: sorted.map(card => ({ ...logCard(card), surfaced: card.surfaced, managerEscalationAgeSeconds: undefined })),
      })).digest("hex");
      const prior = last.get(companyId);
      if (prior?.fingerprint === fingerprint && now - prior.at < LOG_INTERVAL_MS) continue;

      const surfaced = cards.filter(card => card.surfaced).map(logCard)
        .sort((a, b) => b.blockedTaskCount - a.blockedTaskCount || a.dedupKey.localeCompare(b.dedupKey));
      const suppressed = cards.filter(card => !card.surfaced);
      const escalated = suppressed.filter(card => card.managerEscalatedAt !== null)
        .sort((a, b) => (b.managerEscalationAgeSeconds ?? 0) - (a.managerEscalationAgeSeconds ?? 0)
          || a.rootIssueId.localeCompare(b.rootIssueId));
      logger.info({
        event: "blocker_attention_snapshot", companyId, company, companyPrefix, slaSeconds,
        surfacedCardCount: surfaced.length,
        surfacedByKind: Object.fromEntries(kinds.map(kind => [kind, surfaced.filter(card => card.cardKind === kind).length])),
        suppressedTerminalCount: suppressed.length,
        suppressedByState: Object.fromEntries(suppressedStates.map(state =>
          [state, suppressed.filter(card => card.escalationState === state).length])),
        suppressedIntermediateBlockedOwnerCount, duplicateRootCount,
        cardsTruncated: surfaced.length > LOG_LIMIT, surfacedCards: surfaced.slice(0, LOG_LIMIT),
        managerEscalatedSuppressedTruncated: escalated.length > LOG_LIMIT,
        managerEscalatedSuppressed: escalated.slice(0, LOG_LIMIT).map(card => ({
          rootIssueId: card.rootIssueId, rootIdentifier: card.rootIdentifier, blockedTaskCount: card.blockedTaskCount,
          escalationState: card.escalationState, managerEscalatedAt: card.managerEscalatedAt,
          managerEscalationAgeSeconds: card.managerEscalationAgeSeconds,
        })),
      }, "Blocker attention snapshot");
      last.set(companyId, { fingerprint, at: now });
    }
  };
}

export function registerBlockerAttentionMetrics(
  registry: Registry, db: Db | null, options: BlockerAttentionMetricsOptions = {},
) {
  const load = options.loadSnapshot ?? (db ? () => queryBlockerAttentionSnapshot(db, options) : null);
  if (!load) return;
  const now = options.now ?? Date.now;
  const log = createSnapshotLogger(options.logger ?? defaultLogger);
  let lastSuccess = -Infinity;
  let cached: CompanySnapshot[] = [];
  let pending: Promise<void> | undefined;
  const refresh = () => {
    if (now() - lastSuccess < DEFAULT_REFRESH_INTERVAL_MS) return;
    pending ??= Promise.resolve().then(load).then(snapshot => {
      cached = snapshot.companies;
      lastSuccess = now();
      try {
        log(snapshot, lastSuccess);
      } catch (error) {
        options.onError?.(error);
      }
    }, error => {
      failures.inc();
      options.onError?.(error);
    }).finally(() => { pending = undefined; });
    return pending;
  };

  const failures = new Counter({
    name: "paperclip_attention_blocker_metrics_refresh_failures_total",
    help: "Failed blocker attention snapshot loads.", registers: [registry],
    async collect() { await refresh(); },
  });
  new Gauge({
    name: "paperclip_attention_blocker_metrics_snapshot_timestamp_seconds",
    help: "Unix time of the last successful blocker attention snapshot.", registers: [registry],
    async collect() {
      await refresh();
      this.set(Number.isFinite(lastSuccess) ? lastSuccess / 1000 : 0);
    },
  });

  const companyLabels = ["company_id", "company"];
  const labels = (row: CompanySnapshot) => ({ company_id: row.companyId, company: row.company });
  new Gauge({
    name: "paperclip_attention_blocker_cards", help: "Blocker cards and suppressed terminal candidates.",
    registers: [registry], labelNames: [...companyLabels, "card_kind", "escalation_state", "surfaced"],
    async collect() {
      await refresh();
      this.reset();
      for (const row of cached) {
        const base = labels(row);
        for (const state of [...surfacedStates, ...suppressedStates]) {
          this.set({ ...base, card_kind: "terminal_blocker", escalation_state: state, surfaced: String(state.startsWith("surfaced_")) }, 0);
        }
        this.set({ ...base, card_kind: "blocked_owner", escalation_state: "leaf_blocked_owner", surfaced: "true" }, 0);
        this.set({ ...base, card_kind: "cancelled_blocker", escalation_state: "cancelled_blocker", surfaced: "true" }, 0);
        for (const card of row.cards) {
          this.inc({ ...base, card_kind: card.cardKind, escalation_state: card.escalationState, surfaced: String(card.surfaced) });
        }
      }
    },
  });
  new Gauge({
    name: "paperclip_attention_blocker_blocked_tasks_total", help: "Sum of transitive blocked task counts by card kind and visibility.",
    registers: [registry], labelNames: [...companyLabels, "card_kind", "surfaced"],
    async collect() {
      await refresh();
      this.reset();
      for (const row of cached) {
        const base = labels(row);
        for (const card_kind of kinds) {
          for (const surfaced of ["true", "false"]) this.set({ ...base, card_kind, surfaced }, 0);
        }
        for (const card of row.cards) {
          this.inc({ ...base, card_kind: card.cardKind, surfaced: String(card.surfaced) }, card.blockedTaskCount);
        }
      }
    },
  });
  for (const [name, help, field] of [
    ["paperclip_attention_blocker_suppressed_intermediates", "Intermediate human unblock requests collapsed upstream.", "suppressedIntermediateBlockedOwnerCount"],
    ["paperclip_attention_blocker_duplicate_roots", "Distinct roots surfaced more than once.", "duplicateRootCount"],
  ] as const) {
    new Gauge({
      name, help, registers: [registry], labelNames: companyLabels,
      async collect() {
        await refresh();
        this.reset();
        for (const row of cached) this.set(labels(row), row[field]);
      },
    });
  }
}
