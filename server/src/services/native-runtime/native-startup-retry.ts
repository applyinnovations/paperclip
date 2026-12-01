import { createHash } from "node:crypto";
import { and, desc, eq, gte, inArray, lte, ne, or, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { readProviderFailure, type ProviderFailure } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { infrastructureRetryDelayMs, PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS } from "../system-recovery-state.js";
import { parseProviderQuotaClockReset } from "../provider-quota-reset.js";

/** Categories that report an exhausted account or request allowance. */
export const PROVIDER_LIMIT_CATEGORIES = ["rate_limit", "quota_exhausted"];
/** Run errors that record an exhausted allowance without a typed provider failure. */
export const PROVIDER_LIMIT_ERROR_CODES = ["native_provider_usage_limit", "provider_quota"];
/** Limit evidence older than this is ignored, and no limit holds a retry longer. */
export const NATIVE_PROVIDER_LIMIT_WINDOW_MS = 24 * 60 * 60_000;
const LIMIT_EVIDENCE_ROWS = 20;

type ProviderLimitEvidence = { resetAt: number; resetReported: boolean; category: string; sourceRunId: string | null };

function limitEvidence(failure: ProviderFailure | null, observedAt: Date, sourceRunId: string | null): ProviderLimitEvidence | null {
  if (!failure || !PROVIDER_LIMIT_CATEGORIES.includes(failure.category)) return null;
  const retryAt = failure.retryAt ? Date.parse(failure.retryAt) : Number.NaN;
  if (Number.isFinite(retryAt)) return { resetAt: retryAt, resetReported: true, category: failure.category, sourceRunId };
  // ACP harnesses report the reset only in the provider's own wording.
  const clockReset = parseProviderQuotaClockReset(failure.message, observedAt);
  return clockReset
    ? { resetAt: clockReset.getTime(), resetReported: true, category: failure.category, sourceRunId }
    : { resetAt: observedAt.getTime() + PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS, resetReported: false, category: failure.category, sourceRunId };
}

export type AgentProviderLimitCooldown = {
  /** When the agent's provider allowance is expected to return. */
  resetAt: Date;
  /** False when no reset was reported and the default cooldown applies. */
  resetReported: boolean;
  category: string;
  /** The run whose failure recorded the latest reset. */
  sourceRunId: string | null;
};

/**
 * The latest known provider limit for this agent, from the current failure or
 * from the agent's recent runs. A later successful run clears older evidence.
 *
 * A subscription allowance belongs to the AI connection, not to one agent.
 * With `connectionId`, runs of any agent in the company that used the same
 * connection count too, so one limited run holds every agent bound to it
 * instead of each agent failing once before it waits. Only runs that recorded
 * this connection count, plus the agent's own runs that recorded none (legacy
 * evidence); runs on any other connection are ignored either way.
 */
export async function agentProviderLimitCooldown(db: Db, input: {
  companyId: string;
  /** Null asks about the connection alone, without the agent's legacy evidence. */
  agentId: string | null;
  /** The AI connection the agent is bound to, when the binding names one. */
  connectionId?: string | null;
  /** Excluded from the evidence; the caller supplies its own failure. */
  runId?: string;
  failure?: ProviderFailure | null;
  now: Date;
}): Promise<AgentProviderLimitCooldown | null> {
  if (!input.agentId && !input.connectionId) return null;
  const now = input.now.getTime();
  const latest = limitEvidence(input.failure ?? null, input.now, input.runId ?? null);
  const rows = await db
    .select({
      id: heartbeatRuns.id,
      status: heartbeatRuns.status,
      errorCode: heartbeatRuns.errorCode,
      observedAt: sql<Date>`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`.mapWith(heartbeatRuns.updatedAt),
      providerFailure: sql<unknown>`${heartbeatRuns.resultJson} -> 'providerFailure'`,
      retryNotBefore: sql<string | null>`${heartbeatRuns.resultJson} ->> 'retryNotBefore'`,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, input.companyId),
      input.connectionId
        ? or(
          // Failures and successes are both scoped to this connection: another
          // connection's limit must not hold it, nor its success clear one here.
          sql`${heartbeatRuns.contextSnapshot} -> 'aiConnection' ->> 'connectionId' = ${input.connectionId}`,
          // Legacy evidence: this agent's runs that recorded no connection.
          input.agentId ? and(
            eq(heartbeatRuns.agentId, input.agentId),
            sql`(${heartbeatRuns.contextSnapshot} -> 'aiConnection' ->> 'connectionId') is null`,
          ) : undefined,
        )
        : eq(heartbeatRuns.agentId, input.agentId ?? ""),
      gte(heartbeatRuns.startedAt, new Date(now - NATIVE_PROVIDER_LIMIT_WINDOW_MS)),
      ...(input.runId ? [ne(heartbeatRuns.id, input.runId)] : []),
      or(
        eq(heartbeatRuns.status, "succeeded"),
        inArray(heartbeatRuns.errorCode, PROVIDER_LIMIT_ERROR_CODES),
        inArray(sql<string>`${heartbeatRuns.resultJson} #>> '{providerFailure,category}'`, PROVIDER_LIMIT_CATEGORIES),
      ),
    ))
    .orderBy(desc(sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`))
    .limit(LIMIT_EVIDENCE_ROWS);
  return reduceProviderLimitEvidence(rows, latest, now);
}

type ProviderLimitEvidenceRow = {
  id: string; status: string; errorCode: string | null; observedAt: Date; providerFailure: unknown; retryNotBefore: string | null;
};

/** Newest-first evidence rows to the active limit; a success ends the scan. */
function reduceProviderLimitEvidence(rows: ProviderLimitEvidenceRow[], initial: ProviderLimitEvidence | null, now: number): AgentProviderLimitCooldown | null {
  let latest = initial;
  for (const row of rows) {
    // The provider accepted work after this point, so its allowance was restored.
    if (row.status === "succeeded") break;
    let recorded = limitEvidence(readProviderFailure(row.providerFailure), row.observedAt, row.id);
    if (recorded === null && PROVIDER_LIMIT_ERROR_CODES.includes(row.errorCode ?? "")) {
      const reset = row.retryNotBefore ? Date.parse(row.retryNotBefore) : Number.NaN;
      recorded = Number.isFinite(reset)
        ? { resetAt: reset, resetReported: true, category: "quota_exhausted", sourceRunId: row.id }
        : { resetAt: row.observedAt.getTime() + PROVIDER_LIMIT_DEFAULT_COOLDOWN_MS, resetReported: false, category: "quota_exhausted", sourceRunId: row.id };
    }
    if (recorded && (!latest || recorded.resetAt > latest.resetAt)) latest = recorded;
  }
  if (!latest || latest.resetAt <= now) return null;
  return {
    resetAt: new Date(Math.min(latest.resetAt, now + NATIVE_PROVIDER_LIMIT_WINDOW_MS)),
    resetReported: latest.resetReported,
    category: latest.category,
    sourceRunId: latest.sourceRunId,
  };
}

/**
 * Active limits of many AI connections in one query, keyed by connection id.
 * Same evidence rules as `agentProviderLimitCooldown` with a connection and
 * no agent, so list reads stay constant in the number of connections.
 */
export async function connectionProviderLimitCooldowns(db: Db, input: {
  companyId: string; connectionIds: string[]; now: Date;
}): Promise<Map<string, AgentProviderLimitCooldown>> {
  const result = new Map<string, AgentProviderLimitCooldown>();
  const connectionIds = [...new Set(input.connectionIds)];
  if (!connectionIds.length) return result;
  const now = input.now.getTime();
  const connection = sql`${heartbeatRuns.contextSnapshot} -> 'aiConnection' ->> 'connectionId'`;
  const observedAt = sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`;
  const ranked = db.select({
    id: heartbeatRuns.id,
    status: heartbeatRuns.status,
    errorCode: heartbeatRuns.errorCode,
    observedAt: sql<Date>`${observedAt}`.as("observed_at"),
    providerFailure: sql<unknown>`${heartbeatRuns.resultJson} -> 'providerFailure'`.as("provider_failure"),
    retryNotBefore: sql<string | null>`${heartbeatRuns.resultJson} ->> 'retryNotBefore'`.as("retry_not_before"),
    connectionId: sql<string>`${connection}`.as("connection_id"),
    rank: sql<number>`row_number() over (partition by ${connection} order by ${observedAt} desc)`.as("evidence_rank"),
  }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId),
    inArray(connection, connectionIds),
    gte(heartbeatRuns.startedAt, new Date(now - NATIVE_PROVIDER_LIMIT_WINDOW_MS)),
    or(
      eq(heartbeatRuns.status, "succeeded"),
      inArray(heartbeatRuns.errorCode, PROVIDER_LIMIT_ERROR_CODES),
      inArray(sql<string>`${heartbeatRuns.resultJson} #>> '{providerFailure,category}'`, PROVIDER_LIMIT_CATEGORIES),
    ),
  )).as("ranked");
  const rows = await db.select().from(ranked).where(lte(ranked.rank, LIMIT_EVIDENCE_ROWS)).orderBy(ranked.connectionId, ranked.rank);
  const byConnection = new Map<string, ProviderLimitEvidenceRow[]>();
  for (const row of rows) {
    const list = byConnection.get(row.connectionId) ?? [];
    list.push({ ...row, observedAt: new Date(row.observedAt) });
    byConnection.set(row.connectionId, list);
  }
  for (const [connectionId, evidence] of byConnection) {
    const cooldown = reduceProviderLimitEvidence(evidence, null, now);
    if (cooldown) result.set(connectionId, cooldown);
  }
  return result;
}

