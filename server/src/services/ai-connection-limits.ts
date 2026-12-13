import { and, asc, eq, gte, inArray, isNotNull, or, sql } from "drizzle-orm";
import { connectionGrants, heartbeatRuns, toolConnections, type Db } from "@paperclipai/db";
import { aiConnectionMetadataSchema, type AiConnectionBinding } from "@paperclipai/shared";
import { aiConnectionService } from "./ai-connections.js";
import {
  agentProviderLimitCooldown, connectionProviderLimitCooldowns, NATIVE_PROVIDER_LIMIT_WINDOW_MS, PROVIDER_LIMIT_CATEGORIES, PROVIDER_LIMIT_ERROR_CODES,
  type AgentProviderLimitCooldown,
} from "./native-runtime/native-startup-retry.js";
import { logger } from "../middleware/logger.js";
import { quotaHoldNoticeKey } from "./ai-quota-policy.js";

export interface ActivePreemptiveQuotaHold {
  connectionId: string | null;
  connectionName: string;
  accountId: string;
  provider: string;
  windowId: string;
  windowLabel: string;
  usedPercent: number | null;
  projectedUsedPercentAtReset: number | null;
  reason: string | null;
  resetAt: Date;
  resetReported: boolean;
  sourceRunId: string;
  observedAt: Date;
}

/**
 * A subscription allowance belongs to an AI connection. These helpers read the
 * connection's limited state from run evidence (no separate state to drift) and
 * pick a healthy company-shared connection of the same provider to fail over to.
 */
export type AiConnectionLimit = AgentProviderLimitCooldown & { connectionId: string };

/** The connection's active usage limit, or null when it is free to use. */
export async function aiConnectionLimit(db: Db, input: { companyId: string; connectionId: string; now: Date }): Promise<AiConnectionLimit | null> {
  const cooldown = await agentProviderLimitCooldown(db, { companyId: input.companyId, agentId: null, connectionId: input.connectionId, now: input.now });
  return cooldown ? { ...cooldown, connectionId: input.connectionId } : null;
}

/** Active limits for the given connections, keyed by connection id, in one query. */
export async function aiConnectionLimits(db: Db, input: { companyId: string; connectionIds: string[]; now: Date }) {
  const result = new Map<string, AiConnectionLimit>();
  const cooldowns = await connectionProviderLimitCooldowns(db, input).catch((err: unknown) => {
    logger.warn({ err, companyId: input.companyId }, "AI connection limit evidence unavailable");
    return new Map<string, AgentProviderLimitCooldown>();
  });
  for (const [connectionId, cooldown] of cooldowns) result.set(connectionId, { ...cooldown, connectionId });
  return result;
}

/**
 * Every AI connection in the company that is limited now, with what the board
 * needs to show it: one entry per connection and limit window.
 */
export async function listActiveAiConnectionLimits(db: Db, companyId: string, now: Date) {
  const connectionId = sql<string>`${heartbeatRuns.contextSnapshot} -> 'aiConnection' ->> 'connectionId'`;
  const recent = await db.selectDistinct({ connectionId }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId),
    gte(heartbeatRuns.startedAt, new Date(now.getTime() - NATIVE_PROVIDER_LIMIT_WINDOW_MS)),
    isNotNull(connectionId),
    or(
      inArray(heartbeatRuns.errorCode, PROVIDER_LIMIT_ERROR_CODES),
      inArray(sql<string>`${heartbeatRuns.resultJson} #>> '{providerFailure,category}'`, PROVIDER_LIMIT_CATEGORIES),
    ),
  ));
  const limits = await aiConnectionLimits(db, { companyId, connectionIds: recent.map(row => row.connectionId), now });
  if (!limits.size) return [];
  const connections = await db.select({ id: toolConnections.id, name: toolConnections.name })
    .from(toolConnections).where(and(eq(toolConnections.companyId, companyId), inArray(toolConnections.id, [...limits.keys()])));
  const sourceRunIds = [...limits.values()].flatMap(limit => limit.sourceRunId ? [limit.sourceRunId] : []);
  const sources = sourceRunIds.length
    ? await db.select({ id: heartbeatRuns.id, observedAt: sql<Date>`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`.mapWith(heartbeatRuns.updatedAt) })
      .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, sourceRunIds)))
    : [];
  return connections.flatMap(connection => {
    const limit = limits.get(connection.id);
    if (!limit) return [];
    const observedAt = sources.find(row => row.id === limit.sourceRunId)?.observedAt ?? now;
    return [{ ...limit, connectionName: connection.name, observedAt }];
  }).sort((a, b) => a.connectionId.localeCompare(b.connectionId));
}

