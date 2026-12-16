import { and, eq, inArray, or, sql } from "drizzle-orm";
import { heartbeatRuns, issueRecoveryActions as actions, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE } from "../environment-provider-unavailable-error.js";

export const PROVIDER_BATCH_MS = 30_000;
export const PROVIDER_BATCH_SIZE = 3;
export const providerHold = and(eq(actions.kind, "stranded_assigned_issue"),
  eq(actions.ownerType, "system"), eq(actions.cause, ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE),
  inArray(actions.status, ["active", "escalated"]), sql`${actions.wakePolicy}->>'type' = 'manual_retry'`);

export const pendingProviderWake = and(eq(actions.status, "resolved"),
  sql`${actions.evidence}#>>'{providerRecovery,wake}' = 'pending'`);
// Keep the indexed UUID side of this join intact, including for older actions
// whose evidence might be incomplete.
export const providerRunId = sql`case when ${actions.evidence}->>'latestRunId'
  ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  then (${actions.evidence}->>'latestRunId')::uuid end`;

// The existing recovery pass rebuilds this hint on boot. Durable readiness
// belongs to the hold so a restart never turns a failure into a success.
const watched = new WeakMap<Db, Set<string>>();
const paused = new WeakMap<Db, Set<string>>();
function keys(map: WeakMap<Db, Set<string>>, db: Db) {
  let set = map.get(db);
  if (!set) map.set(db, set = new Set());
  return set;
}
export function watchProviderHolds(db: Db, companyId: string, active: boolean) {
  const companies = keys(watched, db);
  if (active) companies.add(companyId);
  else companies.delete(companyId);
}

export function providerPaused(db: Db, companyId: string, environmentId: string) {
  return paused.get(db)?.has(companyId + ":" + environmentId) ?? false;
}

export async function recordProviderLease(db: Db, companyId: string, environmentId: string, acquired: boolean) {
  if (!watched.get(db)?.has(companyId)) return;
  const key = companyId + ":" + environmentId;
  const stops = keys(paused, db);
  if (!acquired) stops.add(key);
  // Only a transition changes the deadline. Repeated successes cannot
  // postpone a batch and an open circuit has no timer.
  try {
    await db.transaction(async tx => {
      // Order overlapping acquisitions before checking for a transition.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"provider-signal:" + key}, 0))`);
      const condition = and(or(providerHold, pendingProviderWake), eq(actions.companyId, companyId),
        acquired ? sql`${actions.evidence}->>'providerReadyAt' is null`
          : sql`${actions.evidence}->>'providerReadyAt' is not null`,
        sql`exists (select 1 from ${heartbeatRuns} r where r.company_id = ${actions.companyId}
          and r.id = ${providerRunId}
          and r.result_json #>> '{environmentProvider,environmentId}' = ${environmentId})`);
      const [changed] = await tx.select({ id: actions.id }).from(actions).where(condition).limit(1);
      if (!changed) return;
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.activeRecoveryActions, JSON.stringify({ companyId }));
      await tx.update(actions).set({ evidence: sql`${actions.evidence} || jsonb_build_object('providerReadyAt',
        ${acquired ? Date.now() + PROVIDER_BATCH_MS : null}::bigint)` }).where(condition);
    });
    // The durable deadline (or lack of one) now fences every replica.
    stops.delete(key);
  } catch (err) {
    // Never convert a valid lease into a failed acquisition or mask the original failure.
    logger.warn({ err, companyId, environmentId }, "Could not record provider recovery signal");
  }
}
