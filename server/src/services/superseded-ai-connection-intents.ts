import { and, asc, eq, notInArray, sql } from "drizzle-orm";
import { agents, issueThreadInteractions, issues, type Db } from "@paperclipai/db";
import { aiConnectionBindingSchema, connectionIntentPayloadSchema, isToolConnectionAttentionHealth } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { notifyChatConfirmationResolution } from "./chat-confirmation-notifications.js";
import { enqueueTerminalIssueInteractionChatPublications } from "./chat-interaction-publications.js";
import { connectionIntentService } from "./connection-intents.js";
import { hasUnfinishedBlockers } from "./issue-dependency-wakeups.js";
import { issueRecoveryActionService } from "./issue-recovery-actions.js";
import { notifyIssueReviewState } from "./issue-review-state-notifications.js";
import { issueService } from "./issues.js";
import { connectionContinuationPendingResponse, currentAiBlockedTaskRecovery } from "./satisfied-connection-intents.js";
import type { heartbeatService } from "./heartbeat.js";

/**
 * An agent's AI provider changed (for example `claude_local` to
 * `paperclip_runner`) after it asked the board to repair the old provider's
 * authentication. Opening or completing that card fails with "The agent’s AI
 * configuration changed", so nobody can ever finish it. Retire such cards as
 * the system: never as a user answer or decline. When the card's run left its
 * task blocked only on that obsolete repair, and the agent's new AI account is
 * ready, the obsolete hold is lifted too.
 */
export const SUPERSEDED_AI_CONFIGURATION_REASON = "superseded_ai_config_changed";
const ACTOR_ID = "connection-reconciliation";

type Wakeup = Pick<ReturnType<typeof heartbeatService>, "wakeup">["wakeup"];
type Task = typeof issues.$inferSelect;
type Card = typeof issueThreadInteractions.$inferSelect;

/**
 * Retire one pending AI card when the agent's current AI configuration no
 * longer serves it. The caller holds the task and card row locks.
 */
export async function retireSupersededAiIntentLocked(tx: Db, task: Task, intent: Card, publications: ActivityPublication[]) {
  if (intent.kind !== "connection_intent" || intent.status !== "pending" || intent.companyId !== task.companyId
    || intent.issueId !== task.id || ["done", "cancelled"].includes(task.status)) return false;
  const payload = connectionIntentPayloadSchema.safeParse(intent.payload).data;
  if (payload?.purpose !== "ai") return false;
  if (!await connectionIntentService(tx).aiIntentIsSuperseded(task.companyId, intent, tx)) return false;
  const now = new Date();
  await notifyIssueReviewState(tx, { companyId: task.companyId, issueId: task.id });
  await notifyChatConfirmationResolution(tx, intent);
  // No connectionId: this is not "already connected", so no delivery wakes the
  // agent on it and a later continuation does not treat it as a live request.
  const [retired] = await tx.update(issueThreadInteractions).set({ status: "expired", resolvedAt: now, updatedAt: now,
    result: { version: 1, outcome: "expired",
      reason: `${payload.requestingAgentName}'s AI configuration changed, so this ${payload.serviceName} sign-in request no longer applies.`,
      instruction: "Your AI configuration changed after this request. Do not ask for the previous provider again; your next execution uses the current configuration." },
  }).where(and(eq(issueThreadInteractions.id, intent.id), eq(issueThreadInteractions.status, "pending"))).returning();
  if (!retired) return false;
  const { issueThreadInteractionService } = await import("./issue-thread-interactions.js");
  const interaction = await issueThreadInteractionService(tx).getById(retired.id);
  if (interaction) await enqueueTerminalIssueInteractionChatPublications(tx, interaction);
  await tx.update(issues).set({ updatedAt: now }).where(and(eq(issues.id, task.id), eq(issues.companyId, task.companyId)));
  await logActivity(tx, { companyId: task.companyId, actorType: "system", actorId: ACTOR_ID,
    action: "issue.thread_interaction_expired", entityType: "issue", entityId: task.id,
    details: { interactionId: intent.id, interactionKind: "connection_intent", interactionStatus: "expired",
      reason: SUPERSEDED_AI_CONFIGURATION_REASON, serviceSlug: payload.serviceSlug, requestingAgentId: payload.requestingAgentId,
      sourceRunId: intent.sourceRunId ?? null } }, publications);
  return true;
}

