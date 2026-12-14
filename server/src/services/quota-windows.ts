import type { ProviderQuotaResult } from "@paperclipai/shared";
import { redactDiagnosticText } from "@paperclipai/adapter-utils";
import { listServerAdapters } from "../adapters/registry.js";
import { logger } from "../middleware/logger.js";
import { createHash } from "node:crypto";
import { eq, inArray, and } from "drizzle-orm";
import { companies, companySecrets, companySecretVersions, userSecretDefinitions, type Db } from "@paperclipai/db";
import { aiConnectionService } from "./ai-connections.js";
import { aiUsageStore, normalizeCompanySlug } from "./ai-usage-store.js";

const publicError = "Subscription quota is currently unavailable. Check usage with your provider.";
const passiveTelemetryMessage =
  "No current quota report. Check usage from an active authenticated client.";

async function resolveCompanySlug(db: Db, companyId: string): Promise<string> {
  try {
    const [company] = await db
      .select({ issuePrefix: companies.issuePrefix, name: companies.name })
      .from(companies)
      .where(eq(companies.id, companyId));
    return normalizeCompanySlug(company ? { ...company, id: companyId } : { id: companyId });
  } catch {
    return normalizeCompanySlug({ id: companyId });
  }
}

/** Managed connections use their own credentials regardless of where agents run.
 * Never silently substitute the control-plane host's login for a remote account. */
export async function fetchCompanyQuotaWindows(db: Db, companyId: string, userId: string): Promise<ProviderQuotaResult[]> {
  const service = aiConnectionService(db);
  const accounts = await service.quotaAccounts(companyId, userId);
  if (!accounts.length) {
    return ["anthropic", "openai", "google"].map(provider => ({ provider, ok: false,
      accountKey: `unconnected:${companyId}:${provider}`, source: "managed-connection",
      errorFamily: "credentials_unavailable", error: "Connect a subscription account in AI connections to view its quota.", windows: [] }));
  }
  // Read only authorization metadata. Dashboard polling never opens a credential
  // or triggers a client command, even when the previous report has expired.
  const secretIds = accounts.flatMap(row => row.grant.credentialSecretRefs.map(ref => ref.secretId));
  const readRevisions = async (ids: string[]) => ids.length ? await db.select({ id: companySecrets.id, latestVersion: companySecrets.latestVersion, status: companySecrets.status, versionStatus: companySecretVersions.status, versionCreatedAt: companySecretVersions.createdAt, revokedAt: companySecretVersions.revokedAt, definitionId: companySecrets.userSecretDefinitionId, definitionStatus: userSecretDefinitions.status, definitionDeletedAt: userSecretDefinitions.deletedAt })
    .from(companySecrets).leftJoin(companySecretVersions, and(eq(companySecretVersions.secretId, companySecrets.id), eq(companySecretVersions.version, companySecrets.latestVersion))).leftJoin(userSecretDefinitions, and(eq(userSecretDefinitions.id, companySecrets.userSecretDefinitionId), eq(userSecretDefinitions.companyId, companyId))).where(and(eq(companySecrets.companyId, companyId), inArray(companySecrets.id, ids))) : [];
  const revisions = await readRevisions(secretIds);
  const identity = (row: (typeof accounts)[number], metadata: typeof revisions) => ({
    provider: row.summary.provider,
    accountKey: createHash("sha256").update(JSON.stringify([companyId, row.connection.id, row.grant.id,
      row.connection.updatedAt, row.grant.updatedAt,
      row.grant.credentialSecretRefs.map(ref => [ref.secretId, metadata.find(r => r.id === ref.secretId)]),
    ])).digest("hex"),
    accountLabel: row.summary.name, source: "managed-connection",
  });
  const companySlug = await resolveCompanySlug(db, companyId);
  return accounts.map((row): ProviderQuotaResult => {
    const base = identity(row, revisions);
    const definitionUnavailable = row.grant.credentialSecretRefs.some(ref => {
      const revision = revisions.find(value => value.id === ref.secretId);
      return !revision || (revision.status !== "active" || revision.versionStatus !== "current" || revision.revokedAt != null
        || (revision.definitionId && (revision.definitionStatus !== "active" || revision.definitionDeletedAt !== null)));
    });
    if (row.summary.status !== "connected" || !row.grant.credentialSecretRefs.length || definitionUnavailable) {
      return { ...base, ok: false, errorFamily: "credentials_unavailable", error: publicError, windows: [] };
    }
    const observedAfter = Math.max(row.grant.updatedAt.getTime(), ...row.grant.credentialSecretRefs.map(ref =>
      revisions.find(revision => revision.id === ref.secretId)?.versionCreatedAt?.getTime() ?? 0));
    const summary = aiUsageStore.getAccount(base.provider, row.connection.id, companySlug);
    const usable = summary?.windows.filter((window) => window.status === "ok"
      && Date.parse(window.observedAt) >= observedAfter
      && (window.usedPercent != null || window.remainingAmount != null)) ?? [];
    if (!usable.length) {
      return { ...base, ok: false, errorFamily: "passive_telemetry_only", error: passiveTelemetryMessage, windows: [] };
    }
    return {
      ...base,
      source: usable.some(window => window.source === "run") ? "runner_rate_limits" : "usage_check",
      ok: true,
      // This legacy shape has one timestamp. Never make the oldest report
      // look newer because a different period just refreshed.
      capturedAt: new Date(Math.min(...usable.map(window => Date.parse(window.observedAt)))).toISOString(),
      windows: usable.map((window) => ({
        label: window.windowLabel,
        usedPercent: window.usedPercent,
        resetsAt: window.resetAt,
        valueLabel: window.remainingAmount != null ? `${window.remainingAmount} remaining` : null,
        detail: null,
      })),
    };
  });
}

