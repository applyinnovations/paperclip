import { notifyIssueReviewState } from "./issue-review-state-notifications.js";
import { notifyChatConfirmationResolution } from "./chat-confirmation-notifications.js";
import { enqueueTerminalIssueInteractionChatPublications } from "./chat-interaction-publications.js";
import { connectionManagementService } from "./connection-management.js";
import { chatCredentialEntryGenerations } from "./chat-channels/credentials.js";
import { and, asc, eq, gt, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import { approvals, chatEndpoints, chatExternalPrincipals, chatIdentityLinks, toolConnections, companyMemberships, connectionIntentDeliveries, issueApprovals, issueThreadInteractions, issues, type Db } from "@paperclipai/db";
import { connectionIntentPayloadSchema } from "@paperclipai/shared";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { chatCredentialRotationId, connectionIntentService } from "./connection-intents.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { logger } from "../middleware/logger.js";
import { createToolGatewayService } from "./tool-gateway.js";
import { findRuntimeProviderAccess, runtimeProviderAccessDescription, runtimeProviderAccessInstruction, type RuntimeProviderAccess } from "./runtime-provider-access.js";

type Task = Pick<typeof issues.$inferSelect, "id" | "companyId" | "projectId" | "status" | "assigneeAgentId" | "assigneeUserId">;
type Intent = Pick<typeof issueThreadInteractions.$inferSelect, "id" | "companyId" | "issueId" | "kind" | "status" | "payload" | "addresseeUserId"> & Partial<Pick<typeof issueThreadInteractions.$inferSelect, "sourceRunId">>;

async function addresseeCanWrite(db: Db, companyId: string, userId: string) {
  if (userId === "local-board") return true;
  const [membership] = await db.select().from(companyMemberships).where(and(
    eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
    eq(companyMemberships.principalId, userId),
  ));
  return membership?.status === "active" && Boolean(membership.membershipRole) && membership.membershipRole !== "viewer";
}

/** Verify existing access only. This never installs tools, grants access, or adopts an identity. */
async function findAvailableToolConnection(db: Db, task: Task, intent: Intent, policyRunId?: string | null) {
  if (intent.kind !== "connection_intent" || intent.status !== "pending"
    || intent.companyId !== task.companyId || intent.issueId !== task.id
    || task.assigneeUserId) return null;
  const parsed = connectionIntentPayloadSchema.safeParse(intent.payload);
  if (!parsed.success) return null;
  const payload = parsed.data;
  if (payload.savedSetup && payload.purpose === "channel") {
    if (payload.requestingAgentId !== task.assigneeAgentId || !intent.addresseeUserId) return null;
    const [endpoint] = await db.select().from(chatEndpoints).where(and(eq(chatEndpoints.id, payload.savedSetup.endpointId),
      eq(chatEndpoints.companyId, task.companyId), eq(chatEndpoints.connectionId, payload.savedSetup.connectionId),
      eq(chatEndpoints.assignedAgentId, payload.requestingAgentId), eq(chatEndpoints.status, "active")));
    if (!endpoint || endpoint.sponsorUserId !== intent.addresseeUserId) return null;
    const [connection] = await db.select().from(toolConnections).where(and(eq(toolConnections.id, endpoint.connectionId),
      eq(toolConnections.companyId, task.companyId), eq(toolConnections.status, "active"), eq(toolConnections.enabled, true)));
    if (!connection || !["ok", "healthy"].includes(connection.healthStatus)) return null;
    if (payload.savedSetup.action === "confirm_identity") {
      if (!endpoint.providerAccountId) return null;
      const [link] = await db.select({ id: chatIdentityLinks.id }).from(chatIdentityLinks)
        .innerJoin(chatExternalPrincipals, and(eq(chatExternalPrincipals.id, chatIdentityLinks.principalId),
          eq(chatExternalPrincipals.companyId, chatIdentityLinks.companyId)))
        .where(and(eq(chatIdentityLinks.companyId, task.companyId), eq(chatIdentityLinks.endpointId, endpoint.id),
          eq(chatIdentityLinks.paperclipUserId, intent.addresseeUserId), eq(chatIdentityLinks.status, "linked"),
          eq(chatExternalPrincipals.provider, endpoint.provider), eq(chatExternalPrincipals.providerAccountId, endpoint.providerAccountId)))
        .limit(1);
      if (!link) return null;
    }
    if (payload.savedSetup.action === "enter_credentials") {
      const proof = payload.savedSetup.credentialEntry;
      if (!proof) return null;
      const generations = chatCredentialEntryGenerations(endpoint.setup);
      const fields = Object.keys(proof.previousGenerations);
      const changed = fields.filter(field => typeof generations[field] === "string" && generations[field] !== proof.previousGenerations[field]);
      if (!changed.length || (proof.requireAll && changed.length !== fields.length)) return null;
      if (changed.some(field => field === "signingSecret" || field === "webhookSecret") && !endpoint.setup.webhookVerifiedAt) return null;
    }
    if (payload.savedSetup.credentialRotation) {
      // Rotation commits its generation and clears webhook verification in the
      // same transaction as vault refs. Old health cannot satisfy this request.
      const generation = chatCredentialRotationId(endpoint.setup);
      if (!generation || generation === payload.savedSetup.credentialRotation.previousId || !endpoint.setup.webhookVerifiedAt) return null;
    }
    const capability = await connectionManagementService(db).capability({ type: "agent", agentId: payload.requestingAgentId,
      companyId: task.companyId, onBehalfOfUserId: intent.addresseeUserId }, "connections:configure", {
      type: "connection_management", companyId: task.companyId, connectionId: connection.id, projectId: task.projectId,
      issueId: task.id, targetAgentId: payload.requestingAgentId, purpose: "chat", operation: "chat.authentication_handoff",
    });
    return capability.allowed ? connection : null;
  }
  if (payload.purpose === "ai" && !payload.savedSetup && !payload.accessRequest && !payload.upstreamService) {
    // AI authentication repair: the agent's own selected AI account (or its
    // router allocation for the failed source run) must select again and be
    // active, enabled and healthy. This never adopts a different account.
    if (payload.requestingAgentId !== task.assigneeAgentId || !intent.addresseeUserId) return null;
    if (!await addresseeCanWrite(db, task.companyId, intent.addresseeUserId)) return null;
    const connection = await connectionIntentService(db).usableConnectionForAgent({ companyId: task.companyId,
      agentId: payload.requestingAgentId, responsibleUserId: intent.addresseeUserId, serviceSlug: payload.serviceSlug,
      purpose: "ai", sourceRunId: intent.sourceRunId ?? null });
    return connection && connection.status === "active" && connection.enabled
      && ["ok", "healthy"].includes(connection.healthStatus) ? connection : null;
  }
  // Additional permissions, chat or inbox setup still need their governed
  // completion paths. Aggregator cards also name an upstream app.
  if (payload.purpose || payload.accessRequest || payload.upstreamService
    || payload.requestingAgentId !== task.assigneeAgentId || !intent.addresseeUserId) return null;
  if (!await addresseeCanWrite(db, task.companyId, intent.addresseeUserId)) return null;
  const connection = await connectionIntentService(db).usableConnectionForAgent({ companyId: task.companyId,
    agentId: payload.requestingAgentId, responsibleUserId: intent.addresseeUserId, serviceSlug: payload.serviceSlug });
  if (!connection) return null;
  // Use the gateway's exact descriptors and listing policy, including task,
  // project and routine context. Per-invocation approvals remain enforced.
  const access = await createToolGatewayService(db).summarizeConnectionAccessForAgent({
    companyId: task.companyId, connectionId: connection.id, agentId: payload.requestingAgentId,
    heartbeatRunId: policyRunId === undefined ? intent.sourceRunId ?? null : policyRunId,
    issueId: task.id, projectId: task.projectId,
  });
  return access.allowedCount + access.askFirstCount > 0 ? connection : null;
}

function isAiIntent(intent: Pick<Intent, "payload">) {
  const payload = intent.payload as { purpose?: unknown } | null;
  return payload?.purpose === "ai";
}

export async function findSatisfiedToolConnection(db: Db, task: Task, intent: Intent, policyRunId?: string | null) {
  // A failed AI authentication blocks its task; repairing it is what unblocks it.
  if (!["in_progress", "in_review"].includes(task.status) && !(task.status === "blocked" && isAiIntent(intent))) return null;
  return findAvailableToolConnection(db, task, intent, policyRunId);
}

/**
 * Access a tool card asks for that the agent already receives at runtime (the
 * operator GitHub App, or an operator-run MCP server). Verify existing access
 * only; additional tool permissions and AI or chat purposes are never matched.
 */
export async function findRuntimeAccessForIntent(db: Db, task: Task, intent: Intent) {
  if (intent.kind !== "connection_intent" || intent.status !== "pending"
    || intent.companyId !== task.companyId || intent.issueId !== task.id
    || !["in_progress", "in_review"].includes(task.status) || task.assigneeUserId) return null;
  const parsed = connectionIntentPayloadSchema.safeParse(intent.payload);
  if (!parsed.success) return null;
  const payload = parsed.data;
  if (payload.purpose || payload.accessRequest || payload.savedSetup || payload.requestingAgentId !== task.assigneeAgentId) return null;
  const serviceSlug = payload.upstreamService?.slug ?? payload.serviceSlug;
  const access = await findRuntimeProviderAccess(db, { companyId: task.companyId, agentId: payload.requestingAgentId, serviceSlug });
  return access ? { access, serviceName: payload.upstreamService?.name ?? payload.serviceName } : null;
}

/** `connection-provider:<slug>` is the provider-choice question id from connections_search. */
export const PROVIDER_CHOICE_QUESTION_PREFIX = "connection-provider:";
const PROVIDER_CHOICE_QUESTION_ID = /^connection-provider:([a-z0-9][a-z0-9-]{0,79})$/;

export function providerChoiceQuestionServices(payload: unknown): string[] {
  const record = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  const questionSet = record.questionSet && typeof record.questionSet === "object" ? record.questionSet as Record<string, unknown> : {};
  const questions = [record.questions, questionSet.questions].flatMap(list => Array.isArray(list) ? list : []);
  const slugs = questions.map(question => question && typeof question === "object"
    ? PROVIDER_CHOICE_QUESTION_ID.exec(String((question as { id?: unknown }).id ?? ""))?.[1] : undefined);
  return [...new Set(slugs.filter((slug): slug is string => Boolean(slug)))];
}

/**
 * The first provider-choice question service the agent already reaches at runtime
 * or through a usable tool connection. A provider choice for it is never needed.
 */
export async function findConnectedProviderForQuestion(db: Db, input: {
  companyId: string; agentId: string; responsibleUserId: string | null; payload: unknown;
}): Promise<{ serviceSlug: string; access: RuntimeProviderAccess | { kind: "tool_connection"; connectionId: string } } | null> {
  for (const serviceSlug of providerChoiceQuestionServices(input.payload)) {
    const runtime = await findRuntimeProviderAccess(db, { companyId: input.companyId, agentId: input.agentId, serviceSlug });
    if (runtime) return { serviceSlug, access: runtime };
    if (!input.responsibleUserId) continue;
    const connection = await connectionIntentService(db).usableConnectionForAgent({ companyId: input.companyId,
      agentId: input.agentId, responsibleUserId: input.responsibleUserId, serviceSlug });
    if (connection && ["ok", "healthy"].includes(connection.healthStatus)) {
      return { serviceSlug, access: { kind: "tool_connection", connectionId: connection.id } };
    }
  }
  return null;
}

/** Recheck both live requests and system-retired cards against the next run. */
export async function connectionContinuationPendingResponse(db: Db, task: Task, responsibleUserId: string | null,
  policyRunId?: string | null): Promise<"interaction" | "approval" | null> {
  const interactions = await db.select().from(issueThreadInteractions).where(and(
    eq(issueThreadInteractions.companyId, task.companyId), eq(issueThreadInteractions.issueId, task.id),
    or(eq(issueThreadInteractions.status, "pending"), and(eq(issueThreadInteractions.kind, "connection_intent"), eq(issueThreadInteractions.status, "expired"))),
  ));
  for (const interaction of interactions) {
    const retired = interaction.status === "expired" && interaction.result?.outcome === "expired"
      && "connectionId" in interaction.result && typeof interaction.result.connectionId === "string";
    if (interaction.status !== "pending" && !retired) continue;
    if (retired && (interaction.payload as { requestingAgentId?: string }).requestingAgentId !== task.assigneeAgentId) continue;
    if (interaction.addresseeUserId !== responsibleUserId) return "interaction";
    const connection = await findAvailableToolConnection(db, task, { ...interaction, status: "pending" }, policyRunId);
    // Historical system retirements describe a service need, not a permanent
    // binding to an account the user may later replace. Delivery and native
    // response projection still validate their own exact recorded connection.
    if (!connection) return "interaction";
  }
  const [approval] = await db.select({ id: approvals.id }).from(issueApprovals).innerJoin(approvals, and(
    eq(approvals.id, issueApprovals.approvalId), eq(approvals.companyId, issueApprovals.companyId),
  )).where(and(eq(issueApprovals.companyId, task.companyId), eq(issueApprovals.issueId, task.id),
    inArray(approvals.status, ["pending", "revision_requested"]))).limit(1);
  return approval ? "approval" : null;
}

export function satisfiedConnectionIntentService(db: Db) {
  let afterId: string | null = null;
  let questionAfterId: string | null = null;
  return {
    async sweepPending() {
      const candidates = await db.select({ id: issueThreadInteractions.id, issueId: issues.id, companyId: issues.companyId })
        .from(issueThreadInteractions).innerJoin(issues, and(
          eq(issues.id, issueThreadInteractions.issueId), eq(issues.companyId, issueThreadInteractions.companyId),
        )).where(and(eq(issueThreadInteractions.kind, "connection_intent"), eq(issueThreadInteractions.status, "pending"),
          inArray(issues.status, ["in_progress", "in_review", "blocked"]), isNull(issues.assigneeUserId),
          ...(afterId ? [gt(issueThreadInteractions.id, afterId)] : [])))
        .orderBy(asc(issueThreadInteractions.id)).limit(50);
      // Rotate past unavailable cards so they cannot starve a later ready one.
      afterId = candidates.length === 50 ? candidates[49]!.id : null;
      let satisfied = 0;
      let failed = 0;
      for (const candidate of candidates) {
        const publications: ActivityPublication[] = [];
        try {
          // Runtime token sources may call GitHub or an MCP token endpoint.
          // Warm their caches before taking row locks; the locked recheck is cached.
          const [unlockedTask] = await db.select().from(issues).where(and(eq(issues.id, candidate.issueId), eq(issues.companyId, candidate.companyId)));
          const [unlockedIntent] = await db.select().from(issueThreadInteractions).where(and(
            eq(issueThreadInteractions.id, candidate.id), eq(issueThreadInteractions.companyId, candidate.companyId)));
          if (unlockedTask && unlockedIntent) await findRuntimeAccessForIntent(db, unlockedTask, unlockedIntent);
          const updated = await db.transaction(async (tx) => {
            const txDb = tx as unknown as Db;
            const [task] = await tx.select().from(issues).where(and(
              eq(issues.id, candidate.issueId), eq(issues.companyId, candidate.companyId),
            )).for("update");
            const [intent] = await tx.select().from(issueThreadInteractions).where(and(
              eq(issueThreadInteractions.id, candidate.id), eq(issueThreadInteractions.companyId, candidate.companyId),
              eq(issueThreadInteractions.issueId, candidate.issueId),
            )).for("update");
            if (!task || !intent) return false;
            if (intent.addresseeUserId && intent.addresseeUserId !== "local-board") {
              await tx.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
                eq(companyMemberships.companyId, candidate.companyId), eq(companyMemberships.principalType, "user"),
                eq(companyMemberships.principalId, intent.addresseeUserId),
              )).for("share");
            }
            const connection = await findSatisfiedToolConnection(txDb, task, intent);
            const runtime = connection ? null : await findRuntimeAccessForIntent(txDb, task, intent);
            if (!connection && !runtime) return false;
            await notifyIssueReviewState(tx, candidate);
            const now = new Date();
            // Retire the obsolete request without inventing a human approval.
            await notifyChatConfirmationResolution(tx, intent);
            const [retired] = await tx.update(issueThreadInteractions).set({ status: "expired", resolvedAt: now, updatedAt: now,
              result: connection
                ? { version: 1, outcome: "expired", connectionId: connection.id,
                  reason: "An already authorized connection is available to the requesting agent." }
                // No connection row: delivery rechecks the runtime access before waking the agent.
                : { version: 1, outcome: "expired", connectionId: null,
                  reason: runtimeProviderAccessDescription(runtime!.access, runtime!.serviceName),
                  instruction: runtimeProviderAccessInstruction(runtime!.access, runtime!.serviceName) },
            }).where(and(eq(issueThreadInteractions.id, intent.id), eq(issueThreadInteractions.status, "pending"))).returning();
            if (!retired) return false;
            const { issueThreadInteractionService } = await import("./issue-thread-interactions.js");
            const interaction = await issueThreadInteractionService(txDb).getById(retired.id);
            if (interaction) await enqueueTerminalIssueInteractionChatPublications(txDb, interaction);
            await tx.update(issues).set({ updatedAt: now }).where(and(eq(issues.id, task.id), eq(issues.companyId, task.companyId)));
            await tx.insert(connectionIntentDeliveries).values({ interactionId: intent.id, companyId: task.companyId }).onConflictDoNothing();
            await notifyDeliveryWork(tx, DELIVERY_QUEUES.connection);
            await logActivity(txDb, { companyId: task.companyId, actorType: "system", actorId: "connection-reconciliation",
              action: "issue.thread_interaction_resolved", entityType: "issue", entityId: task.id,
              details: { interactionId: intent.id, interactionKind: "connection_intent", status: "expired",
                ...(connection
                  ? { connectionId: connection.id, resolutionSource: "existing_connection" }
                  : { connectionId: null, resolutionSource: "existing_runtime_access", runtimeAccess: runtime!.access.kind,
                    ...(runtime!.access.kind === "run_mcp_server" ? { runMcpServer: runtime!.access.serverName } : {}) }) },
            }, publications);
            return true;
          });
          for (const publication of publications) publishActivity(publication);
          if (updated) satisfied += 1;
        } catch (error) {
          failed += 1;
          logger.warn({ err: error, interactionId: candidate.id }, "Could not reconcile an already available connection");
        }
      }
      const questions = await sweepProviderChoiceQuestions();
      return { scanned: candidates.length + questions.scanned, satisfied: satisfied + questions.satisfied, failed: failed + questions.failed };
    },
  };

  /**
   * Withdraw agent-created provider-choice questions whose service the agent
   * already reaches. Native questions keep a live run waiting; issue close
   * (or the agent) settles those through the native cancellation path.
   */
  async function sweepProviderChoiceQuestions() {
    const rows = await db.select({ interaction: issueThreadInteractions, issue: issues })
      .from(issueThreadInteractions).innerJoin(issues, and(
        eq(issues.id, issueThreadInteractions.issueId), eq(issues.companyId, issueThreadInteractions.companyId),
      )).where(and(eq(issueThreadInteractions.kind, "ask_user_questions"), eq(issueThreadInteractions.status, "pending"),
        isNotNull(issueThreadInteractions.createdByAgentId), notInArray(issues.status, ["done", "cancelled"]),
        sql`exists (select 1 from jsonb_array_elements(coalesce(${issueThreadInteractions.payload}->'questions', '[]'::jsonb)) as question
          where question->>'id' like ${PROVIDER_CHOICE_QUESTION_PREFIX + "%"})`,
        ...(questionAfterId ? [gt(issueThreadInteractions.id, questionAfterId)] : [])))
      .orderBy(asc(issueThreadInteractions.id)).limit(50);
    questionAfterId = rows.length === 50 ? rows[49]!.interaction.id : null;
    let satisfied = 0;
    let failed = 0;
    const { nativeQuestionCancellationIdentity } = await import("./native-runtime/native-question-bridge.js");
    const { issueThreadInteractionService } = await import("./issue-thread-interactions.js");
    for (const { interaction, issue } of rows) {
      try {
        if (nativeQuestionCancellationIdentity(interaction)) continue;
        const found = await findConnectedProviderForQuestion(db, { companyId: issue.companyId,
          agentId: interaction.createdByAgentId!, responsibleUserId: interaction.addresseeUserId ?? issue.responsibleUserId ?? null,
          payload: interaction.payload });
        if (!found) continue;
        const withdrawn = await issueThreadInteractionService(db).withdrawInteraction(issue, interaction.id, {
          reason: `${found.serviceSlug} is already connected for the requesting agent; no external provider choice is needed.`,
        }, {});
        await logActivity(db, { companyId: issue.companyId, actorType: "system", actorId: "connection-reconciliation",
          action: "issue.thread_interaction_withdrawn", entityType: "issue", entityId: issue.id,
          details: { interactionId: withdrawn.id, interactionKind: withdrawn.kind, interactionStatus: withdrawn.status,
            serviceSlug: found.serviceSlug, resolutionSource: found.access.kind === "tool_connection" ? "existing_connection" : "existing_runtime_access",
            runtimeAccess: found.access.kind,
            ...(found.access.kind === "tool_connection" ? { connectionId: found.access.connectionId } : {}),
            ...(found.access.kind === "run_mcp_server" ? { runMcpServer: found.access.serverName } : {}) },
        });
        satisfied += 1;
      } catch (error) {
        failed += 1;
        logger.warn({ err: error, interactionId: interaction.id }, "Could not withdraw an already satisfied provider choice");
      }
    }
    return { scanned: rows.length, satisfied, failed };
  }
}
