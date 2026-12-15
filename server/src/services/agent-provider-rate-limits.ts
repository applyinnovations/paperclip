import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agentRuntimeState, agents, companies, heartbeatRuns } from "@paperclipai/db";
import {
  PROVIDER_RATE_LIMITS_STATE_KEY,
  mergeProviderRateLimitSnapshots,
  providerRateLimitSnapshotFromNotice,
  readProviderRateLimits,
} from "@paperclipai/shared";
import { aiUsageStore, normalizeCompanySlug } from "./ai-usage-store.js";
import { publishLiveEvent } from "./live-events.js";

function extractConnectionIdFromRuntimeConfig(runtimeConfig: unknown): string | null {
  if (!runtimeConfig || typeof runtimeConfig !== "object" || Array.isArray(runtimeConfig)) return null;
  const aiConnection = (runtimeConfig as Record<string, unknown>).aiConnection;
  if (!aiConnection || typeof aiConnection !== "object" || Array.isArray(aiConnection)) return null;
  const record = aiConnection as Record<string, unknown>;
  if ((record.mode === "shared" || record.mode === "delegated") && typeof record.connectionId === "string" && record.connectionId.trim()) {
    return record.connectionId.trim();
  }
  return null;
}

function extractConnectionIdFromContextSnapshot(contextSnapshot: unknown): string | null {
  if (!contextSnapshot || typeof contextSnapshot !== "object" || Array.isArray(contextSnapshot)) return null;
  const selection = (contextSnapshot as Record<string, unknown>).aiRouterSelection;
  if (!selection || typeof selection !== "object" || Array.isArray(selection)) return null;
  const binding = (selection as Record<string, unknown>).binding;
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) return null;
  const connectionId = (binding as Record<string, unknown>).connectionId;
  return typeof connectionId === "string" && connectionId.trim() ? connectionId.trim() : null;
}

/**
 * Keep the latest provider rate-limit snapshot an agent's harness reported.
 * The snapshot is account data the harness observed while running this agent;
 * it lives in the agent's company-scoped runtime state and never drives
 * execution (the provider-limit wait reads typed run failures instead).
 *
 * Also feeds the unified account+window usage store (newest observation wins)
 * so providers like Anthropic (`setup-token` lacking `user:profile`) still
 * populate 5h/7d windows and Prometheus usage metrics from live runs.
 *
 * Safe to repeat: replaying the same notice merges to the same snapshot.
 * Returns true when the stored snapshot changed.
 */
export async function recordAgentProviderRateLimits(
  db: Db,
  binding: { companyId: string; agentId: string; runId?: string },
  event: { eventType: string; payload: Record<string, unknown> },
): Promise<boolean> {
  const next = providerRateLimitSnapshotFromNotice(event.eventType, event.payload);
  if (!next) return false;
  let unifiedMeta: { accountId: string; companySlug: string; snapshot: typeof next } | null = null;
  const changed = await db.transaction(async (tx) => {
    const agent = await tx
      .select({ adapterType: agents.adapterType, runtimeConfig: agents.runtimeConfig })
      .from(agents)
      .where(and(eq(agents.id, binding.agentId), eq(agents.companyId, binding.companyId)))
      .then((rows) => rows[0] ?? null);
    if (!agent) return false;
    const [company] = await tx
      .select({ issuePrefix: companies.issuePrefix, name: companies.name })
      .from(companies)
      .where(eq(companies.id, binding.companyId));
    let accountId = extractConnectionIdFromRuntimeConfig(agent.runtimeConfig);
    if (binding.runId) {
      // The run may have been routed to a different connection, or the
      // agent may have been reconfigured before its notice was delivered.
      const [run] = await tx
        .select({ contextSnapshot: heartbeatRuns.contextSnapshot, responsibleUserId: heartbeatRuns.responsibleUserId })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.companyId, binding.companyId),
          eq(heartbeatRuns.agentId, binding.agentId)));
      if (!run) return false;
      const resolved = run.contextSnapshot?.aiConnection;
      if (resolved && typeof resolved === "object" && !Array.isArray(resolved)) {
        const connection = resolved as Record<string, unknown>;
        if (connection.provider && connection.provider !== next.provider) return false;
        if (connection.responsibleUserId && connection.responsibleUserId !== run.responsibleUserId) return false;
        accountId = typeof connection.connectionId === "string" && connection.connectionId.trim()
          ? connection.connectionId.trim() : null;
      } else {
        accountId = extractConnectionIdFromContextSnapshot(run.contextSnapshot) ?? accountId;
      }
    }
    const companySlug = normalizeCompanySlug(company ? { ...company, id: binding.companyId } : { id: binding.companyId });
    await tx
      .insert(agentRuntimeState)
      .values({ agentId: binding.agentId, companyId: binding.companyId, adapterType: agent.adapterType, stateJson: {} })
      .onConflictDoNothing({ target: agentRuntimeState.agentId });
    // Lock the row so concurrent runs merge in order instead of overwriting.
    const existing = await tx
      .select({ stateJson: agentRuntimeState.stateJson })
      .from(agentRuntimeState)
      .where(and(eq(agentRuntimeState.agentId, binding.agentId), eq(agentRuntimeState.companyId, binding.companyId)))
      .for("update")
      .then((rows) => rows[0] ?? null);
    if (!existing) return false;
    const stored = readProviderRateLimits(existing.stateJson);
    const merged = mergeProviderRateLimitSnapshots(stored, next);
    unifiedMeta = {
      accountId: accountId ?? `agent:${binding.agentId}`,
      companySlug,
      // Never attribute earlier sessions on a different connection to this run.
      snapshot: next,
    };
    if (stored && JSON.stringify(stored) === JSON.stringify(merged)) return false;
    const patch = JSON.stringify({ [PROVIDER_RATE_LIMITS_STATE_KEY]: merged });
    await tx
      .update(agentRuntimeState)
      .set({ stateJson: sql`coalesce(${agentRuntimeState.stateJson}, '{}'::jsonb) || ${patch}::jsonb` })
      .where(and(eq(agentRuntimeState.agentId, binding.agentId), eq(agentRuntimeState.companyId, binding.companyId)));
    return true;
  });
  if (unifiedMeta) {
    try {
      const meta = unifiedMeta as { accountId: string; companySlug: string; snapshot: typeof next };
      aiUsageStore.recordRunObservation({
        provider: meta.snapshot.provider,
        accountId: meta.accountId,
        companySlug: meta.companySlug,
        snapshot: meta.snapshot,
      });
    } catch {
      // Usage store updates must never fail rate-limit recording.
    }
  }
  if (changed) {
    publishLiveEvent({
      companyId: binding.companyId,
      type: "agent.runtime_state.updated",
      payload: { agentId: binding.agentId },
    });
  }
  return changed;
}

/** Runtime state keys that describe the provider account, not the session. */
export function preservedAccountRuntimeState(stateJson: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const snapshot = stateJson?.[PROVIDER_RATE_LIMITS_STATE_KEY];
  return snapshot === undefined ? {} : { [PROVIDER_RATE_LIMITS_STATE_KEY]: snapshot };
}