/** The agent's direct AI account selects for the responsible user and is active and healthy. Routers stay with a human. */
async function currentAiConfigurationIsReady(db: Db, companyId: string, agentId: string, responsibleUserId: string) {
  const [agent] = await db.select({ runtimeConfig: agents.runtimeConfig }).from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
  const binding = aiConnectionBindingSchema.safeParse(agent?.runtimeConfig.aiConnection).data;
  if (!binding) return false;
  const connection = await connectionIntentService(db).usableConnectionForAgent({ companyId, agentId, responsibleUserId,
    serviceSlug: binding.provider, purpose: "ai" });
  return Boolean(connection && connection.status === "active" && connection.enabled
    && !isToolConnectionAttentionHealth(connection.healthStatus));
}

/**
 * Lift a block that only waits for a superseded AI repair: the card's failed
 * run is still the task's latest run and owns its active configuration
 * recovery, no dependency or other response is outstanding, restricted chat
 * keeps its own path, and the agent's new AI account is ready.
 */
export async function restoreTaskBlockedOnSupersededAiIntent(db: Db, input: { companyId: string; issueId: string; interactionId: string },
  deps: { wakeup?: Wakeup } = {}) {
  const publications: ActivityPublication[] = [];
  const restored = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    const [task] = await tx.select().from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId))).for("update");
    const [card] = await tx.select().from(issueThreadInteractions).where(and(eq(issueThreadInteractions.id, input.interactionId),
      eq(issueThreadInteractions.companyId, input.companyId), eq(issueThreadInteractions.issueId, input.issueId)));
    const payload = connectionIntentPayloadSchema.safeParse(card?.payload).data;
    if (!task || !card || !payload || card.status !== "expired" || task.status !== "blocked" || task.assigneeUserId
      || task.assigneeAgentId !== payload.requestingAgentId) return null;
    const recovery = await currentAiBlockedTaskRecovery(txDb, task, card.sourceRunId);
    const responsibleUserId = task.responsibleUserId ?? card.addresseeUserId;
    if (!recovery || !responsibleUserId || await hasUnfinishedBlockers(tx, task)) return null;
    if (await connectionContinuationPendingResponse(txDb, task, responsibleUserId, null)) return null;
    if (!await currentAiConfigurationIsReady(txDb, task.companyId, payload.requestingAgentId, responsibleUserId)) return null;
    const updated = await issueService(db).update(task.id, { status: "in_progress", actorUserId: null, companyGuard: task.companyId }, tx, publications);
    for (const actionId of recovery.actionIds) {
      await issueRecoveryActionService(db).resolveActiveForIssue({ companyId: task.companyId, sourceIssueId: task.id, actionId,
        status: "resolved", outcome: "restored",
        resolutionNote: "The agent's AI configuration changed, so the previous provider's repair no longer applies." }, tx);
    }
    return updated;
  });
  for (const publication of publications) publishActivity(publication);
  if (!restored) return null;
  await logActivity(db, { companyId: restored.companyId, actorType: "system", actorId: ACTOR_ID, action: "issue.updated",
    entityType: "issue", entityId: restored.id, details: { status: restored.status, _previous: { status: "blocked" },
      source: SUPERSEDED_AI_CONFIGURATION_REASON, interactionId: input.interactionId } });
  if (deps.wakeup && restored.assigneeAgentId) {
    try {
      await deps.wakeup(restored.assigneeAgentId, {
        source: "automation", triggerDetail: "system", reason: "issue_commented",
        payload: { issueId: restored.id, interactionId: input.interactionId, interactionKind: "connection_intent",
          interactionStatus: "expired", mutation: "interaction" },
        idempotencyKey: `connection-intent:${input.interactionId}:superseded`,
        requestedByActorType: "system", requestedByActorId: ACTOR_ID,
        contextSnapshot: { issueId: restored.id, taskId: restored.id, interactionId: input.interactionId,
          interactionKind: "connection_intent", interactionStatus: "expired", mutation: "interaction",
          wakeReason: "issue_commented", source: "connection_intent.superseded",
          connectionIntentResolution: SUPERSEDED_AI_CONFIGURATION_REASON, forceFreshSession: true,
          ...(restored.responsibleUserId ? { responsibleUserId: restored.responsibleUserId } : {}) },
        issueStateGuard: { statuses: ["in_progress", "in_review"], assigneeAgentId: restored.assigneeAgentId },
      });
    } catch (error) {
      // The restore is durable; the stranded-work recovery still resumes the task.
      logger.warn({ err: error, interactionId: input.interactionId }, "Could not wake the agent after lifting a superseded AI repair");
    }
  }
  return restored;
}

