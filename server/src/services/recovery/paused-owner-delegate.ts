import { and, eq, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { reachableManager } from "../attention-source-eligibility.js";
import { authorizationService } from "../authorization.js";
import type { StrandedRecoveryNoticeSeed } from "./stranded-notice.js";

export const ISSUE_PAUSED_OWNER_RECOVERY_DELEGATE_WAKE_REASON =
  "issue_paused_owner_recovery_delegate" as const;

const ACTOR_ID = "paused-owner-recovery-delegate";

export type UnavailableOwnerInfo = {
  id: string;
  companyId: string;
  name: string;
  reportsTo: string | null;
  status: string;
  pauseReason: string | null;
};

export type ResolvedRecoveryDelegate = {
  ownerAgentId: string | null;
  ownerAgentName: string | null;
  ownerAgentStatus: string | null;
  ownerPauseReason: string | null;
  delegateAgentId: string | null;
  delegateAgentName: string | null;
};

export type PausedOwnerDelegateWakeInput = {
  issue: {
    id: string;
    companyId: string;
    identifier: string | null;
    title: string;
    status: string;
    projectId: string | null;
    parentId: string | null;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
    responsibleUserId: string | null;
  };
  recoveryAction: {
    id: string;
    cause: string;
    fingerprint: string;
    nextAction: string;
  };
  owner: {
    id: string;
    name: string | null;
    status: string | null;
    pauseReason: string | null;
  };
  delegate: {
    id: string;
    name: string | null;
  };
};

export type PausedOwnerDelegateWakeup = (
  agentId: string,
  opts: {
    source: "automation";
    triggerDetail: "system";
    reason: string;
    payload: Record<string, unknown>;
    idempotencyKey: string;
    requestedByActorType: "system";
    requestedByActorId: string;
    contextSnapshot: Record<string, unknown>;
    allowRunCoalescing: false;
    issueStateGuard?: {
      statuses: string[];
      assigneeAgentId: string;
      oncePerIdempotencyKey: true;
    };
  },
) => Promise<unknown>;

/**
 * Resolve the reachable manager (`agents.reportsTo`) who can act as delegate
 * when a task's owning agent or active reviewer cannot be invoked.
 */
export async function resolveUnavailableOwnerDelegate(
  db: Pick<Db, "select">,
  companyId: string,
  owner: UnavailableOwnerInfo | null | undefined,
): Promise<ResolvedRecoveryDelegate> {
  if (!owner || owner.companyId !== companyId) {
    return {
      ownerAgentId: null,
      ownerAgentName: null,
      ownerAgentStatus: null,
      ownerPauseReason: null,
      delegateAgentId: null,
      delegateAgentName: null,
    };
  }

  let delegateAgentId: string | null = null;
  let delegateAgentName: string | null = null;

  if (owner.reportsTo && owner.reportsTo !== owner.id) {
    const [manager] = await db
      .select({
        id: agents.id,
        name: agents.name,
        status: agents.status,
        runtimeConfig: agents.runtimeConfig,
      })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.id, owner.reportsTo)))
      .limit(1);
    if (manager && reachableManager(owner, new Map([[manager.id, manager]]))) {
      delegateAgentId = manager.id;
      delegateAgentName = manager.name;
    }
  }

  return {
    ownerAgentId: owner.id,
    ownerAgentName: owner.name,
    ownerAgentStatus: owner.status,
    ownerPauseReason: owner.pauseReason ?? null,
    delegateAgentId,
    delegateAgentName,
  };
}

/**
 * Honest recovery `nextAction` for a paused or otherwise non-invokable owner.
 * Never offers dead "Press Retry" while the owner cannot run.
 */
export function buildUnavailableOwnerNextAction(input: {
  ownerName: string | null | undefined;
  ownerStatus: string | null | undefined;
  ownerPauseReason: string | null | undefined;
  delegateName: string | null | undefined;
  isReview?: boolean;
}): string {
  const isReview = input.isReview === true;
  const name = input.ownerName?.trim() || (isReview ? "The reviewer" : "The assigned agent");
  const delegate = input.delegateName?.trim() || null;
  const reason = input.ownerPauseReason?.trim() || null;
  const reassignAction = isReview ? "choose another reviewer" : "reassign the task";

  if (input.ownerStatus === "paused") {
    const roleSuffix = isReview ? " and cannot review this task" : "";
    if (reason === "budget") {
      return delegate
        ? `${name} is paused (budget hold)${roleSuffix}. Lift the budget hold and resume ${name}, or have ${delegate} ${reassignAction}.`
        : `${name} is paused (budget hold)${roleSuffix}. Lift the budget hold and resume ${name}, or ${reassignAction}.`;
    }
    const reasonSuffix = reason ? ` (${reason})` : "";
    return delegate
      ? `${name} is paused${reasonSuffix}${roleSuffix}. Resume ${name}, or have ${delegate} ${reassignAction}.`
      : `${name} is paused${reasonSuffix}${roleSuffix}. Resume ${name} or ${reassignAction}.`;
  }

  const unavailableVerb = isReview ? "cannot review this task right now" : "cannot run right now";
  return delegate
    ? `${name} ${unavailableVerb}. Fix ${name}, or have ${delegate} ${reassignAction}.`
    : `${name} ${unavailableVerb}. Fix ${name} or ${reassignAction}.`;
}

