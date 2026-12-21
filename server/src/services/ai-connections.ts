import { lastSubscriptionActivitySeconds } from "./ai-usage-activity.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { notifyLoginSessionChanged } from "./login-cleanup-notifications.js";
import type { ConnectionManagementContext } from "./connection-management.js";
import { WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE } from "@paperclipai/adapter-utils/workspace-restore-merge";
import { withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import { syncConnectionCredentialBindings } from "./connection-credential-bindings.js";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, ne, or } from "drizzle-orm";
import {
  type Db,
  authUsers,
  adapterAuthSessions,
  aiProviderDefaults,
  agents,
  companies,
  companySecretVersions,
  companyMemberships,
  companySecrets,
  userSecretDefinitions,
  connectionGrants,
  connectionGrantMembers,
  plugins,
  toolApplications,
  toolConnections,
  toolConnectionInstalls,
} from "@paperclipai/db";
import {
  AI_CONNECTION_CAPABILITIES,
  decisionProviderForConnection,
  aiConnectionCatalogSlug,
  getAppStoreDefinition,
  aiConnectionMetadataSchema,
  aiSubscriptionNeedsIsolatedLogin,
  isAiConnectionCompatible,
  isPassiveOnlyAiUsageProvider,
  supportsAiConnectionUsage,
  supportsBackgroundAiUsagePolling,
  type AiConnectionBinding,
  type AiConnectionAttribution,
  type AiConnectionMetadata,
  type AiManagedConnectionSummary,
  type AiConnectionAccountIdentity,
  type AiConnectionUsage,
  type AiUnifiedAccountUsageSummary,
  type CreateAiConnection,
  type AiConnectionLoginIntent,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { aiConnectionConfigurationFailure, aiConnectionCredentialNotSharedFailure } from "./ai-connection-configuration-failure.js";
import { assertCompanyAiBillingPolicyAllowsConnection, getCompanyAiBillingPolicy } from "./ai-billing-policy.js";
import { quotaCredentialRecovery, quotaCredentialHash } from "./quota-credential-recovery.js";
import { prepareAntigravityCredentialRecovery } from "./native-runtime/antigravity-runner-credentials.js";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { secretService } from "./secrets.js";
import type { ActiveQuotaTarget } from "./active-subscription-usage.js";
import { subscriptionReader } from "./runner-subscription-reads.js";
import {
  subscriptionUsageFromSnapshot, aiConnectionUsageCache, aiConnectionUsageCacheKey,
  probeAiConnectionUsage, probeAiConnectionUsageDetailed, usageErrorDiagnostics, type UsageCheckDiagnostics,
} from "./ai-connection-usage.js";
import { aiUsageStore, normalizeCompanySlug, unifiedAccountToLastGood, unifiedAccountToPassiveUsage } from "./ai-usage-store.js";
import { probeAiAccountIdentity } from "./ai-account-identity.js";
import { emitModelConnectedAfterCommit } from "./product-telemetry.js";

type UsageTarget = Pick<AiConnectionUsage, "provider" | "method" | "connectionId" | "grantId">;

export function warnUsageCheckFailure(
  { provider, method, connectionId, grantId }: UsageTarget,
  companySlug: string,
  checkKind: "manual" | "background",
  { status, errorCode }: Pick<AiConnectionUsage, "status" | "errorCode">,
  { httpStatus, retryAfterMs, causeName, causeCode }: UsageCheckDiagnostics = {},
) {
  if ((status !== "error" && status !== "unavailable") || errorCode === "unsupported"
    || errorCode === "passive_telemetry_only" || errorCode === "connection_unavailable") return;
  // Never spread a probe result or target here. They can include a credential or provider text.
  logger.warn({
    provider, method, companySlug, connectionId, grantId, checkKind, status, errorCode,
    httpStatus, retryAfterMs, causeName, causeCode,
  }, "AI usage check failed");
}

function recordUsageCheck(
  usage: AiConnectionUsage,
  companySlug: string,
  checkKind: "manual" | "background",
  diagnostics: UsageCheckDiagnostics,
) {
  const recorded = aiUsageStore.recordCheckObservation({
    provider: usage.provider, accountId: usage.connectionId, companySlug, usage,
  });
  // The store ignores checks older than its latest observation.
  if (recorded?.lastCheckAt === usage.checkedAt) {
    warnUsageCheckFailure(usage, companySlug, checkKind, usage, diagnostics);
  }
}

/** Same human audience displayed by the existing Connections identity controls. */
function canUseCredential(
  grant: { kind: string; subjectUserId: string | null },
  userId: string | null,
  audience: { subjectType: string; subjectId: string }[],
) {
  if (!userId) return false;
  if (grant.kind === "user") return grant.subjectUserId === userId;
  return grant.kind === "organization" && (
    audience.length === 0 || audience.some((member) => member.subjectType === "user" && member.subjectId === userId)
  );
}

export function aiConnectionService(db: Db) {
  const secrets = secretService(db);
  async function membership(companyId: string, userId: string | null) {
    if (!userId) return false;
    return Boolean(
      (
        await db
          .select({ id: companyMemberships.id })
          .from(companyMemberships)
          .where(
            and(
              eq(companyMemberships.companyId, companyId),
              eq(companyMemberships.principalType, "user"),
              eq(companyMemberships.principalId, userId),
              eq(companyMemberships.status, "active"),
            ),
          )
          .limit(1)
      )[0],
    );
  }
  async function rows(companyId: string) {
    return db
      .select({ connection: toolConnections, grant: connectionGrants })
      .from(toolConnections)
      .innerJoin(
        connectionGrants,
        and(
          eq(connectionGrants.companyId, toolConnections.companyId),
          eq(connectionGrants.connectionId, toolConnections.id),
        ),
      )
      .where(
        and(
          eq(toolConnections.companyId, companyId),
          eq(toolConnections.connectionPurpose, "ai"),
        ),
      );
  }
  // Reports in the passive store are connection-scoped. Never expose an
  // owner's quota data through a second grant for the same connection.
  function soleQuotaOwner(
    grant: typeof connectionGrants.$inferSelect,
    userId: string,
    accounts: Awaited<ReturnType<typeof rows>>,
    members: Array<Pick<typeof connectionGrantMembers.$inferSelect, "grantId" | "subjectType" | "subjectId">>,
  ) {
    if (grant.createdByUserId !== userId || grant.revokedAt || grant.status !== "active") return false;
    if (accounts.some(({ grant: other }) => other.connectionId === grant.connectionId
      && other.id !== grant.id && other.status === "active")) return false;
    if (grant.kind === "user") return grant.subjectUserId === userId;
    const audience = members.filter(m => m.grantId === grant.id);
    return grant.kind === "organization" && audience.length === 1
      && audience[0]?.subjectType === "user" && audience[0].subjectId === userId;
  }
  // The three persisted IDs are UUIDs. Exact equality rejects lists, partial
  // IDs and wildcards. Older images accept only "true", so rollback stays off.
  function googlePilotEnabled(grant: typeof connectionGrants.$inferSelect) {
    return process.env.PAPERCLIP_ANTIGRAVITY_USAGE_PILOT === "scoped-v1"
      && process.env.PAPERCLIP_ANTIGRAVITY_USAGE_PILOT_SCOPE === [grant.companyId, grant.connectionId, grant.id].join(":");
  }
  async function list(
    companyId: string,
    userId: string,
    _agentId?: string,
  ): Promise<AiManagedConnectionSummary[]> {
    return visibleAccounts(companyId, userId, "connections");
  }
  async function visibleAccounts(companyId: string, userId: string, purpose: "connections" | "usage") {
    const [accounts, defaults, members, owners] = await Promise.all([
      rows(companyId),
      db.select({ grantId: aiProviderDefaults.grantId }).from(aiProviderDefaults)
        .where(and(eq(aiProviderDefaults.companyId, companyId), eq(aiProviderDefaults.userId, userId))),
      db.select({ grantId: connectionGrantMembers.grantId, subjectType: connectionGrantMembers.subjectType, subjectId: connectionGrantMembers.subjectId })
        .from(connectionGrantMembers)
        .innerJoin(connectionGrants, and(eq(connectionGrants.companyId, connectionGrantMembers.companyId), eq(connectionGrants.id, connectionGrantMembers.grantId), eq(connectionGrants.kind, "organization")))
        .innerJoin(toolConnections, and(eq(toolConnections.companyId, connectionGrants.companyId), eq(toolConnections.id, connectionGrants.connectionId), eq(toolConnections.connectionPurpose, "ai")))
        .where(eq(connectionGrantMembers.companyId, companyId)),
      db.select({ id: authUsers.id, name: authUsers.name }).from(authUsers)
        .innerJoin(companyMemberships, and(eq(companyMemberships.principalId, authUsers.id), eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"))),
    ]);
    const membersByGrantId = new Map<string, Array<{ subjectType: string; subjectId: string }>>();
    for (const member of members) {
      const bucket = membersByGrantId.get(member.grantId);
      if (bucket) bucket.push(member);
      else membersByGrantId.set(member.grantId, [member]);
    }
    const defaultGrantIds = new Set(defaults.map((d) => d.grantId));
    const ownerNames = new Map(owners.map((owner) => [owner.id, owner.name]));
    return accounts.flatMap(({ connection, grant }) => {
      const metadata = aiConnectionMetadataSchema.safeParse(
        connection.config.ai,
      );
      if (!metadata.success) return [];
      if (purpose === "usage" && metadata.data.provider === "google" && metadata.data.method === "subscription"
        && !soleQuotaOwner(grant, userId, accounts, members)) return [];
      const needsReconnect = aiSubscriptionNeedsIsolatedLogin(connection.config);
      if (!canUseCredential(grant, userId, membersByGrantId.get(grant.id) ?? []))
        return [];
      return [
        {
          id: connection.id,
          grantId: grant.id,
          companyId,
          ...metadata.data,
          ...(metadata.data.provider === "google" && metadata.data.method === "subscription" && !metadata.data.routing
            ? { usePaidCredits: metadata.data.usePaidCredits !== false }
            : {}),
          usageProbeSupported: supportsAiConnectionUsage(metadata.data.provider, metadata.data.method, metadata.data.routing),
          name: connection.name,
          accountLabel: grant.providerTenant?.name,
          ...(needsReconnect ? { unavailableReason: "Reconnect with a separate sign-in to protect your existing terminal login." } : {}),
          ownership:
            grant.kind === "user" ? ("personal" as const) : ("shared" as const),
          ownerUserId: grant.subjectUserId ?? undefined,
          ownerName:
            (grant.subjectUserId ? ownerNames.get(grant.subjectUserId) : undefined) ??
            (grant.subjectUserId === userId ? "You" : "Account owner"),
          isDefault: defaultGrantIds.has(grant.id),
          status:
            grant.status === "revoked"
              ? ("revoked" as const)
              : grant.status === "expired"
                ? ("expired" as const)
                : grant.status !== "active" ||
                    !connection.enabled ||
                    connection.status !== "active" ||
                    connection.healthStatus !== "ok" || needsReconnect
                  ? ("needs_attention" as const)
                  : ("connected" as const),
        },
      ];
    }).sort((a, b) => a.id.localeCompare(b.id) || a.grantId.localeCompare(b.grantId));
  }
  async function setDefault(
    companyId: string,
    userId: string,
    grantId: string,
  ) {
    /** The grant that was the default before this change, if any. */
    return db.transaction(async (tx) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.connection, companyId);
      const [row] = await tx
        .select({ connection: toolConnections, grant: connectionGrants })
        .from(connectionGrants)
        .innerJoin(
          toolConnections,
          eq(toolConnections.id, connectionGrants.connectionId),
        )
        .where(
          and(
            eq(connectionGrants.companyId, companyId),
            eq(connectionGrants.id, grantId),
            eq(connectionGrants.subjectUserId, userId),
            eq(connectionGrants.kind, "user"),
          ),
        )
        .for("update");
      if (!row)
        throw forbidden("Only the owner can choose their personal default");
      if (
        row.connection.connectionPurpose !== "ai" ||
        row.grant.status !== "active" ||
        !row.connection.enabled ||
        row.connection.healthStatus !== "ok"
      )
        throw unprocessable(
          "Reconnect this account before making it your default",
        );
      const metadata = aiConnectionMetadataSchema.parse(row.connection.config.ai);
      if (metadata.routing) throw unprocessable("Custom providers use an explicit connection selection on the agent.");
      const [previous] = await tx.select({ grantId: aiProviderDefaults.grantId }).from(aiProviderDefaults).where(and(
        eq(aiProviderDefaults.companyId, companyId), eq(aiProviderDefaults.userId, userId),
        eq(aiProviderDefaults.provider, metadata.provider),
      ));
      await tx.insert(aiProviderDefaults)
        .values({ companyId, userId, provider: metadata.provider, grantId })
        .onConflictDoUpdate({
          target: [aiProviderDefaults.companyId, aiProviderDefaults.userId, aiProviderDefaults.provider],
          set: { grantId, updatedAt: new Date() },
        });
      return { previousGrantId: previous?.grantId ?? null };
    });
  }
  async function readableAccount(companyId: string, userId: string, connectionId: string, grantId?: string) {
    if (!(await membership(companyId, userId))) throw forbidden("An active company member is required");
    const accounts = await rows(companyId);
    const candidates = accounts.filter((row) => row.connection.id === connectionId && (!grantId || row.grant.id === grantId));
    const audience = await db.select().from(connectionGrantMembers).where(eq(connectionGrantMembers.companyId, companyId));
    const visible = candidates.filter(({ grant }) => canUseCredential(grant, userId, audience.filter((member) => member.grantId === grant.id)));
    if (!visible.length) throw notFound("AI connection not found");
    if (visible.length > 1) throw unprocessable("Choose a credential grant for this account check");
    const row = visible[0]!;
    const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
    if (!metadata.success) throw notFound("AI connection not found");
    const soleOwner = metadata.data.method === "subscription" && !metadata.data.routing
      && soleQuotaOwner(row.grant, userId, accounts, audience);
    return { row, metadata: metadata.data, soleOwner, googleOwner: metadata.data.provider === "google" && soleOwner };
  }
  /** Check access without reading or decrypting a subscription credential. */
  async function subscriptionAccess(companyId: string, userId: string, row: Awaited<ReturnType<typeof rows>>[number]) {
    const ref = row.grant.credentialSecretRefs.find((r) => r.configPath === "ai.credential");
    if (!ref) return null;
    const [secret] = await db.select({
      id: companySecrets.id, version: companySecrets.latestVersion, epoch: companySecrets.aiSessionEpoch,
      status: companySecrets.status, scope: companySecrets.scope, owner: companySecrets.ownerUserId,
      versionStatus: companySecretVersions.status, versionCreatedAt: companySecretVersions.createdAt, revokedAt: companySecretVersions.revokedAt,
      definitionStatus: userSecretDefinitions.status, deletedAt: userSecretDefinitions.deletedAt,
    }).from(companySecrets)
      .innerJoin(companySecretVersions, and(eq(companySecretVersions.secretId, companySecrets.id),
        eq(companySecretVersions.version, companySecrets.latestVersion)))
      .leftJoin(userSecretDefinitions, and(eq(userSecretDefinitions.id, companySecrets.userSecretDefinitionId),
        eq(userSecretDefinitions.companyId, companyId)))
      .where(and(eq(companySecrets.companyId, companyId), eq(companySecrets.id, ref.secretId)));
    if (!secret || secret.status !== "active" || secret.versionStatus !== "current" || secret.revokedAt
      || (typeof ref.versionSelector === "number" && ref.versionSelector !== secret.version)
      || (row.grant.kind === "user"
        ? secret.scope !== "user" || secret.owner !== userId || secret.definitionStatus !== "active" || secret.deletedAt
        : secret.scope !== "company")) return null;
    return {
      observedAfter: Math.max(row.grant.updatedAt.getTime(), secret.versionCreatedAt.getTime()),
      accountIdentity: `${row.grant.id}:${userId}:${secret.id}:${secret.epoch}`,
      cacheKey: aiConnectionUsageCacheKey({ companyId, grantId: row.grant.id, secretId: secret.id,
        secretVersion: secret.version, grantUpdatedAt: row.grant.updatedAt }),
    };
  }

  async function stillAuthorized(companyId: string, userId: string, connectionId: string, grantId: string, key: string, googlePilot = false, target?: ActiveQuotaTarget) {
    const { row, googleOwner, soleOwner, metadata } = await readableAccount(companyId, userId, connectionId, grantId);
    if (target && (!target.active() || !soleOwner || metadata.provider !== target.provider)) return false;
    const access = await subscriptionAccess(companyId, userId, row);
    if (!access || access.cacheKey !== key || (target && access.accountIdentity !== target.accountIdentity)) return false;
    return row.grant.status === "active" && row.connection.enabled && row.connection.status === "active"
      && row.connection.healthStatus === "ok" && !aiSubscriptionNeedsIsolatedLogin(row.connection.config)
      && (!googlePilot || (googleOwner && googlePilotEnabled(row.grant))) && (!target || target.active());
  }
  /** The shared usage cache key: one grant at its current credential version. */
  async function usageCacheKey(companyId: string, grant: { id: string; updatedAt: Date; credentialSecretRefs: Array<{ secretId: string; configPath: string }> }) {
    const ref = grant.credentialSecretRefs.find((r) => r.configPath === "ai.credential");
    const [secret] = ref ? await db.select({ version: companySecrets.latestVersion }).from(companySecrets)
      .where(and(eq(companySecrets.companyId, companyId), eq(companySecrets.id, ref.secretId))) : [];
    return aiConnectionUsageCacheKey({ companyId, grantId: grant.id, secretId: ref?.secretId ?? null, secretVersion: secret?.version ?? null, grantUpdatedAt: grant.updatedAt });
  }
  /** The cached usage result for a grant, if one is current; never calls the provider. */
  async function cachedUsage(companyId: string, grantId: string): Promise<AiConnectionUsage | undefined> {
    const [grant] = await db.select().from(connectionGrants).where(and(eq(connectionGrants.companyId, companyId), eq(connectionGrants.id, grantId)));
    return grant ? aiConnectionUsageCache.peek(await usageCacheKey(companyId, grant)) : undefined;
  }
  async function companySlugFor(companyId: string): Promise<string> {
    const [company] = await db
      .select({ issuePrefix: companies.issuePrefix, name: companies.name })
      .from(companies)
      .where(eq(companies.id, companyId));
    return normalizeCompanySlug(company ? { ...company, id: companyId } : { id: companyId });
  }
  /** Use only the exact admitted client, under the sole grant creator's current permissions. */
  async function refreshActiveQuota(target: ActiveQuotaTarget) {
    if (!target.active()) return null;
    const [grant] = await db.select({ owner: connectionGrants.createdByUserId }).from(connectionGrants)
      .where(and(eq(connectionGrants.companyId, target.companyId), eq(connectionGrants.connectionId, target.connectionId),
        eq(connectionGrants.id, target.grantId), eq(connectionGrants.status, "active")));
    if (!grant?.owner || !target.active()) return null;
    return probeUsage(target.companyId, grant.owner, target.connectionId, target.grantId, target);
  }
  /**
   * On-demand account observation for either runner; never probes ambient CLI auth.
   * Reads through the shared usage cache, so callers share provider calls and backoff.
   */
  async function probeUsage(companyId: string, userId: string, connectionId: string, grantId?: string, target?: ActiveQuotaTarget): Promise<AiConnectionUsage> {
    const { row, metadata, googleOwner, soleOwner } = await readableAccount(companyId, userId, connectionId, grantId);
    const identity = { connectionId: row.connection.id, grantId: row.grant.id, ...metadata };
    const empty = { ...identity, checkedAt: new Date().toISOString(), source: null, planType: null, limits: [], overage: null };
    if ((target && (!target.active() || !soleOwner || metadata.provider !== target.provider))
      || row.grant.status !== "active" || !row.connection.enabled || row.connection.status !== "active" ||
      row.connection.healthStatus !== "ok" || aiSubscriptionNeedsIsolatedLogin(row.connection.config)) {
      return { ...empty, status: "unavailable", errorCode: "connection_unavailable", message: "Reconnect or enable this AI connection before checking usage." };
    }
    if (!supportsAiConnectionUsage(metadata.provider, metadata.method, metadata.routing)) {
      return { ...identity, ...await probeAiConnectionUsage(metadata, "") };
    }
    const companySlug = await companySlugFor(companyId);
    if (metadata.method === "subscription" && (metadata.provider === "google" || metadata.provider === "openai"
      || metadata.provider === "anthropic")) {
      const access = await subscriptionAccess(companyId, userId, row);
      const unavailable: AiConnectionUsage = { ...empty, status: "unavailable", errorCode: "connection_unavailable",
        message: "Reconnect this AI connection before checking usage." };
      if (!access || metadata.routing || (metadata.provider === "google" && !googleOwner)
        || (target && (!target.active() || access.accountIdentity !== target.accountIdentity))) return unavailable;
      const summary = aiUsageStore.getAccount(metadata.provider, connectionId, companySlug);
      const current = summary && Date.parse(summary.lastObservedAt ?? "") >= access.observedAfter
        ? { ...summary, ...(Date.parse(summary.planObservedAt ?? "") >= access.observedAfter
          ? {} : { planType: null, planObservedAt: null }), windows: summary.windows.filter((window) => Date.parse(window.observedAt) >= access.observedAfter) } : null;
      const passive = unifiedAccountToPassiveUsage(identity, current);
      const missing: AiConnectionUsage = {
        ...empty, status: "unavailable", errorCode: "passive_telemetry_only",
        message: "No current quota report from an active authenticated client.",
        lastGood: unifiedAccountToLastGood(current),
      };
      if (metadata.provider === "anthropic"
        || (metadata.provider === "google" && !googlePilotEnabled(row.grant))) {
        return passive ?? missing;
      }
      const provider = metadata.provider;
      const binding = { companyId, provider, accountIdentity: access.accountIdentity } as const;
      const reader = subscriptionReader(binding);
      if (!reader) return passive ?? missing;
      // Owner refreshes share the manual check's cache and backoff. Pool routing
      // has a separate cache and cannot initiate a session refresh.
      const authorized = () => stillAuthorized(companyId, userId, connectionId, row.grant.id, access.cacheKey, provider === "google", target);
      let rechecked = false;
      const result = await aiConnectionUsageCache.observe(JSON.stringify(["manual", userId, access.cacheKey]), async (signal) => {
        let usage: AiConnectionUsage;
        let retryAfterMs: number | null = null;
        let diagnostics: UsageCheckDiagnostics = {};
        try {
          if (target && !target.active()) return { usage: unavailable, retryAfterMs: null };
          const snapshot = await reader.readSubscriptionQuota?.(signal);
          signal.throwIfAborted();
          usage = snapshot?.windows.length
            ? subscriptionUsageFromSnapshot(identity, snapshot)
            : { ...empty, status: "unavailable", errorCode: "provider_unavailable", message: "The active client did not return a quota report." };
        } catch (error) {
          signal.throwIfAborted();
          diagnostics = usageErrorDiagnostics(error);
          const failure = error as { code?: unknown; retryAfterMs?: unknown } | null;
          const code = failure?.code;
          const errorCode = code === "authentication_required" || code === "permission_denied" || code === "rate_limited"
            ? code : "provider_unavailable";
          if (errorCode === "rate_limited" && typeof failure?.retryAfterMs === "number"
            && Number.isFinite(failure.retryAfterMs)) retryAfterMs = failure.retryAfterMs;
          usage = { ...empty, status: "unavailable", errorCode, message: "The active client could not report quota." };
        }
        if (!await authorized()) {
          return { usage: unavailable, retryAfterMs: null };
        }
        signal.throwIfAborted();
        rechecked = true;
        recordUsageCheck(usage, companySlug, target ? "background" : "manual", { ...diagnostics, retryAfterMs });
        return { usage, retryAfterMs };
      });
      // Cache hits and joined requests skip this caller's callback.
      if ((target || provider === "google") && !rechecked && !await authorized()) return unavailable;
      return result.status !== "ok" && result.errorCode !== "connection_unavailable" && !result.lastGood ? { ...result, lastGood: missing.lastGood } : result;
    }
    // Authorization above runs on every call; only the provider check is shared.
    const result = await aiConnectionUsageCache.observe(await usageCacheKey(companyId, row.grant), async (signal) => {
      const value = await credential(row);
      // The credential wait may outlast the check's deadline; never probe after it.
      signal.throwIfAborted();
      const result = await probeAiConnectionUsageDetailed(metadata, value, { signal });
      signal.throwIfAborted();
      const usage = { ...identity, ...result.usage };
      recordUsageCheck(usage, companySlug, "manual", result);
      return { usage, retryAfterMs: result.retryAfterMs };
    });
    if (result.status !== "ok" && !result.lastGood) {
      const fallbackLastGood = unifiedAccountToLastGood(
        aiUsageStore.getAccount(metadata.provider, row.connection.id, companySlug),
      );
      if (fallbackLastGood) return { ...result, lastGood: fallbackLastGood };
    }
    return result;
  }
  /** Unified account + window usage summary (merging on-demand checks and runner run reports). */
  async function usageSummary(companyId: string, userId: string): Promise<AiUnifiedAccountUsageSummary[]> {
    if (!(await membership(companyId, userId))) throw forbidden("An active company member is required");
    const companySlug = await companySlugFor(companyId);
    const visible = (await visibleAccounts(companyId, userId, "usage")).filter((row) => row.status === "connected");
    const accounts = aiUsageStore.listAccounts({ companySlug }).filter((account) =>
      visible.some(row => row.id === account.accountId && row.provider === account.provider));
    if (!accounts.some(account => account.planType)) return accounts;
    const grants = await rows(companyId);
    return Promise.all(accounts.map(async account => {
      if (!account.planType) return account;
      const candidates = grants.filter(row => row.connection.id === account.accountId && row.grant.status === "active");
      if (candidates.length === 1 && visible.some(row => row.grantId === candidates[0]!.grant.id)) {
        const access = await subscriptionAccess(companyId, userId, candidates[0]!);
        if (access && Date.parse(account.planObservedAt ?? "") >= access.observedAfter) return account;
      }
      return { ...account, planType: null, planObservedAt: null };
    }));
  }
  /**
   * Lists active, healthy AI connections across all companies whose provider
   * supports usage checks. Used by the background usage poller.
   */
  async function listUsageTargets() {
    const joined = await db
      .select({
        grant: connectionGrants,
        connection: toolConnections,
        companyIssuePrefix: companies.issuePrefix,
        companyName: companies.name,
        lastActivitySeconds: lastSubscriptionActivitySeconds,
      })
      .from(connectionGrants)
      .innerJoin(toolConnections, and(eq(toolConnections.id, connectionGrants.connectionId),
        eq(toolConnections.companyId, connectionGrants.companyId)))
      .innerJoin(companies, eq(companies.id, connectionGrants.companyId))
      .where(
        and(
          eq(toolConnections.connectionPurpose, "ai"),
          eq(toolConnections.enabled, true),
          eq(toolConnections.status, "active"),
          eq(toolConnections.healthStatus, "ok"),
          eq(connectionGrants.status, "active"),
        ),
      );

    const targets: Array<{
      lastActivitySeconds: number | null;
      companyId: string;
      companySlug: string;
      connectionId: string;
      grantId: string;
      metadata: AiConnectionMetadata;
      row: { grant: typeof connectionGrants.$inferSelect; connection: typeof toolConnections.$inferSelect };
    }> = [];

    for (const entry of joined) {
      if (aiSubscriptionNeedsIsolatedLogin(entry.connection.config)) continue;
      const parsed = aiConnectionMetadataSchema.safeParse(entry.connection.config.ai);
      if (!parsed.success) continue;
      if (!supportsAiConnectionUsage(parsed.data.provider, parsed.data.method)) continue;
      targets.push({
        lastActivitySeconds: entry.lastActivitySeconds,
        companyId: entry.grant.companyId,
        companySlug: normalizeCompanySlug({
          issuePrefix: entry.companyIssuePrefix,
          name: entry.companyName,
          id: entry.grant.companyId,
        }),
        connectionId: entry.connection.id,
        grantId: entry.grant.id,
        metadata: parsed.data,
        row: { grant: entry.grant, connection: entry.connection },
      });
    }
    return targets;
  }
  /**
   * Probes one active connection grant for the background usage poller.
   * Shares the #21098 cache/backoff and feeds `aiUsageStore`.
   */
  async function probeBackgroundUsageTarget(target: {
    companyId: string;
    companySlug: string;
    connectionId: string;
    grantId: string;
    metadata: AiConnectionMetadata;
    row: { grant: typeof connectionGrants.$inferSelect; connection: typeof toolConnections.$inferSelect };
  }): Promise<AiConnectionUsage> {
    const identity = { connectionId: target.connectionId, grantId: target.grantId, ...target.metadata };
    if (!supportsBackgroundAiUsagePolling(target.metadata.provider, target.metadata.method)) {
      return { ...identity, status: "unavailable", checkedAt: new Date().toISOString(), source: null,
        planType: null, limits: [], overage: null, errorCode: "passive_telemetry_only" };
    }
    return aiConnectionUsageCache.observe(await usageCacheKey(target.companyId, target.row.grant), async (signal) => {
      const value = await credential(target.row);
      signal.throwIfAborted();
      const result = await probeAiConnectionUsageDetailed(target.metadata, value, { signal });
      signal.throwIfAborted();
      const usage = { ...identity, ...result.usage };
      recordUsageCheck(usage, target.companySlug, "background", result);
      return { usage, retryAfterMs: result.retryAfterMs };
    });
  }
  async function accountIdentity(companyId: string, userId: string, connectionId: string, grantId?: string,
    _audit?: { actorType: "user" | "agent" | "system"; actorId: string; heartbeatRunId?: string | null }): Promise<AiConnectionAccountIdentity> {
    const { row, metadata } = await readableAccount(companyId, userId, connectionId, grantId);
    const identity = { connectionId: row.connection.id, grantId: row.grant.id };
    if (row.grant.status !== "active" || !row.connection.enabled || row.connection.status !== "active" ||
      row.connection.healthStatus !== "ok" || aiSubscriptionNeedsIsolatedLogin(row.connection.config)) {
      return { ...identity, status: "unavailable", checkedAt: new Date().toISOString(), accountLabel: null, organizationLabel: null,
        errorCode: "connection_unavailable", message: "Reconnect or enable this connection to check its account details." };
    }
    if (metadata.provider !== "openai" || metadata.method !== "subscription" || metadata.routing) {
      return { ...identity, ...await probeAiAccountIdentity(metadata, null) };
    }
    const access = await subscriptionAccess(companyId, userId, row);
    const reader = access && subscriptionReader({ companyId, provider: "openai", accountIdentity: access.accountIdentity });
    const observation = await probeAiAccountIdentity(metadata, reader);
    if (access && observation.status === "available"
      && !await stillAuthorized(companyId, userId, connectionId, row.grant.id, access.cacheKey)) {
      return { ...identity, ...await probeAiAccountIdentity(metadata, null) };
    }
    return { ...identity, ...observation };
  }
  async function select(input: {
    companyId: string;
    userId: string | null;
    agentId: string;
    adapterType: string;
    model?: unknown;
    runnerProvider?: unknown;
    acpxAgent?: unknown;
    allowUninstalledPersonal?: boolean;
    allowUninstalledShared?: boolean;
    allowLegacyValidation?: boolean;
    binding: AiConnectionBinding;
  }) {
    const { companyId, userId, agentId, binding } = input;
    // The grant-kind checks below cover only these three modes. Callers parse
    // the binding first, but an unknown mode must never skip those checks.
    if (binding.mode !== "responsible_user" && binding.mode !== "shared" && binding.mode !== "delegated")
      throw aiConnectionConfigurationFailure("ai_connection_incompatible", "Select a supported AI connection mode");
    if (
      !isAiConnectionCompatible(
        binding,
        input.adapterType,
        input.model,
        input.runnerProvider,
        input.acpxAgent,
      )
    )
      throw aiConnectionConfigurationFailure("ai_connection_incompatible", "Select an AI connection compatible with this harness and model");
    if (binding.mode === "responsible_user" && !userId)
      throw aiConnectionConfigurationFailure("ai_connection_responsible_user_missing", "This run needs a responsible user to select an AI connection");
    if (userId && !(await membership(companyId, userId)))
      throw forbidden("The responsible user is not an active company member");
    const defaultRow =
      binding.mode === "responsible_user"
        ? (
            await db
              .select()
              .from(aiProviderDefaults)
              .where(
                and(
                  eq(aiProviderDefaults.companyId, companyId),
                  eq(aiProviderDefaults.userId, userId!),
                  eq(aiProviderDefaults.provider, binding.provider),
                ),
              )
              .limit(1)
          )[0]
        : null;
    const grantId =
      binding.mode === "responsible_user"
        ? defaultRow?.grantId
        : binding.grantId;
    if (!grantId)
      throw aiConnectionConfigurationFailure("ai_connection_default_missing", "Connect an account and choose your personal default");
    const row = (await rows(companyId)).find(
      (r) =>
        r.grant.id === grantId &&
        (binding.mode === "responsible_user" ||
          r.connection.id === binding.connectionId),
    );
    if (!row)
      throw aiConnectionConfigurationFailure("ai_connection_missing", "The selected AI connection is unavailable");
    const { connection, grant } = row;
    const metadata = aiConnectionMetadataSchema.safeParse(connection.config.ai);
    if (
      !metadata.success ||
      metadata.data.provider !== binding.provider ||
      (binding.mode !== "responsible_user" && metadata.data.method !== binding.method) ||
      !isAiConnectionCompatible(metadata.data, input.adapterType, input.model, input.runnerProvider, input.acpxAgent)
    )
      throw aiConnectionConfigurationFailure("ai_connection_incompatible", "The selected AI connection is incompatible");
    await assertCompanyAiBillingPolicyAllowsConnection(
      db,
      companyId,
      {
        method: metadata.data.method,
        provider: metadata.data.provider,
        routing: metadata.data.routing,
        usePaidCredits: metadata.data.usePaidCredits,
      },
      { forRunAdmission: true },
    );
    if (aiSubscriptionNeedsIsolatedLogin(connection.config))
      throw aiConnectionConfigurationFailure("ai_connection_unavailable", "Reconnect this subscription with a separate sign-in to protect your existing terminal login.", { connectionId: connection.id });
    if (
      grant.status !== "active" ||
      !connection.enabled ||
      connection.status !== "active" ||
      (connection.healthStatus !== "ok" &&
        !(
          input.allowLegacyValidation &&
          connection.config.aiLegacyAdoption === true
        ))
    )
      throw aiConnectionConfigurationFailure("ai_connection_unavailable", "Reconnect or validate the selected AI account", { connectionId: connection.id });
    if (
      grant.kind === "user" &&
      !(await membership(companyId, grant.subjectUserId))
    )
      throw forbidden(
        "The account owner is no longer an active company member",
      );
    if (
      binding.mode === "responsible_user" &&
      (grant.kind !== "user" || grant.subjectUserId !== userId)
    )
      throw forbidden("The default must belong to the responsible user");
    if (binding.mode === "shared" && grant.kind !== "organization")
      throw forbidden("Select a company-shared account");
    if (binding.mode === "delegated" && grant.kind !== "user")
      throw forbidden("Select a personal account");
    const audience = await db
      .select()
      .from(connectionGrantMembers)
      .where(and(
        eq(connectionGrantMembers.companyId, companyId),
        eq(connectionGrantMembers.grantId, grant.id),
      ));
    // The existing human-access permission is authoritative for every binding,
    // including old explicit personal selections. Agent delegation cannot bypass it.
    if (!canUseCredential(grant, userId, audience)) {
      // Membership was checked above. A known user's sharing choice is an
      // operator action; absent identity must remain an unclassified denial.
      if (userId) throw aiConnectionCredentialNotSharedFailure({ connectionName: connection.name, grantId: grant.id });
      throw forbidden("This credential is not shared with the responsible user");
    }
    const installs = await db
      .select()
      .from(toolConnectionInstalls)
      .where(
        and(
          eq(toolConnectionInstalls.companyId, companyId),
          eq(toolConnectionInstalls.connectionId, connection.id),
          or(
            and(
              eq(toolConnectionInstalls.targetType, "company"),
              eq(toolConnectionInstalls.targetId, companyId),
            ),
            and(
              eq(toolConnectionInstalls.targetType, "agent"),
              eq(toolConnectionInstalls.targetId, agentId),
            ),
          ),
        ),
      );
    if (
      !installs.length &&
      !(
        (input.allowUninstalledPersonal &&
          grant.kind === "user" && grant.subjectUserId === userId) ||
        (input.allowUninstalledShared && binding.mode === "shared" && grant.kind === "organization")
      )
    )
      throw forbidden("This connection is not permitted for this agent");
    return {
      ...row,
      attribution: {
        connectionId: connection.id,
        grantId: grant.id,
        provider: binding.provider,
        method: metadata.data.method,
        mode: binding.mode,
        responsibleUserId: userId,
      } satisfies AiConnectionAttribution,
    };
  }
  /** Internal decision use has its own capability check, never a pretend CLI harness. */
  async function selectDecision(input: {
    companyId: string; connectionId: string; grantId: string;
    userId: string | null; agentId?: string | null; sponsoredBackground?: boolean;
  }) {
    const [row] = await db.select({ connection: toolConnections, grant: connectionGrants })
      .from(toolConnections).innerJoin(connectionGrants, and(
        eq(connectionGrants.connectionId, toolConnections.id), eq(connectionGrants.companyId, toolConnections.companyId),
      )).where(and(eq(toolConnections.companyId, input.companyId), eq(toolConnections.id, input.connectionId),
        eq(connectionGrants.id, input.grantId), eq(toolConnections.connectionPurpose, "ai"))).limit(1);
    if (!row || row.grant.kind !== "organization") throw unprocessable("Shared AI connection unavailable", { code: "connection_unavailable" });
    const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
    const provider = metadata.success ? decisionProviderForConnection(metadata.data) : null;
    if (!provider) throw unprocessable("Connection does not support decisions", { code: "incompatible_connection" });
    await assertCompanyAiBillingPolicyAllowsConnection(db, input.companyId, {
      method: metadata.data!.method,
      provider: metadata.data!.provider,
      routing: metadata.data!.routing,
    }, { forRunAdmission: true });
    if (row.grant.status !== "active" || !row.connection.enabled || row.connection.status !== "active" || row.connection.healthStatus !== "ok")
      throw unprocessable("Reconnect or enable this connection", { code: "connection_unavailable" });
    // Only the decision service may sponsor background use; ordinary AI selection never bypasses an audience.
    if (!input.sponsoredBackground) {
      if (!(await membership(input.companyId, input.userId))) throw forbidden("Active responsible user required");
      const audience = await db.select().from(connectionGrantMembers).where(and(
        eq(connectionGrantMembers.companyId, input.companyId), eq(connectionGrantMembers.grantId, input.grantId),
      ));
      if (!canUseCredential(row.grant, input.userId, audience)) throw forbidden("Connection is not shared with this user");
    } else if (input.userId || input.agentId || metadata.data!.method === "subscription") {
      throw forbidden("Background sponsorship cannot replace caller permissions");
    }
    if (input.agentId) {
      const [install] = await db.select({ id: toolConnectionInstalls.id }).from(toolConnectionInstalls).where(and(
        eq(toolConnectionInstalls.companyId, input.companyId), eq(toolConnectionInstalls.connectionId, input.connectionId),
        or(and(eq(toolConnectionInstalls.targetType, "company"), eq(toolConnectionInstalls.targetId, input.companyId)),
          and(eq(toolConnectionInstalls.targetType, "agent"), eq(toolConnectionInstalls.targetId, input.agentId))),
      )).limit(1);
      if (!install) throw forbidden("Connection is not permitted for this agent");
    }
    return { ...row, provider };
  }
  /**
   * A native run's image tool reuses the exact AI connection the run was
   * admitted with. Recheck the same permissions as runtime selection on every
   * call: an OpenAI API key sent directly to OpenAI, active and healthy, shared
   * with the responsible user and installed for this agent.
   */
  async function selectImageGeneration(input: {
    companyId: string; connectionId: string; grantId: string;
    userId: string | null; agentId: string;
  }) {
    const [row] = await db.select({ connection: toolConnections, grant: connectionGrants })
      .from(toolConnections).innerJoin(connectionGrants, and(
        eq(connectionGrants.connectionId, toolConnections.id), eq(connectionGrants.companyId, toolConnections.companyId),
      )).where(and(eq(toolConnections.companyId, input.companyId), eq(toolConnections.id, input.connectionId),
        eq(connectionGrants.id, input.grantId), eq(toolConnections.connectionPurpose, "ai"))).limit(1);
    if (!row) throw unprocessable("AI connection unavailable", { code: "connection_unavailable" });
    const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
    if (!metadata.success || metadata.data.provider !== "openai" || metadata.data.method !== "api_key" || metadata.data.routing)
      throw unprocessable("Image generation needs an OpenAI API-key connection", { code: "incompatible_connection" });
    await assertCompanyAiBillingPolicyAllowsConnection(db, input.companyId, {
      method: metadata.data.method,
      provider: metadata.data.provider,
      routing: metadata.data.routing,
    }, { forRunAdmission: true });
    if (row.grant.status !== "active" || !row.connection.enabled || row.connection.status !== "active" || row.connection.healthStatus !== "ok")
      throw unprocessable("Reconnect or enable this connection", { code: "connection_unavailable" });
    if (!input.userId || !(await membership(input.companyId, input.userId))) throw forbidden("Active responsible user required");
    if (row.grant.kind === "user" && !(await membership(input.companyId, row.grant.subjectUserId)))
      throw forbidden("The account owner is no longer an active company member");
    const audience = await db.select().from(connectionGrantMembers).where(and(
      eq(connectionGrantMembers.companyId, input.companyId), eq(connectionGrantMembers.grantId, input.grantId),
    ));
    if (!canUseCredential(row.grant, input.userId, audience)) throw forbidden("Connection is not shared with this user");
    const [install] = await db.select({ id: toolConnectionInstalls.id }).from(toolConnectionInstalls).where(and(
      eq(toolConnectionInstalls.companyId, input.companyId), eq(toolConnectionInstalls.connectionId, input.connectionId),
      or(and(eq(toolConnectionInstalls.targetType, "company"), eq(toolConnectionInstalls.targetId, input.companyId)),
        and(eq(toolConnectionInstalls.targetType, "agent"), eq(toolConnectionInstalls.targetId, input.agentId))),
    )).limit(1);
    if (!install) throw forbidden("Connection is not permitted for this agent");
    return row;
  }
  /** Internal fast-response use has its own capability check, never a pretend CLI harness. */
  async function selectFastResponse(input: {
    companyId: string; connectionId: string; grantId: string;
    userId: string | null; agentId?: string | null; sponsoredBackground?: boolean;
  }) {
    const [row] = await db.select({ connection: toolConnections, grant: connectionGrants })
      .from(toolConnections).innerJoin(connectionGrants, and(
        eq(connectionGrants.connectionId, toolConnections.id), eq(connectionGrants.companyId, toolConnections.companyId),
      )).where(and(eq(toolConnections.companyId, input.companyId), eq(toolConnections.id, input.connectionId),
        eq(connectionGrants.id, input.grantId), eq(toolConnections.connectionPurpose, "ai"))).limit(1);
    if (!row || row.grant.kind !== "organization") throw unprocessable("Shared AI connection unavailable", { code: "connection_unavailable" });
    const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
    const provider = metadata.success && metadata.data.method === "api_key" && metadata.data.routing?.kind !== "plugin"
      ? metadata.data.provider
      : null;
    if (!provider) throw unprocessable("Connection does not support fast responses", { code: "incompatible_connection" });
    await assertCompanyAiBillingPolicyAllowsConnection(db, input.companyId, {
      method: metadata.data!.method,
      provider: metadata.data!.provider,
      routing: metadata.data!.routing,
    }, { forRunAdmission: true });
    if (row.grant.status !== "active" || !row.connection.enabled || row.connection.status !== "active" || row.connection.healthStatus !== "ok")
      throw unprocessable("Reconnect or enable this connection", { code: "connection_unavailable" });
    // Only internal fast responses may sponsor background use; ordinary AI selection never bypasses an audience.
    if (!input.sponsoredBackground) {
      if (!(await membership(input.companyId, input.userId))) throw forbidden("Active responsible user required");
      const audience = await db.select().from(connectionGrantMembers).where(and(
        eq(connectionGrantMembers.companyId, input.companyId), eq(connectionGrantMembers.grantId, input.grantId),
      ));
      if (!canUseCredential(row.grant, input.userId, audience)) throw forbidden("Connection is not shared with this user");
    } else if (input.userId) throw forbidden("Background sponsorship cannot replace caller permissions");
    if (input.agentId) {
      const [install] = await db.select({ id: toolConnectionInstalls.id }).from(toolConnectionInstalls).where(and(
        eq(toolConnectionInstalls.companyId, input.companyId), eq(toolConnectionInstalls.connectionId, input.connectionId),
        or(and(eq(toolConnectionInstalls.targetType, "company"), eq(toolConnectionInstalls.targetId, input.companyId)),
          and(eq(toolConnectionInstalls.targetType, "agent"), eq(toolConnectionInstalls.targetId, input.agentId))),
      )).limit(1);
      if (!install) throw forbidden("Connection is not permitted for this agent");
    }
    return { ...row, provider };
  }
  async function selectPromptInjectionPrevention(input: {
    companyId: string; connectionId: string; grantId: string;
    userId: string | null; agentId?: string | null; sponsoredBackground?: boolean;
  }) {
    const [row] = await db.select({ connection: toolConnections, grant: connectionGrants })
      .from(toolConnections).innerJoin(connectionGrants, and(
        eq(connectionGrants.connectionId, toolConnections.id), eq(connectionGrants.companyId, toolConnections.companyId),
      )).where(and(eq(toolConnections.companyId, input.companyId), eq(toolConnections.id, input.connectionId),
        eq(connectionGrants.id, input.grantId), eq(toolConnections.connectionPurpose, "ai"))).limit(1);
    if (!row || row.grant.kind !== "organization") throw unprocessable("Shared AI connection unavailable", { code: "connection_unavailable" });
    const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
    const provider = metadata.success && decisionProviderForConnection(metadata.data) === "openrouter" ? "openrouter" as const : null;
    if (!provider) throw unprocessable("Connection does not support prompt injection checks", { code: "incompatible_connection" });
    await assertCompanyAiBillingPolicyAllowsConnection(db, input.companyId, {
      method: metadata.data!.method,
      provider: metadata.data!.provider,
      routing: metadata.data!.routing,
    }, { forRunAdmission: true });
    if (row.grant.status !== "active" || !row.connection.enabled || row.connection.status !== "active" || row.connection.healthStatus !== "ok")
      throw unprocessable("Reconnect or enable this connection", { code: "connection_unavailable" });
    // Only internal prompt injection checks may sponsor background use; ordinary AI selection never bypasses an audience.
    if (!input.sponsoredBackground) {
      if (!(await membership(input.companyId, input.userId))) throw forbidden("Active responsible user required");
      const audience = await db.select().from(connectionGrantMembers).where(and(
        eq(connectionGrantMembers.companyId, input.companyId), eq(connectionGrantMembers.grantId, input.grantId),
      ));
      if (!canUseCredential(row.grant, input.userId, audience)) throw forbidden("Connection is not shared with this user");
    } else if (input.userId) throw forbidden("Background sponsorship cannot replace caller permissions");
    if (input.agentId) {
      const [install] = await db.select({ id: toolConnectionInstalls.id }).from(toolConnectionInstalls).where(and(
        eq(toolConnectionInstalls.companyId, input.companyId), eq(toolConnectionInstalls.connectionId, input.connectionId),
        or(and(eq(toolConnectionInstalls.targetType, "company"), eq(toolConnectionInstalls.targetId, input.companyId)),
          and(eq(toolConnectionInstalls.targetType, "agent"), eq(toolConnectionInstalls.targetId, input.agentId))),
      )).limit(1);
      if (!install) throw forbidden("Connection is not permitted for this agent");
    }
    return { ...row, provider };
  }
  async function credential(row: Pick<Awaited<ReturnType<typeof select>>, "connection" | "grant">, retry = 0, audit?: { responsibleUserId: string | null; actorType: "user" | "agent" | "system"; actorId: string; issueId?: string | null; heartbeatRunId?: string | null }): Promise<string> {
    const metadata = aiConnectionMetadataSchema.parse(row.connection.config.ai);
    if (metadata.routing?.kind === "plugin") {
      throw unprocessable("Plugin-managed AI connections obtain runtime credentials through their plugin.", {
        code: "incompatible_connection",
      });
    }
    if (metadata.routing?.auth === "none") return "";
    const ref = row.grant.credentialSecretRefs.find(
      (r) => r.configPath === "ai.credential",
    );
    if (!ref)
      throw unprocessable("Reconnect this AI account", {
        code: "ai_connection_credential_missing",
      });
    const [secret] = await db
      .select()
      .from(companySecrets)
      .where(
        and(
          eq(companySecrets.id, ref.secretId),
          eq(companySecrets.companyId, row.connection.companyId),
        ),
      );
    if (!secret)
      throw unprocessable("Reconnect this AI account", {
        code: "ai_connection_credential_missing",
      });
    if (row.grant.kind === "user" && secret.scope !== "user")
      throw forbidden("Credential ownership mismatch");
    if (row.grant.kind === "organization" && secret.scope !== "company") throw forbidden("Credential ownership mismatch");
    const context = {
      consumerType: "tool_connection" as const,
      consumerId: row.connection.id,
      configPath: ref.configPath,
      responsibleUserId: row.grant.subjectUserId,
      actorType: "system" as const,
      ...audit,
    };
    let value: string;
    if (secret.scope === "user") {
      if (
        secret.ownerUserId !== row.grant.subjectUserId ||
        !secret.userSecretDefinitionId
      )
        throw forbidden("Credential ownership mismatch");
      const result = await secrets.resolveUserSecretValue(
        row.connection.companyId,
        {
          definitionId: secret.userSecretDefinitionId,
          responsibleUserId: secret.ownerUserId,
          required: true,
          version: "latest",
        },
        context,
      );
      if (!result) throw unprocessable("Reconnect this AI account");
      value = result.value;
    } else {
      value = await secrets.resolveSecretValue(row.connection.companyId, secret.id, "latest", context);
    }
    // Wait behind a rotating writer (the share lock), then re-read instead of
    // handing a run the pre-rotation token. A lock takes no new row version,
    // so it never aborts a concurrent REPEATABLE READ admission.
    const [latest] = await db.select().from(companySecrets).where(and(
      eq(companySecrets.id, secret.id), eq(companySecrets.companyId, row.connection.companyId),
    )).for("share");
    if (!latest || latest.status !== "active") throw unprocessable("Reconnect this AI account");
    if (latest.latestVersion !== secret.latestVersion) {
      if (retry >= 2) throw unprocessable("AI credentials are changing. Retry this execution.", { code: "ai_connection_busy" });
      return credential(row, retry + 1, audit);
    }
    return value;
  }
  async function save(
    companyId: string,
    userId: string,
    input: CreateAiConnection | AiConnectionLoginIntent,
    verifiedCredential: string,
    loginSession?: { id: string; complete?: (tx: Db) => Promise<void> },
    attemptStartedAt = new Date(),
    managementContext?: ConnectionManagementContext,
    verifiedAccountLabel?: string,
  ) {
    await managementContext?.reauthorize();
    const routing = "routing" in input ? input.routing : undefined;
    if (!(await membership(companyId, userId)))
      throw forbidden("An active company member must own this connection");
    const reconnect = input.connectionId
      ? (await rows(companyId)).find(
          (r) => r.connection.id === input.connectionId,
        )
      : undefined;
    const isGoogleSubscription =
      input.provider === "google" && input.method === "subscription" && !routing;
    const existingUsePaidCredits = reconnect
      ? (reconnect.connection.config.ai as AiConnectionMetadata).usePaidCredits
      : undefined;
    const effectiveUsePaidCredits = isGoogleSubscription
      ? (await getCompanyAiBillingPolicy(db, companyId)) === "subscription_only"
        ? false
        : existingUsePaidCredits
      : "usePaidCredits" in input
        ? (input as { usePaidCredits?: boolean }).usePaidCredits
        : undefined;
    await assertCompanyAiBillingPolicyAllowsConnection(db, companyId, {
      method: input.method,
      provider: input.provider,
      routing,
      usePaidCredits: effectiveUsePaidCredits,
    });
    if (input.connectionId && !reconnect)
      throw notFound("AI connection not found");
    if (
      reconnect &&
      (reconnect.grant.createdByUserId !== userId ||
        (reconnect.grant.kind === "user" &&
          reconnect.grant.subjectUserId !== userId))
    )
      throw forbidden("Only the account owner can reconnect it");
    if (
      reconnect &&
      (reconnect.connection.config.ai as AiConnectionMetadata).provider !==
        input.provider
    )
      throw unprocessable("Reconnect cannot change providers");
    const existingRouting = reconnect
      ? (reconnect.connection.config.ai as AiConnectionMetadata).routing
      : undefined;
    const routingMatchesReconnect =
      existingRouting?.kind === "plugin" && routing?.kind === "plugin"
        ? existingRouting.pluginKey === routing.pluginKey && existingRouting.protocol === routing.protocol
        : isDeepStrictEqual(existingRouting, routing);
    if (reconnect && !routingMatchesReconnect)
      throw unprocessable("Reconnect must retain this connection’s routing. Create another connection to change its destination.");
    if (
      reconnect &&
      ((reconnect.connection.config.ai as AiConnectionMetadata).method !==
        input.method ||
        (reconnect.grant.kind === "user") !== (input.ownership === "personal"))
    )
      throw unprocessable(
        "Reconnect cannot change the sign-in method or ownership",
      );
    const id = reconnect?.connection.id ?? randomUUID();
    const grantId = reconnect?.grant.id ?? randomUUID();
    const persist = () => withAccountHomeSecretMutationLock(undefined, companyId, () => db.transaction(async (tx) => {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.connection, companyId);
      await managementContext?.reauthorize();
      const secrets = secretService(tx);
      if (loginSession) {
        const [session] = await tx
          .select()
          .from(adapterAuthSessions)
          .where(
            and(
              eq(adapterAuthSessions.id, loginSession.id),
              eq(adapterAuthSessions.companyId, companyId),
              eq(adapterAuthSessions.startedByUserId, userId),
            ),
          )
          .for("update");
        if (!session) throw forbidden("Login session ownership mismatch");
        attemptStartedAt = session.createdAt;

        if (session.connectionId && session.connectionGrantId)
          return {
            connectionId: session.connectionId,
            grantId: session.connectionGrantId,
          };
        if (
          !["promoting", "submitting", "awaiting_code"].includes(
            session.status,
          ) ||
          (session.expiresAt && session.expiresAt.getTime() <= Date.now())
        )
          throw unprocessable("The login attempt is no longer active");
        if (
          !session.aiConnection ||
          session.aiConnection.provider !== input.provider ||
          session.aiConnection.method !== input.method ||
          session.aiConnection.connectionId !== input.connectionId ||
          session.aiConnection.ownership !== input.ownership ||
          session.aiConnection.allAgents !== input.allAgents ||
          JSON.stringify(session.aiConnection.agentIds) !==
            JSON.stringify(input.agentIds)
        )
          throw forbidden("Login target mismatch");
      }
      if (reconnect) {
        const [current] = await tx
          .select()
          .from(connectionGrants)
          .where(eq(connectionGrants.id, grantId))
          .for("update");
        if (current && input.method === "subscription") {
          const audience = await tx.select().from(connectionGrantMembers).where(and(
            eq(connectionGrantMembers.companyId, companyId), eq(connectionGrantMembers.grantId, grantId),
          ));
          if (current.createdByUserId !== userId || !canUseCredential(current, userId, audience))
            throw forbidden("Only the authorized account owner can reconnect this subscription");
        }
        if (
          !current ||
          current.updatedAt.getTime() !== reconnect.grant.updatedAt.getTime() ||
          current.updatedAt.getTime() > attemptStartedAt.getTime()
        )
          throw unprocessable("The connection changed. Start reconnect again.");
      }
      let secretId = reconnect?.grant.credentialSecretRefs.find(
        (r) => r.configPath === "ai.credential",
      )?.secretId;
      // Adoption indexes existing credentials without transferring ownership.
      // Only rotate the private slot created for this grant. A reconnect of an
      // indexed credential must leave every legacy consumer's value untouched,
      // even after adoption has cleared the connection's validation marker.
      if (secretId) {
        const [source] = await tx.select({ name: companySecrets.name, key: userSecretDefinitions.key })
          .from(companySecrets)
          .leftJoin(userSecretDefinitions, eq(userSecretDefinitions.id, companySecrets.userSecretDefinitionId))
          .where(and(eq(companySecrets.companyId, companyId), eq(companySecrets.id, secretId)));
        const privateSlot = input.ownership === "personal"
          ? source?.key === `ai_${grantId.replaceAll("-", "_")}`
          : source?.name === `ai-${grantId}`;
        if (!privateSlot) secretId = undefined;
      }
      if (!verifiedCredential) { secretId = undefined; }
      else if (secretId)
        await secrets.rotate(
          secretId,
          { value: verifiedCredential },
          { userId },
        );
      else if (input.ownership === "personal") {
        const [existingDefinition] = await tx.select().from(userSecretDefinitions)
          .where(and(eq(userSecretDefinitions.companyId, companyId), eq(userSecretDefinitions.key, `ai_${grantId.replaceAll("-", "_")}`)));
        if (existingDefinition && (existingDefinition.createdByUserId !== userId || existingDefinition.deletedAt
          || existingDefinition.status !== "active" || existingDefinition.provider !== "local_encrypted"
          || existingDefinition.providerConfigId || existingDefinition.managedMode !== "paperclip_managed"))
          throw conflict("This account's saved sign-in slot was changed outside this connection. Add the account as a new connection.");
        const definition = existingDefinition ?? await secrets.createUserSecretDefinition(
          companyId,
          {
            key: `ai_${grantId.replaceAll("-", "_")}`,
            name: input.name,
            provider: "local_encrypted",
          },
          { userId },
        );
        const secret = await secrets.createCurrentUserSecretValue(
          companyId,
          userId,
          { definitionId: definition.id, value: verifiedCredential },
          { userId },
        );
        secretId = secret.id;
      } else
        secretId = (
          await secrets.create(
            companyId,
            {
              name: `ai-${grantId}`,
              provider: "local_encrypted",
              value: verifiedCredential,
            },
            { userId },
          )
        ).id;
      if (input.agentIds.length) {
        const targets = await tx
          .select({ id: agents.id })
          .from(agents)
          .where(
            and(
              eq(agents.companyId, companyId),
              inArray(agents.id, input.agentIds),
            ),
          );
        if (targets.length !== new Set(input.agentIds).size)
          throw forbidden("Agent does not belong to this company");
      }
      const source = aiConnectionCatalogSlug(input.provider, routing);
      let pluginProviderName: string | undefined;
      if (routing?.kind === "plugin" && routing.pluginKey) {
        const [pluginRow] = await tx
          .select({ manifestJson: plugins.manifestJson })
          .from(plugins)
          .where(eq(plugins.pluginKey, routing.pluginKey))
          .limit(1);
        pluginProviderName = pluginRow?.manifestJson?.aiProvider?.name;
      }
      const providerName = pluginProviderName ?? getAppStoreDefinition(source)?.name ?? AI_CONNECTION_CAPABILITIES[input.provider].name;
      const key = `app-gallery:${source}`;
      await tx
        .insert(toolApplications)
        .values({
          companyId,
          applicationKey: key,
          name: providerName,
          type: "mcp_http",
          metadata: { sourceTemplateKey: source },
          ownerUserId: userId,
        })
        .onConflictDoNothing();
      const [app] = await tx
        .select()
        .from(toolApplications)
        .where(
          and(
            eq(toolApplications.companyId, companyId),
            or(
              eq(toolApplications.applicationKey, key),
              eq(
                toolApplications.name,
                providerName,
              ),
            ),
          ),
        )
        .orderBy(toolApplications.id)
        .for("update");
      if (!app) throw unprocessable("Could not find the provider application");
      let targetApp = app;
      if (reconnect && reconnect.connection.applicationId !== app.id) {
        const [reconnectedApp] = await tx
          .select()
          .from(toolApplications)
          .where(
            and(
              eq(toolApplications.id, reconnect.connection.applicationId),
              eq(toolApplications.companyId, companyId),
            ),
          )
          .for("update");
        if (reconnectedApp) targetApp = reconnectedApp;
      }
      if (targetApp.status !== "active" || targetApp.archivedAt !== null) {
        await tx
          .update(toolApplications)
          .set({ status: "active", archivedAt: null, updatedAt: new Date() })
          .where(eq(toolApplications.id, targetApp.id));
      }
      if (reconnect)
        await tx
          .update(toolConnections)
          .set({
            enabled: true,
            status: "active",
            healthStatus: "ok",
            healthMessage: null,
            config: {
              ...reconnect.connection.config,
              ...(routing?.kind === "plugin" || (isGoogleSubscription && effectiveUsePaidCredits !== undefined)
                ? {
                    ai: {
                      ...(reconnect.connection.config.ai as AiConnectionMetadata),
                      ...(routing?.kind === "plugin" ? { routing } : {}),
                      ...(isGoogleSubscription && effectiveUsePaidCredits !== undefined
                        ? { usePaidCredits: effectiveUsePaidCredits }
                        : {}),
                    },
                  }
                : {}),
              aiIsolatedSubscription: input.method === "subscription" && input.provider !== "anthropic",
            },
            updatedAt: new Date(),
          })
          .where(eq(toolConnections.id, id));
      else
        await tx
          .insert(toolConnections)
          .values({
            id,
            companyId,
            applicationId: app.id,
            name: input.name,
            uid: `ai-${id}`,
            connectionPurpose: "ai",
            transport: "runtime_auth",
            authKind: input.method === "api_key" ? "api_key" : "oauth",
            credentialPolicy:
              input.ownership === "personal" ? "per_user" : "shared",
            status: "active",
            enabled: true,
            healthStatus: "ok",
            config: {
              sourceTemplateKey: source,
              ai: {
                provider: input.provider,
                method: input.method,
                ...(routing ? { routing } : {}),
                ...(isGoogleSubscription && effectiveUsePaidCredits !== undefined
                  ? { usePaidCredits: effectiveUsePaidCredits }
                  : {}),
              },
              aiIsolatedSubscription: input.method === "subscription" && input.provider !== "anthropic",
            },
            createdByUserId: userId,
          });
      let accountLabel: string | undefined = input.provider === "google" ? verifiedAccountLabel : undefined;
      if (input.method === "subscription" && input.provider !== "anthropic") {
        try {
          const credential = JSON.parse(verifiedCredential);
          const claims = credential.tokens?.id_token
            ? JSON.parse(
                Buffer.from(
                  credential.tokens.id_token.split(".")[1],
                  "base64url",
                ).toString(),
              )
            : credential;
          const email = claims.email ?? claims.user?.email;
          if (
            typeof email === "string" &&
            /^[^\s@/\\]{1,100}@[^\s@/\\]{1,100}\.[^\s@/\\]{2,40}$/.test(email)
          )
            accountLabel = email;
        } catch {
          /* Safe account identity is optional. */
        }
      }
      const refs = secretId ? [
        {
          secretId: secretId!,
          configPath: "ai.credential",
          required: true,
          versionSelector: "latest" as const,
        },
      ] : [];
      if (reconnect)
        await tx
          .update(connectionGrants)
          .set({
            status: "active",
            providerTenant: accountLabel ? { name: accountLabel } : {},
            credentialSecretRefs: refs,
            revokedAt: null,
            updatedAt: new Date(),
          })
          .where(eq(connectionGrants.id, grantId));
      else
        await tx
          .insert(connectionGrants)
          .values({
            id: grantId,
            companyId,
            connectionId: id,
            kind: input.ownership === "personal" ? "user" : "organization",
            subjectUserId: input.ownership === "personal" ? userId : null,
            isDefault: input.ownership === "shared",
            providerTenant: accountLabel ? { name: accountLabel } : {},
            credentialSecretRefs: refs,
            createdByUserId: userId,
          });
      const [savedConnection] = await tx
        .select()
        .from(toolConnections)
        .where(eq(toolConnections.id, id));
      await syncConnectionCredentialBindings(tx, savedConnection, refs);
      if (input.ownership === "personal" && !routing) {
        await tx.insert(aiProviderDefaults).values({ companyId, userId, provider: input.provider, grantId }).onConflictDoNothing();
      }
      if (!reconnect) {
        const installs = input.allAgents
          ? [{ targetType: "company" as const, targetId: companyId }]
          : input.agentIds.map((targetId) => ({
              targetType: "agent" as const,
              targetId,
            }));
        if (installs.length)
          await tx
            .insert(toolConnectionInstalls)
            .values(
              installs.map((i) => ({
                ...i,
                companyId,
                connectionId: id,
                createdByUserId: userId,
              })),
            );
      }
      if (loginSession) await notifyLoginSessionChanged(tx);
      if (loginSession)
        await tx
          .update(adapterAuthSessions)
          .set({
            connectionId: id,
            connectionGrantId: grantId,
            connectionMethod: input.method,
          })
          .where(
            eq(adapterAuthSessions.id, loginSession.id),
          );
      await loginSession?.complete?.(tx as unknown as Db);
      await logActivity(tx as unknown as Db, {
        companyId,
        ...(managementContext?.audit ?? { actorType: "user" as const, actorId: userId }),
        action: reconnect
          ? "ai_connection.reconnected"
          : "ai_connection.connected",
        entityType: "tool_connection",
        entityId: id,
        details: { provider: input.provider, method: input.method, grantId },
      });
      if (!reconnect) {
        const [earlierModel] = await tx
          .select({ id: toolConnections.id })
          .from(toolConnections)
          .where(and(eq(toolConnections.companyId, companyId), eq(toolConnections.connectionPurpose, "ai"), ne(toolConnections.id, id)))
          .limit(1);
        emitModelConnectedAfterCommit({
          companyId,
          provider: input.provider,
          method: input.method,
          ownership: input.ownership,
          routingKind: routing?.kind,
          firstForCompany: !earlierModel,
          ownerUserId: userId,
        });
      }
      return { connectionId: id, grantId };
    }));
    // Quota refresh can hold this lock through a 60-second token exchange.
    // Keep the verified sign-in in memory across two 30-second acquisition
    // timeouts instead of making its caller discard a successful login.
    for (let attempt = 0; ; attempt++) {
      try { return await persist(); }
      catch (error) {
        if (attempt >= 2 || (error as NodeJS.ErrnoException)?.code !== WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE) throw error;
      }
    }
  }
  async function recoverQuotaCredentialInTransaction(
    tx: Db, row: Parameters<typeof credential>[0], current: string, onRecoveryStarted?: () => void,
  ) {
    const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
    if (!metadata.success || !["openai", "google"].includes(metadata.data.provider) || metadata.data.method !== "subscription") return null;
    const recovery = quotaCredentialRecovery(row.connection.companyId, row.grant.id);
    const pending = await recovery.read();
    if (!pending) return null;
    const ref = row.grant.credentialSecretRefs.find(ref => ref.configPath === "ai.credential");
    if (!ref || (pending.provider ?? "openai") !== metadata.data.provider
      || pending.secretId !== ref.secretId || pending.connectionId !== row.connection.id || pending.baseHash !== quotaCredentialHash(current)) {
      await recovery.clear();
      return null;
    }
    if (metadata.data.provider === "google") {
      const [secret] = await tx.select({ epoch: companySecrets.aiSessionEpoch, version: companySecrets.latestVersion })
        .from(companySecrets).where(and(eq(companySecrets.companyId, row.connection.companyId), eq(companySecrets.id, ref.secretId))).for("update");
      if (!pending.google || pending.google.sessionEpoch !== secret?.epoch || pending.google.baseVersion !== secret?.version
        || pending.google.versionSelector !== (ref.versionSelector ?? "latest")
        || pending.google.accountEmail.toLowerCase() !== row.grant.providerTenant?.name?.toLowerCase()) {
        await recovery.clear();
        return null;
      }
      if (!pending.google.verified) {
        onRecoveryStarted?.();
        throw new Error("Google credential recovery needs account verification");
      }
    }
    onRecoveryStarted?.();
    await secretService(tx).rotate(ref.secretId, { value: pending.value, preserveAiSessionEpoch: true }, { userId: row.grant.subjectUserId });
    // Automatic rotation changes secret revision, not the grant mutation marker
    // used to fence reconnect attempts. Ownership and access are unchanged.
    await logActivity(tx, { companyId: row.connection.companyId, actorType: "system", actorId: "quota_recovery",
      action: "ai_connection.credential_refreshed", entityType: "tool_connection", entityId: row.connection.id,
      details: { provider: metadata.data.provider, grantId: row.grant.id } });
    return pending.value;
  }

  async function runtimeCredential(row: Parameters<typeof credential>[0]) {
    const metadata = aiConnectionMetadataSchema.safeParse(row.connection.config.ai);
    if (!metadata.success || !["openai", "google"].includes(metadata.data.provider) || metadata.data.method !== "subscription") return credential(row);
    if (!(await quotaCredentialRecovery(row.connection.companyId, row.grant.id).read())) return credential(row);
    let savingReplacement = false;
    return withAccountHomeSecretMutationLock(undefined, row.connection.companyId, async () => {
      if (metadata.data.provider === "google") {
        const recovery = quotaCredentialRecovery(row.connection.companyId, row.grant.id);
        const pending = await recovery.read();
        if (pending?.provider === "google" && pending.google && !pending.google.verified
          && pending.connectionId === row.connection.id
          && pending.google.accountEmail.toLowerCase() === row.grant.providerTenant?.name?.toLowerCase()) {
          const ref = row.grant.credentialSecretRefs.find(ref => ref.configPath === "ai.credential");
          const [secret] = await db.select({ epoch: companySecrets.aiSessionEpoch, version: companySecrets.latestVersion })
            .from(companySecrets).where(and(eq(companySecrets.companyId, row.connection.companyId), eq(companySecrets.id, pending.secretId)));
          const current = await credential(row);
          if (ref?.secretId === pending.secretId && (ref.versionSelector ?? "latest") === pending.google.versionSelector
            && secret?.epoch === pending.google.sessionEpoch && secret?.version === pending.google.baseVersion
            && pending.baseHash === quotaCredentialHash(current)) {
            savingReplacement = true;
            // Network verification runs before acquiring database row locks.
            // The transaction below rechecks the exact saved generation.
            await prepareAntigravityCredentialRecovery({ originalCredential: current,
              refreshedCredential: pending.value, accountEmail: pending.google.accountEmail,
              scope: { companyId: row.connection.companyId, accountKey: row.grant.id },
              persistVerified: value => recovery.write({ ...pending, value, google: { ...pending.google!, verified: true } }),
            });
          }
        }
      }
      let recovered = false;
      const value = await db.transaction(async tx => {
        const [grant] = await tx.select().from(connectionGrants).where(and(
          eq(connectionGrants.id, row.grant.id), eq(connectionGrants.companyId, row.connection.companyId),
          eq(connectionGrants.connectionId, row.connection.id),
        )).for("update", { noWait: true });
        if (!grant || grant.status !== "active") throw new Error("credentials_unavailable");
        const ref = grant.credentialSecretRefs.find(ref => ref.configPath === "ai.credential");
        if (!ref) throw new Error("credentials_unavailable");
        await tx.select({ id: companySecrets.id }).from(companySecrets).where(and(
          eq(companySecrets.id, ref.secretId), eq(companySecrets.companyId, row.connection.companyId),
        )).for("update", { noWait: true });
        const selected = { connection: row.connection, grant };
        const current = await aiConnectionService(tx as unknown as Db).credential(selected);
        const pending = await recoverQuotaCredentialInTransaction(tx as unknown as Db, selected, current, () => {
          savingReplacement = true;
        });
        recovered = pending !== null;
        return pending ?? current;
      });
      if (recovered) await quotaCredentialRecovery(row.connection.companyId, row.grant.id).clear()
        .catch(error => logger.warn({ err: error, grantId: row.grant.id }, "Saved runtime credential recovery cleanup pending"));
      return value;
    }).catch(error => {
      // Once a matching replacement is found, a failed write or commit must
      // defer execution. Keep its journal so the next attempt can save it.
      if (savingReplacement) {
        throw unprocessable("AI credentials are being updated. Retry shortly.", { code: "ai_connection_busy" });
      }
      // Drizzle wraps Postgres errors in `cause`. Contention is a temporary
      // pre-provider wait, not evidence that this account needs reconnecting.
      let current: unknown = error;
      for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
        const value = current as { code?: unknown; cause?: unknown };
        if (value.code === WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE || value.code === "55P03") {
          throw unprocessable("AI credentials are being updated. Retry shortly.", { code: "ai_connection_busy" });
        }
        current = value.cause;
      }
      throw error;
    });
  }

  /**
   * True unless this is a shared grant whose credential the provider still
   * accepts. Personal grants, and methods without a usage probe, keep the
   * existing behaviour: the run's auth failure is enough to revoke.
   */
  async function sharedCredentialRejectedByProvider(input: {
    companyId: string;
    runId?: string;
    agentId?: string;
    attribution: AiConnectionAttribution & { identity: string };
  }): Promise<boolean> {
    const { attribution } = input;
    const [grant] = await db.select().from(connectionGrants).where(and(
      eq(connectionGrants.companyId, input.companyId),
      eq(connectionGrants.id, attribution.grantId),
      eq(connectionGrants.connectionId, attribution.connectionId),
    ));
    if (!grant || grant.status !== "active" || grant.kind !== "organization") return true;
    const [connection] = await db.select().from(toolConnections).where(and(
      eq(toolConnections.companyId, input.companyId),
      eq(toolConnections.id, attribution.connectionId),
      eq(toolConnections.connectionPurpose, "ai"),
    ));
    if (!connection) return true;
    const metadata = aiConnectionMetadataSchema.safeParse(connection.config.ai);
    if (!metadata.success || !supportsAiConnectionUsage(metadata.data.provider, metadata.data.method)
      || isPassiveOnlyAiUsageProvider(metadata.data.provider, metadata.data.method)
      || metadata.data.provider === "google") return true;
    let probe: Awaited<ReturnType<typeof probeAiConnectionUsage>>;
    try {
      // A failed run alone cannot attest that a shared Codex credential
      // was revoked. Never retry with its bearer or consume its refresh token.
      const value = metadata.data.provider === "openai" ? "" : await credential({ connection, grant });
      probe = await probeAiConnectionUsage(metadata.data, value);
    } catch (error) {
      logger.warn({ err: error, grantId: grant.id }, "Shared AI credential verification failed; keeping the grant active");
      probe = { ...metadata.data, checkedAt: new Date().toISOString(), source: null, planType: null, limits: [], overage: null,
        status: "error", errorCode: "provider_unavailable", message: "Verification failed" };
    }
    if (probe.errorCode === "authentication_required") return true;
    await logActivity(db, {
      companyId: input.companyId, actorType: "system", actorId: input.runId ? "heartbeat" : "adapter_test",
      agentId: input.agentId, runId: input.runId, action: "ai_connection.authentication_failure_unconfirmed",
      entityType: "tool_connection", entityId: connection.id,
      details: { provider: attribution.provider, grantId: grant.id, probeStatus: probe.status, probeErrorCode: probe.errorCode ?? null },
    });
    return false;
  }
  /** A late failure must never invalidate credentials that were refreshed or reconnected meanwhile. */
  async function markAuthenticationFailed(input: {
    companyId: string;
    runId?: string;
    agentId?: string;
    runStartedAt: Date;
    attribution: AiConnectionAttribution & { identity: string };
  }) {
    // One failed run must not take a whole company offline (APP-199). Before
    // revoking a shared grant, ask the provider whether the credential still
    // works. Revoke only when the provider also rejects it.
    if (!await sharedCredentialRejectedByProvider(input)) return;
    return withAccountHomeSecretMutationLock(undefined, input.companyId, async () => {
      let recovered = false;
      await db.transaction(async (tx) => {
        const { attribution } = input;
        const [grant] = await tx.select().from(connectionGrants).where(and(
          eq(connectionGrants.companyId, input.companyId),
          eq(connectionGrants.id, attribution.grantId),
          eq(connectionGrants.connectionId, attribution.connectionId),
        )).for("update");
        if (!grant || grant.status !== "active" || grant.updatedAt > input.runStartedAt) return;
        const [connection] = await tx.select().from(toolConnections).where(and(
          eq(toolConnections.companyId, input.companyId),
          eq(toolConnections.id, attribution.connectionId),
          eq(toolConnections.connectionPurpose, "ai"),
        ));
        if (!connection) return;
        const metadata = aiConnectionMetadataSchema.safeParse(connection.config.ai);
        if (!metadata.success || metadata.data.provider !== attribution.provider || metadata.data.method !== attribution.method) return;
        const ref = grant.credentialSecretRefs.find((candidate) => candidate.configPath === "ai.credential");
        if (!ref) return;
        await tx.select({ id: companySecrets.id }).from(companySecrets).where(and(
          eq(companySecrets.companyId, input.companyId), eq(companySecrets.id, ref.secretId),
        )).for("update");
        const value = await aiConnectionService(tx as unknown as Db).credential({ connection, grant });
        const generation = createHash("sha256").update(value).digest("hex").slice(0, 16);
        if (attribution.identity !== `${grant.id}:${attribution.responsibleUserId ?? "shared"}:${generation}`) return;
        // A quota exchange may have consumed this run's token before a failed
        // database commit. Save its working replacement instead of revoking it.
        recovered = await recoverQuotaCredentialInTransaction(tx as unknown as Db, { connection, grant }, value) !== null;
        if (recovered) return;
        await tx.update(connectionGrants).set({ status: "needs_reauthorization", updatedAt: new Date() })
          .where(eq(connectionGrants.id, grant.id));
        await tx.update(toolConnections).set({ healthStatus: "error", healthMessage: "Sign in again to restore this AI connection.", updatedAt: new Date() })
          .where(eq(toolConnections.id, connection.id));
        await logActivity(tx as unknown as Db, {
          companyId: input.companyId, actorType: "system", actorId: input.runId ? "heartbeat" : "adapter_test",
          agentId: input.agentId, runId: input.runId, action: "ai_connection.authentication_failed",
          entityType: "tool_connection", entityId: connection.id,
          details: { provider: attribution.provider, grantId: grant.id },
        });
      });
      if (recovered) await quotaCredentialRecovery(input.companyId, input.attribution.grantId).clear()
        .catch(error => logger.warn({ err: error, grantId: input.attribution.grantId }, "Saved failed-run credential recovery cleanup pending"));
    });
  }
  // A quota read uses the same credential audience as execution. Operator status
  // alone never grants access to another member's personal subscription.
  async function quotaAccounts(companyId: string, userId: string, includeOtherProviders = false) {
    if (!(await membership(companyId, userId))) return [];
    const visible = await list(companyId, userId);
    const accounts = await rows(companyId);
    return accounts.flatMap(row => {
      const summary = visible.find(item => item.id === row.connection.id && item.grantId === row.grant.id);
      if (!summary || summary.method !== "subscription" || !(includeOtherProviders ? ["openai", "anthropic", "xai"] : ["openai", "anthropic", "google"]).includes(summary.provider)) return [];
      return [{ ...row, summary }];
    });
  }
  async function updateSettings(
    companyId: string,
    userId: string,
    connectionId: string,
    input: { usePaidCredits: boolean },
    options: { canManageShared: boolean },
  ): Promise<{ connectionId: string; usePaidCredits: boolean; grantIds: string[] }> {
    const [connection] = await db
      .select()
      .from(toolConnections)
      .where(
        and(
          eq(toolConnections.id, connectionId),
          eq(toolConnections.companyId, companyId),
          eq(toolConnections.connectionPurpose, "ai"),
        ),
      )
      .limit(1);
    if (!connection) throw notFound("AI connection not found");
    const metadata = aiConnectionMetadataSchema.safeParse(connection.config?.ai);
    if (
      !metadata.success ||
      metadata.data.provider !== "google" ||
      metadata.data.method !== "subscription" ||
      metadata.data.routing
    ) {
      throw unprocessable("Paid credit settings are only available for Google Antigravity sign-in connections");
    }
    if (input.usePaidCredits) {
      await assertCompanyAiBillingPolicyAllowsConnection(db, companyId, {
        method: metadata.data.method,
        provider: metadata.data.provider,
        routing: metadata.data.routing,
        usePaidCredits: input.usePaidCredits,
      });
    }
    const grants = await db
      .select({ id: connectionGrants.id, kind: connectionGrants.kind, subjectUserId: connectionGrants.subjectUserId, status: connectionGrants.status })
      .from(connectionGrants)
      .where(and(eq(connectionGrants.companyId, companyId), eq(connectionGrants.connectionId, connectionId)));
    if (connection.credentialPolicy === "per_user") {
      const ownsPersonalGrant = grants.some(
        (grant) => grant.kind === "user" && grant.subjectUserId === userId && grant.status !== "revoked",
      );
      if (!ownsPersonalGrant) {
        throw forbidden("Only the account owner can update this connection's settings");
      }
    } else if (!options.canManageShared) {
      throw forbidden("Missing connections:configure permission");
    }
    const now = new Date();
    const { aiPaidCreditsEnabledAt: _previousEnabledAt, ...restConfig } = connection.config;
    await db
      .update(toolConnections)
      .set({
        config: {
          ...restConfig,
          ai: {
            ...metadata.data,
            usePaidCredits: input.usePaidCredits,
          },
          ...(input.usePaidCredits ? { aiPaidCreditsEnabledAt: now.toISOString() } : {}),
        },
        updatedAt: now,
      })
      .where(and(eq(toolConnections.id, connectionId), eq(toolConnections.companyId, companyId)));
    return {
      connectionId,
      usePaidCredits: input.usePaidCredits,
      grantIds: grants.filter((grant) => grant.status !== "revoked").map((grant) => grant.id),
    };
  }
  return { list, selectDecision, selectFastResponse, selectImageGeneration, selectPromptInjectionPrevention, quotaAccounts, subscriptionAccounts: (companyId: string, userId: string) => quotaAccounts(companyId, userId, true), select, credential, runtimeCredential, probeUsage, refreshActiveQuota, cachedUsage, usageSummary, listUsageTargets, probeBackgroundUsageTarget, accountIdentity, save, setDefault, updateSettings, membership, markAuthenticationFailed };
}