const QUOTA_PROVIDER_TIMEOUT_MS = 20_000;

function providerSlugForAdapterType(type: string): string {
  switch (type) {
    case "claude_local":
      return "anthropic";
    case "codex_local":
      return "openai";
    default:
      return type;
  }
}

/**
 * Asks each registered adapter for its provider quota windows and aggregates the results.
 * Adapters that don't implement getQuotaWindows() are silently skipped.
 * Individual adapter failures are caught and returned as error results rather than
 * letting one provider's outage block the entire response.
 */
export async function fetchAllQuotaWindows(): Promise<ProviderQuotaResult[]> {
  const adapters = listServerAdapters().filter((a) => a.getQuotaWindows != null);

  const settled = await Promise.allSettled(
    adapters.map((adapter) => withQuotaTimeout(adapter.type, Promise.resolve().then(() => adapter.getQuotaWindows!()))),
  );

  return settled.map((result, i) => {
    const adapterType = adapters[i]!.type;
    const quota: ProviderQuotaResult = result.status === "fulfilled" ? result.value : {
      provider: providerSlugForAdapterType(adapterType),
      ok: false,
      error: String(result.reason),
      windows: [],
    };
    if (quota.ok) return { ...quota, error: undefined };
    logger.warn({
      adapterType,
      errorFamily: quota.errorFamily,
      diagnostic: redactDiagnosticText(quota.error ?? "Quota probe failed").slice(0, 2_000),
    }, "Provider subscription quota unavailable");
    return { ...quota, error: "Subscription quota is currently unavailable. Check usage with your provider." };
  });
}

async function withQuotaTimeout(
  adapterType: string,
  task: Promise<ProviderQuotaResult>,
  onTimeout?: () => void,
): Promise<ProviderQuotaResult> {
  let timeoutId: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      task,
      new Promise<ProviderQuotaResult>((resolve) => {
        timeoutId = setTimeout(() => {
          onTimeout?.();
          resolve({
            provider: providerSlugForAdapterType(adapterType),
            ok: false,
            error: `quota polling timed out after ${Math.round(QUOTA_PROVIDER_TIMEOUT_MS / 1000)}s`,
            windows: [],
          });
        }, QUOTA_PROVIDER_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}