/**
 * Every active pre-emptive quota hold in the company whose reset is in the
 * future, deduplicated to exactly one entry per `(accountId, windowId, resetAt)`
 * tuple across all agents sharing the connection (APP-6362 / APP-1003).
 */
export async function listActivePreemptiveQuotaHolds(
  db: Db,
  companyId: string,
  now: Date,
): Promise<ActivePreemptiveQuotaHold[]> {
  const rows = await db
    .select({
      runId: heartbeatRuns.id,
      observedAt: sql<Date>`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.updatedAt})`.mapWith(heartbeatRuns.updatedAt),
      connectionId: sql<string | null>`${heartbeatRuns.resultJson} #>> '{providerLimitWait,connectionId}'`,
      accountId: sql<string | null>`${heartbeatRuns.resultJson} #>> '{providerLimitWait,accountId}'`,
      provider: sql<string | null>`${heartbeatRuns.resultJson} #>> '{providerLimitWait,provider}'`,
      windowId: sql<string | null>`${heartbeatRuns.resultJson} #>> '{providerLimitWait,windowId}'`,
      windowLabel: sql<string | null>`${heartbeatRuns.resultJson} #>> '{providerLimitWait,windowLabel}'`,
      usedPercent: sql<string | null>`${heartbeatRuns.resultJson} #>> '{providerLimitWait,usedPercent}'`,
      projectedUsedPercentAtReset: sql<string | null>`${heartbeatRuns.resultJson} #>> '{providerLimitWait,projectedUsedPercentAtReset}'`,
      reason: sql<string | null>`${heartbeatRuns.resultJson} #>> '{providerLimitWait,preemptiveReason}'`,
      resetAt: sql<string | null>`${heartbeatRuns.resultJson} #>> '{providerLimitWait,resetAt}'`,
      resetReported: sql<string | null>`${heartbeatRuns.resultJson} #>> '{providerLimitWait,resetReported}'`,
    })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.errorCode, "provider_limit_wait"),
      gte(heartbeatRuns.createdAt, new Date(now.getTime() - NATIVE_PROVIDER_LIMIT_WINDOW_MS)),
      sql`${heartbeatRuns.resultJson} #>> '{providerLimitWait,preemptive}' = 'true'`,
    ))
    .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id));

  const deduped = new Map<string, Omit<ActivePreemptiveQuotaHold, "connectionName">>();
  const connectionIds = new Set<string>();
  for (const row of rows) {
    if (!row.resetAt) continue;
    const resetMs = Date.parse(row.resetAt);
    if (!Number.isFinite(resetMs) || resetMs <= now.getTime()) continue;
    const accountId = row.accountId ?? row.connectionId;
    if (!accountId) continue;
    const windowId = row.windowId ?? "default";
    const resetDate = new Date(resetMs);
    const key = quotaHoldNoticeKey({ accountId, windowId, resetAt: resetDate });
    if (deduped.has(key)) continue;
    if (row.connectionId) connectionIds.add(row.connectionId);
    const usedPercent = row.usedPercent != null && Number.isFinite(Number(row.usedPercent)) ? Number(row.usedPercent) : null;
    const projected = row.projectedUsedPercentAtReset != null && Number.isFinite(Number(row.projectedUsedPercentAtReset))
      ? Number(row.projectedUsedPercentAtReset)
      : null;
    deduped.set(key, {
      connectionId: row.connectionId,
      accountId,
      provider: row.provider ?? "ai",
      windowId,
      windowLabel: row.windowLabel ?? windowId,
      usedPercent,
      projectedUsedPercentAtReset: projected,
      reason: row.reason,
      resetAt: resetDate,
      resetReported: row.resetReported !== "false",
      sourceRunId: row.runId,
      observedAt: row.observedAt ?? now,
    });
  }

  if (!deduped.size) return [];
  const connections = connectionIds.size
    ? await db
      .select({ id: toolConnections.id, name: toolConnections.name })
      .from(toolConnections)
      .where(and(eq(toolConnections.companyId, companyId), inArray(toolConnections.id, [...connectionIds])))
    : [];
  const nameById = new Map(connections.map((c) => [c.id, c.name]));

  return [...deduped.values()]
    .map((entry) => ({
      ...entry,
      connectionName: (entry.connectionId ? nameById.get(entry.connectionId) : null) ?? `${entry.provider} account`,
    }))
    .sort((a, b) => `${a.accountId}:${a.windowId}`.localeCompare(`${b.accountId}:${b.windowId}`));
}