/**
 * Schedules a same-run bootstrap retry after a failure that provably came
 * before provider work. The attempt budget stays with the coordinator; this
 * adds exponential backoff and waits out a known provider limit.
 */
export async function planNativeStartupRetry(input: {
  db: Db;
  binding: { companyId: string; agentId: string; runId: string };
  attempt: number;
  retryable: boolean;
  failure: ProviderFailure | null;
  now: Date;
}): Promise<{ nextAttemptAt: Date | null; providerCooldownAt: Date | null }> {
  // Limit evidence only refines the schedule. A failed read must not stop the
  // failure from settling, so the retry falls back to plain backoff.
  const providerCooldownAt = await agentProviderLimitCooldown(input.db, {
    companyId: input.binding.companyId,
    agentId: input.binding.agentId,
    runId: input.binding.runId,
    failure: input.failure,
    now: input.now,
  }).then((cooldown) => cooldown?.resetAt ?? null, (error: unknown) => {
    logger.warn({ err: error, runId: input.binding.runId }, "native provider limit evidence unavailable");
    return null;
  });
  if (!input.retryable) return { nextAttemptAt: null, providerCooldownAt };
  // Persisted with the failure, so a restart keeps the same jitter.
  const sample = createHash("sha256").update(`${input.binding.runId}:${input.attempt}`)
    .digest().readUInt32BE(0) / 0xffffffff;
  const from = Math.max(input.now.getTime(), providerCooldownAt?.getTime() ?? 0);
  return {
    nextAttemptAt: new Date(from + infrastructureRetryDelayMs(input.attempt, sample)),
    providerCooldownAt,
  };
}

export function nativeStartupRetryExhaustedAction(attempts: number, providerCooldownAt: Date | null) {
  return `Provider startup failed on ${attempts} attempts before any provider work began. Automatic retries are stopped.${
    providerCooldownAt ? ` The provider usage limit for this agent is expected to reset at ${providerCooldownAt.toISOString()}.` : ""
  } Check the agent's AI connection and provider usage, then retry the task.`;
}

export function nativeStartupRetryWait(providerCooldownAt: Date | null) {
  return providerCooldownAt ? ` after the provider usage limit resets at ${providerCooldownAt.toISOString()}` : "";
}