/** Retire one card in its own transaction, then lift an obsolete block. */
export async function retireSupersededAiIntent(db: Db, candidate: { companyId: string; issueId: string; interactionId: string },
  deps: { wakeup?: Wakeup } = {}) {
  const publications: ActivityPublication[] = [];
  const retired = await db.transaction(async (tx) => {
    const [task] = await tx.select().from(issues).where(and(eq(issues.id, candidate.issueId), eq(issues.companyId, candidate.companyId))).for("update");
    const [intent] = await tx.select().from(issueThreadInteractions).where(and(eq(issueThreadInteractions.id, candidate.interactionId),
      eq(issueThreadInteractions.companyId, candidate.companyId), eq(issueThreadInteractions.issueId, candidate.issueId))).for("update");
    return task && intent ? retireSupersededAiIntentLocked(tx as unknown as Db, task, intent, publications) : false;
  });
  for (const publication of publications) publishActivity(publication);
  if (retired) await restoreTaskBlockedOnSupersededAiIntent(db, candidate, deps);
  return retired;
}

/**
 * Event-driven half: after an agent's adapter or AI binding changes, retire
 * its pending AI cards that the new configuration no longer serves. Cards it
 * still serves stay untouched. Failures are logged; the reconciliation sweep
 * retries them.
 */
export async function retireSupersededAiConnectionIntentsForAgent(db: Db, input: { companyId: string; agentId: string },
  deps: { wakeup?: Wakeup } = {}) {
  const candidates = await db.select({ interactionId: issueThreadInteractions.id, issueId: issues.id, companyId: issues.companyId })
    .from(issueThreadInteractions).innerJoin(issues, and(eq(issues.id, issueThreadInteractions.issueId),
      eq(issues.companyId, issueThreadInteractions.companyId)))
    .where(and(eq(issueThreadInteractions.companyId, input.companyId), eq(issueThreadInteractions.kind, "connection_intent"),
      eq(issueThreadInteractions.status, "pending"), notInArray(issues.status, ["done", "cancelled"]),
      sql`${issueThreadInteractions.payload}->>'purpose' = 'ai'`,
      sql`${issueThreadInteractions.payload}->>'requestingAgentId' = ${input.agentId}`))
    .orderBy(asc(issueThreadInteractions.id)).limit(200);
  let retired = 0;
  for (const candidate of candidates) {
    try {
      if (await retireSupersededAiIntent(db, candidate, deps)) retired += 1;
    } catch (error) {
      logger.warn({ err: error, interactionId: candidate.interactionId }, "Could not retire a superseded AI connection request");
    }
  }
  return { scanned: candidates.length, retired };
}

/** Route seam: run only when the update changed what selects the agent's AI provider. */
export async function retireSupersededAiConnectionIntentsAfterAgentUpdate(db: Db,
  before: Pick<typeof agents.$inferSelect, "id" | "companyId" | "adapterType" | "adapterConfig" | "runtimeConfig">,
  after: Pick<typeof agents.$inferSelect, "id" | "companyId" | "adapterType" | "adapterConfig" | "runtimeConfig" | "status">,
  deps: { wakeup?: Wakeup } = {}) {
  const changed = before.adapterType !== after.adapterType
    || JSON.stringify(before.runtimeConfig?.aiConnection ?? null) !== JSON.stringify(after.runtimeConfig?.aiConnection ?? null)
    || ["provider", "model", "acpxAgent", "engine"].some(key => JSON.stringify(before.adapterConfig?.[key] ?? null) !== JSON.stringify(after.adapterConfig?.[key] ?? null))
    || after.status === "terminated";
  if (!changed) return { scanned: 0, retired: 0 };
  try {
    return await retireSupersededAiConnectionIntentsForAgent(db, { companyId: after.companyId, agentId: after.id }, deps);
  } catch (error) {
    // The agent update already committed; the reconciliation sweep retries.
    logger.warn({ err: error, agentId: after.id }, "Could not retire superseded AI connection requests after an agent update");
    return { scanned: 0, retired: 0 };
  }
}
