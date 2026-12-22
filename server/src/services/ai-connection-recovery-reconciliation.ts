import { and, asc, desc, eq, gt, inArray, isNull, notInArray, sql } from "drizzle-orm";
import {
  agents,
  aiConnectionPools,
  aiConnectionTaskPins,
  agentWakeupRequests,
  chatConversations,
  chatEndpoints,
  connectionGrants,
  connectionIntentDeliveries,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  issueThreadInteractions,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  aiConnectionBindingSchema,
  aiConnectionCatalogSlug,
  aiConnectionRouterBindingSchema,
  type AiConnectionBinding,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { isAiConnectionConfigurationFailure } from "./ai-auth-failure.js";
import { aiConnectionService } from "./ai-connections.js";
import type { heartbeatService } from "./heartbeat.js";
import { issueRecoveryActionService } from "./issue-recovery-actions.js";
import { issueService } from "./issues.js";

type Heartbeat = ReturnType<typeof heartbeatService>;

const DEFAULT_BATCH_SIZE = 50;
const ACTIVE_RECOVERY_STATUSES = ["active", "escalated"] as const;
const WAKE_RETRY_BASE_MS = 15_000;
const WAKE_RETRY_MAX_MS = 60 * 60_000;
const MAX_WAKE_FAILURES = 8;

const aiRecoveryField = (field: string) =>
  sql`(${issueRecoveryActions.evidence} #>> array['aiConnectionRecovery', ${field}::text])`;
const aiRecoveryRetryAt = () =>
  sql`coalesce(${aiRecoveryField("wakeRetryAt")}::bigint, 0)`;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function aiProviderMatchesServiceSlug(provider: string, serviceSlug: string): boolean {
  return provider === serviceSlug || aiConnectionCatalogSlug(provider) === serviceSlug;
}

export function readConfigurationIncompleteProvider(resultJson: unknown): string | null {
  const configIncomplete = asRecord(asRecord(resultJson)?.configurationIncomplete);
  return readNonEmptyString(configIncomplete?.provider);
}

function readConfigurationIncompleteResponsibleUserId(resultJson: unknown): string | null {
  const configIncomplete = asRecord(asRecord(resultJson)?.configurationIncomplete);
  return readNonEmptyString(configIncomplete?.responsibleUserId);
}

async function resolveUsableAiSelectionForAgent(
  txDb: Db,
  input: {
    companyId: string;
    agent: typeof agents.$inferSelect;
    latestRun: typeof heartbeatRuns.$inferSelect;
    responsibleUserId: string | null;
    expectedProvider: string | null;
  },
): Promise<{ connectionId: string; grantId: string; provider: string } | null> {
  const { companyId, agent, latestRun, responsibleUserId, expectedProvider } = input;
  const aiConnections = aiConnectionService(txDb);

  const trySelect = async (
    binding: AiConnectionBinding,
    adapterConfig: Record<string, unknown>,
  ) => {
    if (expectedProvider && binding.provider !== expectedProvider) return null;
    try {
      const selected = await aiConnections.select({
        companyId,
        agentId: agent.id,
        userId: responsibleUserId,
        adapterType: agent.adapterType,
        model: adapterConfig.model,
        runnerProvider: adapterConfig.provider,
        acpxAgent: adapterConfig.acpxAgent,
        binding,
      });
      return {
        connectionId: selected.connection.id,
        grantId: selected.grant.id,
        provider: selected.attribution.provider,
      };
    } catch (error) {
      if ([403, 404, 422].includes((error as { status?: number }).status ?? 0)) return null;
      throw error;
    }
  };

  const directBinding = aiConnectionBindingSchema.safeParse(agent.runtimeConfig.aiConnection).data;
  if (directBinding) {
    return trySelect(directBinding, agent.adapterConfig);
  }

  const routerBinding = aiConnectionRouterBindingSchema.safeParse(agent.runtimeConfig.aiConnection).data;
  if (!routerBinding) return null;

  const taskKey = readNonEmptyString(latestRun.contextSnapshot?.aiRouterTaskKey);
  const evidence = asRecord(latestRun.contextSnapshot?.aiRouterSelection);
  if (taskKey && evidence?.poolId === routerBinding.connectionId) {
    const [pin] = await txDb
      .select()
      .from(aiConnectionTaskPins)
      .where(and(
        eq(aiConnectionTaskPins.companyId, companyId),
        eq(aiConnectionTaskPins.poolId, routerBinding.connectionId),
        eq(aiConnectionTaskPins.agentId, agent.id),
        eq(aiConnectionTaskPins.taskKey, taskKey),
      ))
      .limit(1);
    const pinnedBinding = aiConnectionBindingSchema.safeParse(pin?.selection.binding).data;
    if (pin && pinnedBinding) {
      return trySelect(pinnedBinding, { ...agent.adapterConfig, ...pin.selection.runtimeConfig });
    }
  }

  const [pool] = await txDb
    .select()
    .from(aiConnectionPools)
    .where(and(
      eq(aiConnectionPools.companyId, companyId),
      eq(aiConnectionPools.id, routerBinding.connectionId),
    ))
    .limit(1);
  if (!pool || !pool.config.enabled) return null;

  for (const member of pool.config.members) {
    const memberBinding = aiConnectionBindingSchema.safeParse(member.binding).data;
    if (!memberBinding) continue;
    const memberConfig: Record<string, unknown> = {
      ...agent.adapterConfig,
      provider: member.profile.provider,
      ...(member.profile.acpxAgent ? { acpxAgent: member.profile.acpxAgent } : {}),
      model: member.profile.model,
    };
    const selected = await trySelect(memberBinding, memberConfig);
    if (selected) return selected;
  }

  return null;
}

/**
 * Reconciles blocked `configuration_incomplete` AI holds that have no pending
 * `purpose: "ai"` `connection_intent` card (for example, cardless holds or
 * holds whose card was already accepted before a fix settled its delivery).
 * Pending `purpose: "ai"` cards remain owned by `satisfiedConnectionIntentService`.
 */
export function aiConnectionRecoveryReconciliationService(
  db: Db,
  heartbeat: Pick<Heartbeat, "wakeup">,
) {
  const cursors = new Map<string, string>();
  let hasMoreCandidates = false;
  let rescanRequested = false;
  let wakeRetryDeadlineAt: number | null = null;

  function onSettled() {
    if (cursors.size > 0) rescanRequested = true;
  }

  async function reconcileOne(candidate: {
    recoveryActionId: string;
    companyId: string;
    issueId: string;
  }): Promise<{
    restored: boolean;
    actionId?: string;
  }> {
    const publications: ActivityPublication[] = [];
    const result = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      // Lock order matches satisfied-connection-intents and restoreAiBlockedTask:
      // lock the issue row first, then recovery action and interactions.
      const [issue] = await tx
        .select()
        .from(issues)
        .where(and(eq(issues.id, candidate.issueId), eq(issues.companyId, candidate.companyId)))
        .for("update");
      if (
        !issue ||
        issue.status !== "blocked" ||
        issue.hiddenAt !== null ||
        !issue.assigneeAgentId ||
        issue.assigneeUserId !== null
      ) {
        return null;
      }

      // Pending non-setup AI cards are owned by satisfiedConnectionIntentService.
      const [pendingAiCard] = await tx
        .select({ id: issueThreadInteractions.id })
        .from(issueThreadInteractions)
        .where(and(
          eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.issueId, issue.id),
          eq(issueThreadInteractions.kind, "connection_intent"),
          eq(issueThreadInteractions.status, "pending"),
          sql`${issueThreadInteractions.payload}->>'purpose' = 'ai'`,
          sql`coalesce(${issueThreadInteractions.payload}->>'agentSetup', 'false') <> 'true'`,
        ))
        .limit(1);
      if (pendingAiCard) return null;

      const recoveries = issueRecoveryActionService(db);
      const recovery = await recoveries.getActiveForIssue(issue.companyId, issue.id, tx);
      if (
        !recovery ||
        recovery.id !== candidate.recoveryActionId ||
        recovery.cause !== "configuration_incomplete"
      ) {
        return null;
      }
      const latestRunId = readNonEmptyString(recovery.evidence.latestRunId);
      if (!latestRunId) return null;

      const [latest] = await tx
        .select()
        .from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.companyId, issue.companyId),
          sql`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId', ${heartbeatRuns.nativeIssueId}::text) = ${issue.id}`,
        ))
        .orderBy(desc(heartbeatRuns.createdAt))
        .limit(1);
      if (
        !latest ||
        latest.id !== latestRunId ||
        latest.status !== "failed" ||
        latest.agentId !== issue.assigneeAgentId ||
        !isAiConnectionConfigurationFailure(latest)
      ) {
        return null;
      }

      // Respect an explicit human decline on this exact failure run.
      const [declinedAiCard] = await tx
        .select({ id: issueThreadInteractions.id })
        .from(issueThreadInteractions)
        .where(and(
          eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.issueId, issue.id),
          eq(issueThreadInteractions.kind, "connection_intent"),
          eq(issueThreadInteractions.status, "rejected"),
          eq(issueThreadInteractions.sourceRunId, latest.id),
          sql`${issueThreadInteractions.payload}->>'purpose' = 'ai'`,
        ))
        .limit(1);
      if (declinedAiCard) return null;

      // Restricted external chat retries require their original chat provenance.
      const [restrictedChat] = await tx
        .select({ id: chatConversations.id })
        .from(chatConversations)
        .innerJoin(chatEndpoints, eq(chatEndpoints.id, chatConversations.endpointId))
        .where(and(
          eq(chatConversations.companyId, issue.companyId),
          eq(chatConversations.issueId, issue.id),
          eq(chatEndpoints.externalExecutionPolicy, "restricted"),
        ))
        .limit(1);
      if (restrictedChat) return null;

      // Never reopen an issue that still has unresolved first-class dependency blockers.
      const readiness = await issueService(txDb).getDependencyReadiness(issue.id, tx);
      if (readiness.unresolvedBlockerCount > 0) return null;

      const [agent] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, issue.assigneeAgentId), eq(agents.companyId, issue.companyId)))
        .limit(1);
      if (!agent || ["terminated", "pending_approval"].includes(agent.status)) return null;

      const responsibleUserId =
        latest.responsibleUserId ?? readConfigurationIncompleteResponsibleUserId(latest.resultJson);
      const expectedProvider = readConfigurationIncompleteProvider(latest.resultJson);
      const selected = await resolveUsableAiSelectionForAgent(txDb, {
        companyId: issue.companyId,
        agent,
        latestRun: latest,
        responsibleUserId,
        expectedProvider,
      });
      if (!selected) return null;

      const now = new Date();
      // Settle any undelivered AI connection_intent delivery rows on this issue so
      // a previously accepted card does not enqueue a duplicate wake.
      const existingAiCards = await tx
        .select({ id: issueThreadInteractions.id })
        .from(issueThreadInteractions)
        .where(and(
          eq(issueThreadInteractions.companyId, issue.companyId),
          eq(issueThreadInteractions.issueId, issue.id),
          eq(issueThreadInteractions.kind, "connection_intent"),
          sql`${issueThreadInteractions.payload}->>'purpose' = 'ai'`,
          sql`coalesce(${issueThreadInteractions.payload}->>'agentSetup', 'false') <> 'true'`,
        ));
      if (existingAiCards.length > 0) {
        await tx
          .update(connectionIntentDeliveries)
          .set({ deliveredAt: now })
          .where(and(
            eq(connectionIntentDeliveries.companyId, issue.companyId),
            inArray(connectionIntentDeliveries.interactionId, existingAiCards.map((c) => c.id)),
            isNull(connectionIntentDeliveries.deliveredAt),
          ));
      }

      const updated = await issueService(db).update(
        issue.id,
        {
          status: "in_progress",
          actorUserId: null,
          companyGuard: issue.companyId,
        },
        tx,
        publications,
      );
      if (!updated) return null;

      await recoveries.resolveActiveForIssue(
        {
          companyId: issue.companyId,
          sourceIssueId: issue.id,
          actionId: recovery.id,
          status: "resolved",
          outcome: "restored",
          resolutionNote: "AI connection restored and verified available.",
        },
        tx,
      );

      await tx
        .update(issueRecoveryActions)
        .set({
          evidence: sql`coalesce(${issueRecoveryActions.evidence}, '{}'::jsonb) || ${JSON.stringify({
            aiConnectionRecovery: {
              version: 1,
              wake: "pending",
              agentId: issue.assigneeAgentId,
              connectionId: selected.connectionId,
              grantId: selected.grantId,
              provider: selected.provider,
              latestRunId: latest.id,
              recordedAt: now.toISOString(),
            },
          })}::jsonb`,
          updatedAt: now,
        })
        .where(and(
          eq(issueRecoveryActions.companyId, issue.companyId),
          eq(issueRecoveryActions.id, recovery.id),
        ));

      await logActivity(txDb, {
        companyId: issue.companyId,
        actorType: "system",
        actorId: "ai-connection-reconciliation",
        agentId: issue.assigneeAgentId,
        runId: latest.id,
        action: "issue.updated",
        entityType: "issue",
        entityId: issue.id,
        details: {
          status: updated.status,
          _previous: { status: "blocked" },
          source: "ai_connection_restored",
          connectionId: selected.connectionId,
          grantId: selected.grantId,
          provider: selected.provider,
          recoveryActionId: recovery.id,
        },
      }, publications);

      return { actionId: recovery.id };
    });

    for (const publication of publications) publishActivity(publication);
    return result ? { restored: true, actionId: result.actionId } : { restored: false };
  }

  async function deliverPendingWakes(options: { companyId?: string; batchSize?: number } = {}) {
    const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    const nowMs = Date.now();
    const pendingFilter = and(
      options.companyId ? eq(issueRecoveryActions.companyId, options.companyId) : undefined,
      eq(issueRecoveryActions.cause, "configuration_incomplete"),
      eq(issueRecoveryActions.status, "resolved"),
      sql`${aiRecoveryField("wake")} = 'pending'`,
    );

    const rows = await db
      .select({
        actionId: issueRecoveryActions.id,
        companyId: issueRecoveryActions.companyId,
        issueId: issueRecoveryActions.sourceIssueId,
        agentId: aiRecoveryField("agentId"),
        connectionId: aiRecoveryField("connectionId"),
        grantId: aiRecoveryField("grantId"),
        latestRunId: aiRecoveryField("latestRunId"),
        wakeFailures: sql<number>`coalesce(${aiRecoveryField("wakeFailures")}::int, 0)`,
      })
      .from(issueRecoveryActions)
      .where(and(pendingFilter, sql`${aiRecoveryRetryAt()} <= ${nowMs}::bigint`))
      .orderBy(aiRecoveryRetryAt(), asc(issueRecoveryActions.id))
      .limit(batchSize);

    let woken = 0;
    let failed = 0;

    for (const row of rows) {
      const targetAgentId = readNonEmptyString(row.agentId);
      const [task] = await db
        .select({
          id: issues.id,
          status: issues.status,
          assigneeAgentId: issues.assigneeAgentId,
          assigneeUserId: issues.assigneeUserId,
        })
        .from(issues)
        .where(and(eq(issues.companyId, row.companyId), eq(issues.id, row.issueId)))
        .limit(1);

      const owed =
        Boolean(targetAgentId) &&
        Boolean(task) &&
        ["in_progress", "in_review"].includes(task!.status) &&
        task!.assigneeAgentId === targetAgentId &&
        task!.assigneeUserId === null;

      const idempotencyKey = `ai-connection-restored:${row.actionId}`;
      const durableWake = () =>
        db
          .select({ id: agentWakeupRequests.id })
          .from(agentWakeupRequests)
          .where(and(
            eq(agentWakeupRequests.companyId, row.companyId),
            eq(agentWakeupRequests.idempotencyKey, idempotencyKey),
            notInArray(agentWakeupRequests.status, ["skipped", "failed", "cancelled"]),
          ))
          .limit(1);

      let delivered = !owed || (await durableWake()).length > 0;
      if (!delivered && targetAgentId) {
        try {
          const run = await heartbeat.wakeup(targetAgentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_recovery_action_restored",
            idempotencyKey,
            payload: {
              issueId: row.issueId,
              recoveryActionId: row.actionId,
              ...(row.connectionId ? { connectionId: row.connectionId } : {}),
              ...(row.grantId ? { grantId: row.grantId } : {}),
              mutation: "recovery_action_resolution",
            },
            requestedByActorType: "system",
            requestedByActorId: "ai-connection-reconciliation",
            contextSnapshot: {
              issueId: row.issueId,
              taskId: row.issueId,
              recoveryActionId: row.actionId,
              ...(row.latestRunId ? { previousRunId: row.latestRunId, retryOfRunId: row.latestRunId } : {}),
              ...(row.connectionId ? { connectionId: row.connectionId } : {}),
              ...(row.grantId ? { grantId: row.grantId } : {}),
              forceFreshSession: true,
              wakeReason: "issue_recovery_action_restored",
              source: "ai_connection.restored",
            },
            issueStateGuard: {
              statuses: ["in_progress", "in_review"],
              assigneeAgentId: targetAgentId,
            },
          });
          delivered = Boolean(run) || (await durableWake()).length > 0;
          if (delivered) woken += 1;
        } catch (error) {
          delivered = (await durableWake()).length > 0;
          if (!delivered) {
            failed += 1;
            logger.warn(
              { err: error, companyId: row.companyId, issueId: row.issueId, recoveryActionId: row.actionId },
              "Failed to enqueue wake after AI connection recovery; will retry",
            );
          }
        }
      }

      const pendingGuard = and(
        eq(issueRecoveryActions.companyId, row.companyId),
        eq(issueRecoveryActions.id, row.actionId),
        sql`${aiRecoveryField("wake")} = 'pending'`,
      );
      if (delivered) {
        await db
          .update(issueRecoveryActions)
          .set({
            evidence: sql`jsonb_set(${issueRecoveryActions.evidence}, array['aiConnectionRecovery', 'wake'], ${JSON.stringify(owed ? "delivered" : "not_owed")}::jsonb)`,
            updatedAt: new Date(),
          })
          .where(pendingGuard);
        continue;
      }

      const failures = row.wakeFailures + 1;
      if (failures >= MAX_WAKE_FAILURES) {
        await db
          .update(issueRecoveryActions)
          .set({
            evidence: sql`jsonb_set(jsonb_set(${issueRecoveryActions.evidence}, array['aiConnectionRecovery', 'wakeFailures'], ${JSON.stringify(failures)}::jsonb), array['aiConnectionRecovery', 'wake'], ${JSON.stringify("exhausted")}::jsonb)`,
            updatedAt: new Date(),
          })
          .where(pendingGuard);
        continue;
      }

      const retryAt = Date.now() + Math.min(WAKE_RETRY_MAX_MS, WAKE_RETRY_BASE_MS * 2 ** (failures - 1));
      await db
        .update(issueRecoveryActions)
        .set({
          evidence: sql`jsonb_set(jsonb_set(${issueRecoveryActions.evidence}, array['aiConnectionRecovery', 'wakeFailures'], ${JSON.stringify(failures)}::jsonb), array['aiConnectionRecovery', 'wakeRetryAt'], ${JSON.stringify(retryAt)}::jsonb)`,
          updatedAt: new Date(),
        })
        .where(pendingGuard);
    }

    const [next] = await db
      .select({ at: sql<string | null>`min(${aiRecoveryRetryAt()})` })
      .from(issueRecoveryActions)
      .where(pendingFilter);
    wakeRetryDeadlineAt = next?.at === null || next?.at === undefined ? null : Math.max(Number(next.at), Date.now());
    return { scanned: rows.length, woken, failed };
  }

  async function sweepPending(options: { companyId?: string; batchSize?: number } = {}) {
    const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    const scopeKey = options.companyId ?? "*";
    const activeCursor = cursors.get(scopeKey) ?? null;

    const candidates = await db
      .select({
        recoveryActionId: issueRecoveryActions.id,
        companyId: issueRecoveryActions.companyId,
        issueId: issueRecoveryActions.sourceIssueId,
      })
      .from(issueRecoveryActions)
      .innerJoin(
        issues,
        and(
          eq(issues.id, issueRecoveryActions.sourceIssueId),
          eq(issues.companyId, issueRecoveryActions.companyId),
        ),
      )
      .where(and(
        inArray(issueRecoveryActions.status, [...ACTIVE_RECOVERY_STATUSES]),
        eq(issueRecoveryActions.cause, "configuration_incomplete"),
        eq(issues.status, "blocked"),
        isNull(issues.hiddenAt),
        isNull(issues.assigneeUserId),
        sql`${issues.assigneeAgentId} is not null`,
        sql`not exists (
          select 1
          from ${issueThreadInteractions} pending_ai
          where pending_ai.company_id = ${issueRecoveryActions.companyId}
            and pending_ai.issue_id = ${issueRecoveryActions.sourceIssueId}
            and pending_ai.kind = 'connection_intent'
            and pending_ai.status = 'pending'
            and pending_ai.payload->>'purpose' = 'ai'
            and coalesce(pending_ai.payload->>'agentSetup', 'false') <> 'true'
        )`,
        sql`exists (
          select 1
          from ${toolConnections} tc
          inner join ${connectionGrants} cg
            on cg.connection_id = tc.id
           and cg.company_id = tc.company_id
          where tc.company_id = ${issueRecoveryActions.companyId}
            and tc.connection_purpose = 'ai'
            and tc.status = 'active'
            and tc.enabled = true
            and tc.health_status = 'ok'
            and cg.status = 'active'
        )`,
        ...(options.companyId ? [eq(issueRecoveryActions.companyId, options.companyId)] : []),
        ...(activeCursor ? [gt(issueRecoveryActions.id, activeCursor)] : []),
      ))
      .orderBy(asc(issueRecoveryActions.id))
      .limit(batchSize);

    let batchHasMore = false;
    if (candidates.length === batchSize) {
      cursors.set(scopeKey, candidates[candidates.length - 1]!.recoveryActionId);
      batchHasMore = true;
    } else {
      cursors.delete(scopeKey);
      if (scopeKey === "*" && rescanRequested) {
        rescanRequested = false;
        batchHasMore = true;
      }
    }
    if (scopeKey === "*") {
      hasMoreCandidates = batchHasMore;
    }

    let restored = 0;
    let failed = 0;
    for (const candidate of candidates) {
      try {
        const outcome = await reconcileOne(candidate);
        if (outcome.restored) restored += 1;
      } catch (error) {
        failed += 1;
        logger.warn(
          { err: error, companyId: candidate.companyId, issueId: candidate.issueId, recoveryActionId: candidate.recoveryActionId },
          "Could not reconcile blocked AI configuration_incomplete hold",
        );
      }
    }

    const wakes = await deliverPendingWakes({ companyId: options.companyId, batchSize });
    return {
      scanned: candidates.length,
      restored,
      woken: wakes.woken,
      failed: failed + wakes.failed,
      hasMore: batchHasMore,
    };
  }

  async function hasPending(): Promise<boolean> {
    if (hasMoreCandidates || rescanRequested) return true;
    const nowMs = Date.now();
    const [pendingWake] = await db
      .select({ at: sql<string | null>`min(${aiRecoveryRetryAt()})` })
      .from(issueRecoveryActions)
      .where(and(
        eq(issueRecoveryActions.cause, "configuration_incomplete"),
        eq(issueRecoveryActions.status, "resolved"),
        sql`${aiRecoveryField("wake")} = 'pending'`,
      ));
    if (pendingWake?.at === null || pendingWake?.at === undefined) {
      wakeRetryDeadlineAt = null;
      return false;
    }
    const nextAt = Number(pendingWake.at);
    wakeRetryDeadlineAt = nextAt;
    return nextAt <= nowMs;
  }

  function nextRunAt(): number | null {
    if (hasMoreCandidates || rescanRequested) return Date.now();
    return wakeRetryDeadlineAt;
  }

  return {
    sweepPending,
    deliverPendingWakes,
    hasPending,
    nextRunAt,
    onSettled,
  };
}