export function buildUnavailableOwnerNoticeSeed(input: {
  ownerName: string | null | undefined;
  ownerStatus: string | null | undefined;
  ownerPauseReason: string | null | undefined;
  delegateName: string | null | undefined;
}): StrandedRecoveryNoticeSeed {
  const name = input.ownerName?.trim() || "The assigned agent";
  const delegate = input.delegateName?.trim() || null;
  const nextAction = buildUnavailableOwnerNextAction({
    ownerName: name,
    ownerStatus: input.ownerStatus,
    ownerPauseReason: input.ownerPauseReason,
    delegateName: delegate,
    isReview: false,
  });

  return {
    title: input.ownerStatus === "paused" ? "Assigned agent is paused" : "Automatic recovery blocked",
    tone: "danger",
    body: delegate
      ? `${name} can't run right now, so Paperclip stopped this task instead of retrying it. It is still assigned to them. ${nextAction}`
      : `${name} can't run right now, so Paperclip stopped this task instead of retrying it. It is still assigned to them. To continue, resume or fix the agent, or assign the task to someone else.`,
    nextAction,
  };
}

export function pausedOwnerDelegateWakeKey(recoveryActionId: string, fingerprint: string): string {
  return `${ISSUE_PAUSED_OWNER_RECOVERY_DELEGATE_WAKE_REASON}:${recoveryActionId}:${fingerprint}`;
}

/**
 * Send one idempotent wake to a paused/non-invokable owner's reachable manager
 * when that manager can read the issue, keyed on recoveryActionId + fingerprint.
 */
export async function wakePausedOwnerRecoveryDelegate(
  db: Db,
  enqueueWakeup: PausedOwnerDelegateWakeup,
  input: PausedOwnerDelegateWakeInput,
): Promise<boolean> {
  const { issue, recoveryAction, owner, delegate } = input;
  const idempotencyKey = pausedOwnerDelegateWakeKey(recoveryAction.id, recoveryAction.fingerprint);

  const [existing] = await db
    .select({ id: agentWakeupRequests.id })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, issue.companyId),
        sql`${agentWakeupRequests.payload}->>'issueId' = ${issue.id}`,
        eq(agentWakeupRequests.reason, ISSUE_PAUSED_OWNER_RECOVERY_DELEGATE_WAKE_REASON),
        eq(agentWakeupRequests.idempotencyKey, idempotencyKey),
      ),
    )
    .limit(1);
  if (existing) return false;

  const access = authorizationService(db);
  const readable = (
    await access.decide({
      actor: {
        type: "agent",
        agentId: delegate.id,
        companyId: issue.companyId,
        onBehalfOfUserId: issue.responsibleUserId ?? null,
      },
      action: "issue:read",
      resource: {
        type: "issue",
        companyId: issue.companyId,
        issueId: issue.id,
        projectId: issue.projectId,
        parentIssueId: issue.parentId,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        status: issue.status,
      },
    })
  ).allowed;

  const log = {
    companyId: issue.companyId,
    issueId: issue.id,
    issueIdentifier: issue.identifier,
    recoveryActionId: recoveryAction.id,
    delegateAgentId: delegate.id,
    ownerAgentId: owner.id,
    ownerAgentStatus: owner.status,
    ownerPauseReason: owner.pauseReason,
  };

  if (!readable) {
    logger.warn(
      { event: "paused_owner_recovery_delegate_unreadable", ...log },
      "paused owner's manager cannot read stranded issue; skipping delegate wake",
    );
    return false;
  }

  const delegateContext = {
    recoveryActionId: recoveryAction.id,
    recoveryCause: recoveryAction.cause,
    fingerprint: recoveryAction.fingerprint,
    ownerAgentId: owner.id,
    ownerAgentName: owner.name,
    ownerAgentStatus: owner.status,
    ownerPauseReason: owner.pauseReason,
    nextAction: recoveryAction.nextAction,
  };

  try {
    const wake = await enqueueWakeup(delegate.id, {
      source: "automation",
      triggerDetail: "system",
      reason: ISSUE_PAUSED_OWNER_RECOVERY_DELEGATE_WAKE_REASON,
      payload: {
        issueId: issue.id,
        recoveryActionId: recoveryAction.id,
        pausedOwnerRecoveryDelegate: delegateContext,
      },
      idempotencyKey,
      requestedByActorType: "system",
      requestedByActorId: ACTOR_ID,
      contextSnapshot: {
        issueId: issue.id,
        taskId: issue.id,
        wakeReason: ISSUE_PAUSED_OWNER_RECOVERY_DELEGATE_WAKE_REASON,
        source: "issue.paused_owner_recovery_delegate",
        recoveryActionId: recoveryAction.id,
        recoveryCause: recoveryAction.cause,
        pausedOwnerRecoveryDelegate: delegateContext,
      },
      allowRunCoalescing: false,
      ...(issue.assigneeAgentId
        ? {
            issueStateGuard: {
              statuses: [issue.status],
              assigneeAgentId: issue.assigneeAgentId,
              oncePerIdempotencyKey: true,
            },
          }
        : {}),
    });
    if (!wake) return false;

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: "system",
      actorId: ACTOR_ID,
      action: "issue.paused_owner_recovery_delegate_woken",
      entityType: "issue",
      entityId: issue.id,
      agentId: delegate.id,
      issueId: issue.id,
      details: {
        recoveryActionId: recoveryAction.id,
        recoveryCause: recoveryAction.cause,
        fingerprint: recoveryAction.fingerprint,
        ownerAgentId: owner.id,
        ownerAgentStatus: owner.status,
        ownerPauseReason: owner.pauseReason,
        delegateAgentId: delegate.id,
      },
    });
    logger.info(
      { event: "paused_owner_recovery_delegate_woken", ...log },
      "woke manager delegate for paused-owner recovery action",
    );
    return true;
  } catch (err) {
    logger.warn(
      { err, event: "paused_owner_recovery_delegate_wake_failed", ...log },
      "failed to wake manager delegate for paused-owner recovery action",
    );
    return false;
  }
}
