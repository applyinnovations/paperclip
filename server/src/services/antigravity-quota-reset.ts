import { eq } from "drizzle-orm";
import { companies, type Db } from "@paperclipai/db";
import { readProviderFailure, type ProviderFailure } from "@paperclipai/shared";
import { aiUsageStore, normalizeCompanySlug } from "./ai-usage-store.js";
import { logger } from "../middleware/logger.js";

export function recordedConnectionId(context: unknown): string | null {
  const binding = (context as { aiConnection?: { connectionId?: unknown } } | null)?.aiConnection;
  return typeof binding?.connectionId === "string" ? binding.connectionId : null;
}

/** Lazy per evidence scan, including batched connection reads. Never initiate a provider check here. */
export function antigravityResetReader(db: Db, companyId: string, now: Date) {
  let slug: Promise<string | null> | undefined;
  return async (connectionId: string): Promise<number | null> => {
    slug ??= db.select({ issuePrefix: companies.issuePrefix, name: companies.name }).from(companies)
      .where(eq(companies.id, companyId))
      .then(([company]) => company ? normalizeCompanySlug({ ...company, id: companyId }) : null)
      .catch((err: unknown) => {
        logger.warn({ err, companyId }, "Could not resolve company for Antigravity quota");
        return null;
      });
    const companySlug = await slug;
    if (!companySlug) return null;
    const account = aiUsageStore.getAccount("google", connectionId, companySlug);
    let earliest = Infinity;
    for (const window of account?.windows ?? []) {
      if (window.status !== "ok" || !window.windowId.startsWith("google.gemini-") || (window.usedPercent ?? 0) < 99) continue;
      const reset = Date.parse(window.resetAt ?? "");
      if (reset > now.getTime()) earliest = Math.min(earliest, reset);
    }
    return Number.isFinite(earliest) ? earliest : null;
  };
}

export function needsAntigravityReset(failure: ProviderFailure | null) {
  return failure?.provider === "antigravity" && failure.category === "quota_exhausted" && !failure.retryAt;
}

/** Save the known reset with the refusal so it survives usage cache expiry and server restarts. */
export async function withAntigravityReset(
  db: Db, companyId: string, context: unknown, result: Record<string, unknown> | null,
) {
  const failure = readProviderFailure(result?.providerFailure);
  if (!needsAntigravityReset(failure)) return result;
  const connectionId = recordedConnectionId(context);
  if (!connectionId) return result;
  const reset = await antigravityResetReader(db, companyId, new Date())(connectionId);
  return reset ? { ...result, providerFailure: { ...failure, retryAt: new Date(reset).toISOString() } } : result;
}
