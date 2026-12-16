import { and, desc, eq, gt, sql } from "drizzle-orm";
import { withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import { activityLog, companySecrets, connectionGrants, heartbeatRuns, toolConnections, type Db } from "@paperclipai/db";
import type { AiConnectionMetadata } from "@paperclipai/shared";
import { verifyAiCredentialValidity, type AiCredentialValidityResult } from "./ai-credential-validity.js";
import { quotaCredentialHash } from "./quota-credential-recovery.js";
import { logActivity } from "./activity-log.js";
import { secretService } from "./secrets.js";
import { logger } from "../middleware/logger.js";
import { sanitizeAntigravityCredential } from "../vendor/paperclip-runner/index.js";

/**
 * Shared-grant authentication failures (APP-199, APP-5366). One failed run
 * cannot take a whole company's shared AI account offline. Paperclip revokes
 * a shared grant only when the provider confirms the rejection, or, for a
 * credential it cannot check, when several distinct runs fail on the same
 * credential generation with no successful run in between.
 */
export const SHARED_GRANT_AUTH_FAILURE_UNCONFIRMED = "ai_connection.authentication_failure_unconfirmed";
export const CORROBORATION_THRESHOLD = 3;
export const CORROBORATION_WINDOW_MINUTES = 15;
const PROBE_RESULT_TTL_MS = 30_000;
const MAX_WINDOW_EVENTS = 200;

/** The credential generation recorded in a run's AI attribution identity. */
export function attributionCredentialGeneration(identity: string): string {
  return identity.slice(identity.lastIndexOf(":") + 1);
}

// One provider check per credential generation at a time. A burst of failed
// runs on one grant shares a result instead of calling the provider per run.
const probeResults = new Map<string, { expiresAt: number; result: Promise<AiCredentialValidityResult> }>();

type SharedGrantRow = {
  connection: typeof toolConnections.$inferSelect;
  grant: typeof connectionGrants.$inferSelect;
};

/**
 * Check a shared credential with the provider. Google OAuth exchanges run
 * under the company credential mutation lock, re-reading the saved value, so
 * two checks cannot race a rotated single-use refresh token and a rotated
 * token is saved before the lock is released.
 */
export async function verifySharedGrantCredential(db: Db, input: {
  row: SharedGrantRow;
  metadata: AiConnectionMetadata;
  credentialGeneration: string;
  /** Reads the saved credential, inside `tx` when one is given. */
  readCredential: (row: SharedGrantRow, tx?: Db) => Promise<string>;
  request?: typeof fetch;
  now?: () => number;
}): Promise<AiCredentialValidityResult> {
  const now = input.now ?? Date.now;
  const { row, metadata } = input;
  const key = `${row.connection.companyId}:${row.grant.id}:${input.credentialGeneration}`;
  for (const [entry, cached] of probeResults) if (cached.expiresAt <= now()) probeResults.delete(entry);
  const cached = probeResults.get(key);
  if (cached) return cached.result;
  const google = metadata.provider === "google" && metadata.method === "subscription" && !metadata.routing;
  const check = google
    ? withAccountHomeSecretMutationLock(undefined, row.connection.companyId, async () => {
      let probed: string | null = null;
      const result = await verifyAiCredentialValidity(metadata, async () => (probed = await input.readCredential(row)), { request: input.request });
      if (result.rotatedCredential && probed !== null) {
        await persistRotatedGoogleCredential(db, { row, probedCredential: probed, rotatedCredential: result.rotatedCredential, readCredential: input.readCredential });
      }
      const { rotatedCredential: _secret, ...safe } = result;
      return safe;
    })
    : verifyAiCredentialValidity(metadata, () => input.readCredential(row), { request: input.request });
  const result = check.catch((error): AiCredentialValidityResult => {
    logger.warn({ err: error, grantId: row.grant.id }, "Shared AI credential verification failed; keeping the grant active");
    return { status: "transient_error", verificationMode: google ? "oauth_probe" : "corroboration", reason: "provider_unavailable" };
  });
  probeResults.set(key, { expiresAt: now() + PROBE_RESULT_TTL_MS, result });
  return result;
}

/**
 * Save a refresh token Google rotated during a validity check. Runs inside
 * the caller's credential mutation lock, after the network exchange, and only
 * replaces the exact generation that was exchanged.
 */
async function persistRotatedGoogleCredential(db: Db, input: {
  row: SharedGrantRow;
  probedCredential: string;
  rotatedCredential: string;
  readCredential: (row: SharedGrantRow, tx?: Db) => Promise<string>;
}) {
  const { companyId } = input.row.connection;
  const value = sanitizeAntigravityCredential(input.rotatedCredential);
  const saved = await db.transaction(async tx => {
    const [grant] = await tx.select().from(connectionGrants).where(and(
      eq(connectionGrants.companyId, companyId), eq(connectionGrants.id, input.row.grant.id),
      eq(connectionGrants.connectionId, input.row.connection.id),
    )).for("update");
    if (!grant || grant.status !== "active") return false;
    const ref = grant.credentialSecretRefs.find(candidate => candidate.configPath === "ai.credential");
    if (!ref) return false;
    await tx.select({ id: companySecrets.id }).from(companySecrets).where(and(
      eq(companySecrets.companyId, companyId), eq(companySecrets.id, ref.secretId),
    )).for("update");
    const current = await input.readCredential({ connection: input.row.connection, grant }, tx as unknown as Db);
    if (quotaCredentialHash(current) !== quotaCredentialHash(input.probedCredential)) return false;
    await secretService(tx as unknown as Db).rotate(ref.secretId, { value, preserveAiSessionEpoch: true }, { userId: grant.subjectUserId });
    await logActivity(tx as unknown as Db, {
      companyId, actorType: "system", actorId: "credential_validity_probe",
      action: "ai_connection.credential_refreshed", entityType: "tool_connection", entityId: input.row.connection.id,
      details: { provider: "google", grantId: grant.id, source: "validity_probe" },
    });
    return true;
  });
  if (!saved) {
    // Another writer replaced this credential first; its value is newer.
    logger.warn({ grantId: input.row.grant.id }, "Rotated Google credential from a validity check was superseded");
  }
}

export interface SharedGrantCorroboration {
  corroborated: boolean;
  corroborationCount: number;
  corroborationThreshold: number;
  corroboratingRunIds: string[];
  windowMinutes: number;
}

/**
 * Count distinct runs that reported an authentication failure no provider
 * check could settle, for this grant's credential generation, inside the window. A successful run on
 * the grant, a grant update, or a provider check that found the credential
 * valid resets the count. Reads only `activity_log` and `heartbeat_runs`.
 */
export async function corroborateSharedGrantAuthFailure(db: Db, input: {
  companyId: string;
  connectionId: string;
  grantId: string;
  credentialGeneration: string;
  grantUpdatedAt: Date;
  now?: Date;
}): Promise<SharedGrantCorroboration> {
  const now = input.now ?? new Date();
  const windowStart = new Date(now.getTime() - CORROBORATION_WINDOW_MINUTES * 60_000);
  let boundary = input.grantUpdatedAt > windowStart ? input.grantUpdatedAt : windowStart;
  const [success] = await db.select({ finishedAt: heartbeatRuns.finishedAt }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId),
    eq(heartbeatRuns.status, "succeeded"),
    gt(heartbeatRuns.finishedAt, boundary),
    sql`${heartbeatRuns.contextSnapshot} -> 'aiConnection' ->> 'grantId' = ${input.grantId}`,
  )).orderBy(desc(heartbeatRuns.finishedAt)).limit(1);
  if (success?.finishedAt && success.finishedAt > boundary) boundary = success.finishedAt;
  const events = await db.select({ runId: activityLog.runId, createdAt: activityLog.createdAt, details: activityLog.details })
    .from(activityLog).where(and(
      eq(activityLog.companyId, input.companyId),
      eq(activityLog.entityType, "tool_connection"),
      eq(activityLog.entityId, input.connectionId),
      gt(activityLog.createdAt, boundary),
      eq(activityLog.action, SHARED_GRANT_AUTH_FAILURE_UNCONFIRMED),
      sql`${activityLog.details} ->> 'grantId' = ${input.grantId}`,
    )).orderBy(desc(activityLog.createdAt)).limit(MAX_WINDOW_EVENTS);
  const runIds = new Set<string>();
  for (const event of events) {
    // Newest first: a check that found the credential valid ends the count.
    if (event.details?.probeStatus === "valid") break;
    // Only failures no provider check could settle are witnesses. A transient
    // check failure is retried on the next run, never counted toward revocation.
    if (event.runId && event.details?.probeStatus === "unsupported"
      && event.details?.credentialGeneration === input.credentialGeneration) runIds.add(event.runId);
  }
  const corroboratingRunIds = [...runIds];
  return {
    corroborated: corroboratingRunIds.length >= CORROBORATION_THRESHOLD,
    corroborationCount: corroboratingRunIds.length,
    corroborationThreshold: CORROBORATION_THRESHOLD,
    corroboratingRunIds,
    windowMinutes: CORROBORATION_WINDOW_MINUTES,
  };
}

/** Test seam: forget cached provider checks. */
export function resetSharedGrantProbeCacheForTests() {
  probeResults.clear();
}