async function sharedConnectionRows(db: Db, companyId: string) {
  return db.select({ connection: toolConnections, grant: connectionGrants })
    .from(toolConnections)
    .innerJoin(connectionGrants, and(eq(connectionGrants.companyId, toolConnections.companyId), eq(connectionGrants.connectionId, toolConnections.id)))
    .where(and(
      eq(toolConnections.companyId, companyId),
      eq(toolConnections.connectionPurpose, "ai"),
      eq(toolConnections.enabled, true),
      eq(toolConnections.status, "active"),
      eq(connectionGrants.kind, "organization"),
      eq(connectionGrants.status, "active"),
    ))
    .orderBy(asc(toolConnections.createdAt), asc(toolConnections.id), asc(connectionGrants.id));
}

/**
 * Company-shared connections of the same provider and method as `connectionId`
 * that are not limited, in a stable order. Custom provider routing never fails
 * over: that would change the endpoint implicitly.
 */
async function failoverCandidates(db: Db, input: { companyId: string; connectionId: string; provider?: string; method?: string; now?: Date }) {
  const now = input.now ?? new Date();
  const rows = await sharedConnectionRows(db, input.companyId);
  let provider = input.provider, method = input.method;
  if (!provider || !method) {
    const [source] = await db.select({ config: toolConnections.config }).from(toolConnections)
      .where(and(eq(toolConnections.companyId, input.companyId), eq(toolConnections.id, input.connectionId)));
    const metadata = aiConnectionMetadataSchema.safeParse(source?.config.ai);
    if (!metadata.success || metadata.data.routing) return [];
    provider = metadata.data.provider; method = metadata.data.method;
  }
  const matching = rows.filter(row => {
    if (row.connection.id === input.connectionId) return false;
    const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
    return metadata.success && !metadata.data.routing && metadata.data.provider === provider && metadata.data.method === method;
  });
  const limited = await aiConnectionLimits(db, { companyId: input.companyId, connectionIds: matching.map(row => row.connection.id), now });
  return matching.filter(row => !limited.has(row.connection.id));
}

/** Ids of the unlimited company-shared connections a limited connection could fail over to. */
export async function sameProviderConnectionIds(db: Db, input: { companyId: string; connectionId: string; now?: Date }) {
  return [...new Set((await failoverCandidates(db, input)).map(row => row.connection.id))];
}

/**
 * The first unlimited company-shared connection of the same provider and
 * method that this agent may use. Only shared bindings fail over: a personal
 * (delegated) account is never swapped for someone else's. Every candidate
 * passes the same authorization as a configured binding.
 */
export async function selectAiConnectionFailover(db: Db, input: {
  companyId: string;
  agentId: string;
  userId: string | null;
  adapterType: string;
  binding: AiConnectionBinding;
  config: Record<string, unknown>;
  now: Date;
}): Promise<{ binding: Extract<AiConnectionBinding, { mode: "shared" }>; connectionName: string } | null> {
  const source = input.binding;
  if (source.mode !== "shared") return null;
  const service = aiConnectionService(db);
  const candidates = await failoverCandidates(db, {
    companyId: input.companyId, connectionId: source.connectionId, provider: source.provider, method: source.method, now: input.now,
  });
  for (const { connection, grant } of candidates) {
    const binding = { mode: "shared" as const, provider: source.provider, method: source.method, connectionId: connection.id, grantId: grant.id };
    try {
      await service.select({
        companyId: input.companyId, agentId: input.agentId, userId: input.userId, adapterType: input.adapterType, binding,
        model: input.config.model, runnerProvider: input.config.provider, acpxAgent: input.config.acpxAgent,
      });
      return { binding, connectionName: connection.name };
    } catch {
      // Not permitted, unhealthy, or incompatible for this agent; try the next.
    }
  }
  return null;
}
