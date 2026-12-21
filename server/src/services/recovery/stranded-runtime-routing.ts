import { and, asc, eq, isNull, ne, notInArray, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, issues, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import {
  AUTO_WAKE_NON_INVOKABLE_AGENT_STATUSES,
  reachableManager,
} from "../attention-source-eligibility.js";
import { isPersonOwnedFailureCode } from "../continuation-cause.js";
import { ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE } from "../environment-provider-unavailable-error.js";
import { DATABASE_UNAVAILABLE_CODE } from "../database-unavailable-wait.js";
import { isHeartbeatWakeOnDemandEnabled } from "../heartbeat-policy.js";
import { issueService } from "../issues.js";
import {
  isNativeSandboxDiskFullReport,
  NATIVE_SANDBOX_DISK_FULL,
} from "../native-runtime/native-sandbox-disk-full.js";
import { PLUGIN_WORKER_UNAVAILABLE_CODE } from "../plugin-worker-unavailable-error.js";
import { REMOTE_WORKSPACE_PREPARATION_TIMEOUT_CODE, REMOTE_WORKSPACE_RESTORE_FAILED_CODE } from "../remote-workspace-transport.js";
import { REMOTE_WORKSPACE_WRITER_PENDING_MESSAGE } from "../remote-workspace-writer-hold.js";
import { REUSABLE_SANDBOX_RESUME_FAILED_CODE } from "../reusable-sandbox-resume-error.js";
import { RUN_MCP_UNAVAILABLE_CODE } from "../run-mcp-availability.js";
import { RUNNER_REVISION_MISMATCH_CODE } from "../runner-revision-mismatch.js";
import { SANDBOX_LOST_CODE } from "../sandbox-lost.js";
import { STORAGE_UNAVAILABLE_CODE } from "../../storage/storage-unavailable.js";
import {
  WORKSPACE_PROVIDER_FAILED_CODE,
  WORKSPACE_RUNTIME_UPDATING_CODE,
} from "../workspace-provider-failure.js";
import { RECOVERY_ORIGIN_KINDS } from "./origins.js";
import {
  readTransientWorkspaceSourceFailure,
  recordRecoveryGroupCyclePrevented,
} from "./workspace-source-transient.js";

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type DbOrTransaction = Db | DbTransaction;

export const STRANDED_RUNTIME_RECOVERY_POLICY =
  "agent_runtime_recovery_no_takeover_v1" as const;

export const STRANDED_RUNTIME_RECOVERY_WAKE_POLICY_TYPE =
  "runtime_recovery_owner" as const;

export const STRANDED_RUNTIME_RECOVERY_WAKE_REASON =
  "issue_runtime_recovery_requested" as const;

export const STRANDED_RUNTIME_OUTAGE_ORIGIN_PREFIX = "runtime_outage:" as const;

const ACTOR_ID = "stranded-runtime-recovery";

const NON_READY_LIFECYCLE_STATES = new Set(["preparing", "verifying", "resuming"]);

const PLATFORM_RELIABILITY_NAME_RE =
  /\b(?:platform reliability|site reliability|sre|devops)\b/i;

const PLATFORM_RELIABILITY_PRIMARY_RE =
  /\b(?:platform reliability|site reliability|sre)\b/i;

const LOW_TRUST_POLICY_REFUSAL_RE = /low-trust execution requires/i;

const RUNTIME_SETUP_ERROR_CODES = new Set<string>([
  "setup_failed",
  REMOTE_WORKSPACE_PREPARATION_TIMEOUT_CODE,
  REMOTE_WORKSPACE_RESTORE_FAILED_CODE,
  REUSABLE_SANDBOX_RESUME_FAILED_CODE,
  "workspace_git_scan_timeout",
  "workspace_git_scan_saturated",
  "repository_catalog_unavailable",
  SANDBOX_LOST_CODE,
  WORKSPACE_PROVIDER_FAILED_CODE,
  WORKSPACE_RUNTIME_UPDATING_CODE,
  ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE,
  DATABASE_UNAVAILABLE_CODE,
  STORAGE_UNAVAILABLE_CODE,
  PLUGIN_WORKER_UNAVAILABLE_CODE,
  RUN_MCP_UNAVAILABLE_CODE,
  RUNNER_REVISION_MISMATCH_CODE,
]);

const RUNTIME_PROCESS_LOST_ERROR_CODES = new Set<string>([
  "process_lost",
  "server_shutdown_interrupted",
  "controller_lease_lost",
  "native_session_interrupted",
  "native_runner_process_exited",
  "native_restart_recovery_blocked",
  "local_runtime_api_listener_unavailable",
  "runner_remote_process_identity_unavailable",
  "execution_finalization_deadline_exceeded",
  "provider_transport_failed",
]);

export type RuntimeOutageGroup =
  | "disk_full"
  | "runtime_setup"
  | "runtime_process_lost"
  | "workspace_source";

export type StrandedRuntimeFailureClassification = {
  group: RuntimeOutageGroup;
  originId: string;
  title: string;
  summary: string;
  errorCode: string | null;
};

export type StrandedRuntimeRecoveryOwner = {
  agentId: string;
  agentName: string;
  routedVia: "assignee_manager" | "platform_reliability";
};

export type DebouncedRuntimeRecoveryIssueResult = {
  recoveryIssue: {
    id: string;
    identifier: string | null;
    title: string;
    assigneeAgentId: string | null;
  };
  ownerAgentId: string;
  ownerAgentName: string;
  routedVia: StrandedRuntimeRecoveryOwner["routedVia"];
  created: boolean;
  appended: boolean;
};

export type StrandedRuntimeRecoveryWakeInput = {
  companyId: string;
  recoveryIssueId: string;
  recoveryIssueIdentifier: string | null;
  recoveryActionId: string;
  ownerAgentId: string;
  runtimeOutageGroup: RuntimeOutageGroup;
  causeSummary: string;
  sourceIssueId: string;
  sourceIssueIdentifier: string | null;
};

export type StrandedRuntimeRecoveryWakeup = (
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
    allowRunCoalescing: true;
  },
) => Promise<unknown>;

export function runtimeOutageOriginId(group: RuntimeOutageGroup): string {
  return `${STRANDED_RUNTIME_OUTAGE_ORIGIN_PREFIX}${group}`;
}

export function strandedRuntimeRecoveryWakeKey(recoveryIssueId: string): string {
  return `${STRANDED_RUNTIME_RECOVERY_WAKE_REASON}:${recoveryIssueId}`;
}

/**
 * Classify whether a stranded escalation on an agent-owned task was caused by a
 * transient runtime/infrastructure failure (disk full, sandbox/workspace setup,
 * or process lost on restart) that should be routed to an agent owner and
 * debounced per outage cause instead of emitting one Board Inbox card per task.
 */
export function classifyStrandedRuntimeFailure(input: {
  issue: {
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
  };
  recoveryKind: string;
  recoveryCause: string;
  hasUnavailableOwner: boolean;
  latestRun: {
    status: string;
    errorCode: string | null;
    error: string | null;
    resultJson?: unknown;
  } | null;
}): StrandedRuntimeFailureClassification | null {
  if (!input.issue.assigneeAgentId || input.issue.assigneeUserId) return null;
  if (input.hasUnavailableOwner) return null;
  if (input.recoveryKind === "workspace_validation") {
    return classifyTransientWorkspaceSourceFailure(input.latestRun);
  }
  if (input.recoveryKind !== "stranded_assigned_issue") return null;
  if (
    input.recoveryCause === "provider_quota" ||
    input.recoveryCause === ENVIRONMENT_PROVIDER_UNAVAILABLE_CODE ||
    input.recoveryCause === "execution_review_participant_recovery"
  ) {
    return null;
  }
  const run = input.latestRun;
  if (!run || run.status === "succeeded") return null;
  const errorCode = run.errorCode?.trim() || null;
  const errorText = run.error?.trim() || "";
  if (errorCode && isPersonOwnedFailureCode(errorCode)) return null;

  if (
    errorCode === NATIVE_SANDBOX_DISK_FULL ||
    (errorText.length > 0 && isNativeSandboxDiskFullReport(errorText))
  ) {
    return {
      group: "disk_full",
      originId: runtimeOutageOriginId("disk_full"),
      title: "Runtime recovery: sandbox or workspace disk full",
      summary: "sandbox or workspace disk full (ENOSPC)",
      errorCode: errorCode ?? NATIVE_SANDBOX_DISK_FULL,
    };
  }

  if (errorCode && RUNTIME_SETUP_ERROR_CODES.has(errorCode)) {
    // Workspace-writer holds have their own dedicated recovery pass
    // (`released-writer-escalation.ts` / `legacy-workspace-rehome.ts`) and
    // low-trust policy refusals are configuration choices, not runtime outages.
    if (
      errorText === REMOTE_WORKSPACE_WRITER_PENDING_MESSAGE ||
      LOW_TRUST_POLICY_REFUSAL_RE.test(errorText)
    ) {
      return null;
    }
    return {
      group: "runtime_setup",
      originId: runtimeOutageOriginId("runtime_setup"),
      title: "Runtime recovery: sandbox or workspace setup failure",
      summary: "sandbox or workspace setup failure",
      errorCode,
    };
  }

  if (
    input.recoveryCause === "process_lost" ||
    (errorCode !== null && RUNTIME_PROCESS_LOST_ERROR_CODES.has(errorCode))
  ) {
    return {
      group: "runtime_process_lost",
      originId: runtimeOutageOriginId("runtime_process_lost"),
      title: "Runtime recovery: runtime process lost on restart",
      summary: "runtime process lost or interrupted",
      errorCode: errorCode ?? input.recoveryCause,
    };
  }

  return null;
}

/**
 * A workspace validation failure caused only by a held, quarantined or
 * reentrant repository source (or a full disk) is a runtime condition, not a
 * repository-access problem the board must repair: it joins the runtime
 * recovery lane and resumes once the source is usable again.
 */
export function classifyTransientWorkspaceSourceFailure(
  run: { status: string; errorCode: string | null; resultJson?: unknown } | null,
): StrandedRuntimeFailureClassification | null {
  if (!run || run.status === "succeeded") return null;
  const failure = readTransientWorkspaceSourceFailure(run.resultJson);
  if (!failure) return null;
  if (failure.kind === "disk_full") {
    return {
      group: "disk_full",
      originId: runtimeOutageOriginId("disk_full"),
      title: "Runtime recovery: sandbox or workspace disk full",
      summary: "sandbox or workspace disk full (ENOSPC)",
      errorCode: "ENOSPC",
    };
  }
  return {
    group: "workspace_source",
    originId: runtimeOutageOriginId("workspace_source"),
    title: "Runtime recovery: workspace repository source unavailable",
    summary: "workspace repository source held or quarantined",
    errorCode: failure.reasons[0] ?? null,
  };
}

type CandidateAgentRow = {
  id: string;
  name: string;
  role: string;
  title: string | null;
  status: string;
  runtimeConfig: Record<string, unknown>;
  lifecycleState: string;
  lifecycleHolds: string[];
  createdAt: Date;
};

function isReachableRuntimeRecoveryOwner(agent: CandidateAgentRow | null | undefined): boolean {
  if (!agent) return false;
  if (AUTO_WAKE_NON_INVOKABLE_AGENT_STATUSES.includes(agent.status)) return false;
  if (!isHeartbeatWakeOnDemandEnabled(agent)) return false;
  if (NON_READY_LIFECYCLE_STATES.has(agent.lifecycleState)) return false;
  if (Array.isArray(agent.lifecycleHolds) && agent.lifecycleHolds.length > 0) return false;
  return true;
}

function platformReliabilityCandidateRank(agent: CandidateAgentRow): number | null {
  const name = agent.name ?? "";
  const title = agent.title ?? "";
  if (PLATFORM_RELIABILITY_PRIMARY_RE.test(name) || PLATFORM_RELIABILITY_PRIMARY_RE.test(title)) {
    return 0;
  }
  if (agent.role === "devops") {
    return 1;
  }
  if (PLATFORM_RELIABILITY_NAME_RE.test(name) || PLATFORM_RELIABILITY_NAME_RE.test(title)) {
    return 2;
  }
  return null;
}

/**
 * Resolve the agent owner for a runtime/infrastructure stranded recovery:
 * 1. The assignee's reachable manager (`agents.reportsTo`).
 * 2. Fallback: the company's reachable Platform Reliability / SRE / DevOps agent
 *    (identified generically via role/title/name, never hardcoded IDs).
 * 3. Returns null when no agent owner is reachable, so callers fall back to board.
 */
export async function resolveStrandedRuntimeRecoveryOwner(
  dbOrTx: DbOrTransaction,
  companyId: string,
  assigneeAgentId: string,
): Promise<StrandedRuntimeRecoveryOwner | null> {
  const [assignee] = await dbOrTx
    .select({
      id: agents.id,
      reportsTo: agents.reportsTo,
    })
    .from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.id, assigneeAgentId)))
    .limit(1);

  if (assignee?.reportsTo && assignee.reportsTo !== assigneeAgentId) {
    const [manager] = await dbOrTx
      .select({
        id: agents.id,
        name: agents.name,
        role: agents.role,
        title: agents.title,
        status: agents.status,
        runtimeConfig: agents.runtimeConfig,
        lifecycleState: agents.lifecycleState,
        lifecycleHolds: agents.lifecycleHolds,
        createdAt: agents.createdAt,
      })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.id, assignee.reportsTo)))
      .limit(1);

    if (
      manager &&
      reachableManager(assignee, new Map([[manager.id, manager]])) &&
      isReachableRuntimeRecoveryOwner(manager)
    ) {
      return {
        agentId: manager.id,
        agentName: manager.name,
        routedVia: "assignee_manager",
      };
    }
  }

  const companyAgents = await dbOrTx
    .select({
      id: agents.id,
      name: agents.name,
      role: agents.role,
      title: agents.title,
      status: agents.status,
      runtimeConfig: agents.runtimeConfig,
      lifecycleState: agents.lifecycleState,
      lifecycleHolds: agents.lifecycleHolds,
      createdAt: agents.createdAt,
    })
    .from(agents)
    .where(
      and(
        eq(agents.companyId, companyId),
        ne(agents.id, assigneeAgentId),
        notInArray(agents.status, [...AUTO_WAKE_NON_INVOKABLE_AGENT_STATUSES]),
      ),
    )
    .orderBy(asc(agents.createdAt), asc(agents.id));

  let best: { agent: CandidateAgentRow; rank: number } | null = null;
  for (const candidate of companyAgents) {
    if (!isReachableRuntimeRecoveryOwner(candidate)) continue;
    const rank = platformReliabilityCandidateRank(candidate);
    if (rank === null) continue;
    if (!best || rank < best.rank) {
      best = { agent: candidate, rank };
      if (rank === 0) break;
    }
  }

  if (best) {
    return {
      agentId: best.agent.id,
      agentName: best.agent.name,
      routedVia: "platform_reliability",
    };
  }

  return null;
}

function formatAffectedTaskLine(input: {
  sourceIssue: {
    id: string;
    identifier: string | null;
    title: string;
    visibility?: string | null;
  };
  errorCode: string | null;
}): string {
  const ref = input.sourceIssue.identifier ?? input.sourceIssue.id;
  const label =
    input.sourceIssue.visibility === "private"
      ? `${ref}: [private task]`
      : `${ref}: ${input.sourceIssue.title}`;
  const errorSuffix = input.errorCode ? `, error: \`${input.errorCode}\`` : "";
  return `- ${label} (id: \`${input.sourceIssue.id}\`${errorSuffix})`;
}

function buildInitialRecoveryIssueDescription(input: {
  failure: StrandedRuntimeFailureClassification;
  affectedLine: string;
}): string {
  return [
    `Automatic runtime recovery grouped stranded agent tasks caused by **${input.failure.summary}**.`,
    "",
    "## Action required",
    "- Investigate and repair the underlying runtime/infrastructure failure.",
    "- Do **not** take over or reassign the affected tasks below; their original assignees are preserved and will resume once the runtime is healthy.",
    "- Close this issue once the runtime is healthy again.",
    "",
    "## Affected tasks",
    input.affectedLine,
  ].join("\n");
}

function appendAffectedTaskLine(
  existingDescription: string | null,
  sourceIssueId: string,
  affectedLine: string,
  failure: StrandedRuntimeFailureClassification,
): { description: string; appended: boolean } {
  const current = existingDescription ?? "";
  if (current.includes(`(id: \`${sourceIssueId}\``)) {
    return { description: current, appended: false };
  }
  if (!current.trim()) {
    return {
      description: buildInitialRecoveryIssueDescription({ failure, affectedLine }),
      appended: true,
    };
  }
  const suffix = current.endsWith("\n") ? affectedLine : `\n${affectedLine}`;
  return {
    description: `${current}${suffix}`,
    appended: true,
  };
}

const RECOVERY_BLOCKER_GRAPH_MAX_DEPTH = 64;

/**
 * Whether `sourceIssueId` is the recovery issue or one of the issues that
 * transitively block it. Attaching such a task would make the recovery issue
 * wait on a task that waits on the recovery issue.
 */
export async function recoveryIssueBlockedBySource(
  tx: DbOrTransaction,
  input: { companyId: string; recoveryIssueId: string; sourceIssueId: string },
): Promise<boolean> {
  if (input.sourceIssueId === input.recoveryIssueId) return true;
  const rows = await tx.execute(sql`
    with recursive ancestors(issue_id, depth) as (
      select r.issue_id, 1 from issue_relations r
      where r.company_id = ${input.companyId} and r.related_issue_id = ${input.recoveryIssueId} and r.type = 'blocks'
      union
      select r.issue_id, a.depth + 1 from issue_relations r
      join ancestors a on r.related_issue_id = a.issue_id
      where r.company_id = ${input.companyId} and r.type = 'blocks' and a.depth < ${RECOVERY_BLOCKER_GRAPH_MAX_DEPTH}
    )
    select 1 as hit from ancestors where issue_id = ${input.sourceIssueId} limit 1`);
  return rows.length > 0;
}

/**
 * Collapse a burst of stranded agent-owned tasks sharing the same runtime
 * outage cause into one open recovery issue per `(companyId, runtimeGroup)`
 * assigned to the resolved agent owner. Serialized with a transaction-scoped
 * advisory lock matching `issues_active_stranded_issue_recovery_uq`.
 *
 * Returns null when the source task blocks the open recovery issue (directly
 * or transitively): grouping it there would deadlock both, so the caller keeps
 * the task on its own, non-grouped recovery path.
 */
export async function ensureDebouncedRuntimeRecoveryIssue(
  tx: DbTransaction,
  input: {
    companyId: string;
    failure: StrandedRuntimeFailureClassification;
    owner: StrandedRuntimeRecoveryOwner;
    sourceIssue: {
      id: string;
      identifier: string | null;
      title: string;
      visibility?: string | null;
      responsibleUserId?: string | null;
    };
  },
): Promise<DebouncedRuntimeRecoveryIssueResult | null> {
  const originId = input.failure.originId;
  const lockKey = `stranded-runtime-recovery:${input.companyId}:${originId}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);

  const affectedLine = formatAffectedTaskLine({
    sourceIssue: input.sourceIssue,
    errorCode: input.failure.errorCode,
  });

  const [existing] = await tx
    .select({
      id: issues.id,
      identifier: issues.identifier,
      title: issues.title,
      description: issues.description,
      assigneeAgentId: issues.assigneeAgentId,
    })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, input.companyId),
        eq(issues.originKind, RECOVERY_ORIGIN_KINDS.strandedIssueRecovery),
        eq(issues.originId, originId),
        isNull(issues.hiddenAt),
        notInArray(issues.status, ["done", "cancelled"]),
      ),
    )
    .limit(1);

  if (existing) {
    if (await recoveryIssueBlockedBySource(tx, {
      companyId: input.companyId,
      recoveryIssueId: existing.id,
      sourceIssueId: input.sourceIssue.id,
    })) {
      recordRecoveryGroupCyclePrevented(input.failure.group);
      logger.warn(
        {
          event: "recovery_group_cycle_prevented",
          companyId: input.companyId,
          recoveryIssueId: existing.id,
          recoveryIssueIdentifier: existing.identifier,
          sourceIssueId: input.sourceIssue.id,
          sourceIssueIdentifier: input.sourceIssue.identifier,
          runtimeOutageGroup: input.failure.group,
        },
        "stranded task blocks its runtime recovery issue; not grouping it there",
      );
      return null;
    }
    const merged = appendAffectedTaskLine(
      existing.description,
      input.sourceIssue.id,
      affectedLine,
      input.failure,
    );
    if (merged.appended) {
      await tx
        .update(issues)
        .set({
          description: merged.description,
          updatedAt: new Date(),
        })
        .where(and(eq(issues.companyId, input.companyId), eq(issues.id, existing.id)));
    }

    let ownerAgentId = existing.assigneeAgentId ?? input.owner.agentId;
    let ownerAgentName = input.owner.agentName;
    if (existing.assigneeAgentId && existing.assigneeAgentId !== input.owner.agentId) {
      const [existingOwner] = await tx
        .select({ id: agents.id, name: agents.name })
        .from(agents)
        .where(and(eq(agents.companyId, input.companyId), eq(agents.id, existing.assigneeAgentId)))
        .limit(1);
      if (existingOwner) {
        ownerAgentId = existingOwner.id;
        ownerAgentName = existingOwner.name;
      }
    }

    return {
      recoveryIssue: {
        id: existing.id,
        identifier: existing.identifier,
        title: existing.title,
        assigneeAgentId: ownerAgentId,
      },
      ownerAgentId,
      ownerAgentName,
      routedVia: input.owner.routedVia,
      created: false,
      appended: merged.appended,
    };
  }

  const txIssuesSvc = issueService(tx as unknown as Db);
  const created = await txIssuesSvc.create(
    input.companyId,
    {
      title: input.failure.title,
      description: buildInitialRecoveryIssueDescription({
        failure: input.failure,
        affectedLine,
      }),
      status: "todo",
      priority: "high",
      projectId: null,
      assigneeAgentId: input.owner.agentId,
      assigneeUserId: null,
      originKind: RECOVERY_ORIGIN_KINDS.strandedIssueRecovery,
      originId,
      originFingerprint: originId,
      responsibleUserId: input.sourceIssue.responsibleUserId ?? null,
      trustExplicitResponsibleUserId: Boolean(input.sourceIssue.responsibleUserId),
      allowDuplicate: true,
      skipProjectDefaultExecutionStages: true,
    },
    tx,
  );

  return {
    recoveryIssue: {
      id: created.id,
      identifier: created.identifier,
      title: created.title,
      assigneeAgentId: created.assigneeAgentId,
    },
    ownerAgentId: created.assigneeAgentId ?? input.owner.agentId,
    ownerAgentName: input.owner.agentName,
    routedVia: input.owner.routedVia,
    created: true,
    appended: true,
  };
}

export function buildStrandedRuntimeRecoveryNextAction(input: {
  causeSummary: string;
  ownerAgentName: string;
  recoveryIssueIdentifier: string | null;
}): string {
  const issueRef = input.recoveryIssueIdentifier
    ? ` (${input.recoveryIssueIdentifier})`
    : "";
  return (
    `Runtime failure (${input.causeSummary}) routed to ${input.ownerAgentName}${issueRef}. ` +
    "Source ownership is unchanged; automatic recovery or Retry resumes once the runtime is healthy."
  );
}

/**
 * Wake the agent owner of the debounced runtime recovery issue once per open
 * recovery issue (idempotent on `recoveryIssueId`), targeting the recovery
 * issue itself — never taking over the source tasks.
 */
export async function wakeStrandedRuntimeRecoveryOwner(
  db: Db,
  enqueueWakeup: StrandedRuntimeRecoveryWakeup,
  input: StrandedRuntimeRecoveryWakeInput,
): Promise<boolean> {
  const idempotencyKey = strandedRuntimeRecoveryWakeKey(input.recoveryIssueId);

  const [existing] = await db
    .select({ id: agentWakeupRequests.id })
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, input.companyId),
        eq(agentWakeupRequests.agentId, input.ownerAgentId),
        eq(agentWakeupRequests.reason, STRANDED_RUNTIME_RECOVERY_WAKE_REASON),
        eq(agentWakeupRequests.idempotencyKey, idempotencyKey),
      ),
    )
    .limit(1);
  if (existing) return false;

  try {
    const wake = await enqueueWakeup(input.ownerAgentId, {
      source: "automation",
      triggerDetail: "system",
      reason: STRANDED_RUNTIME_RECOVERY_WAKE_REASON,
      payload: {
        issueId: input.recoveryIssueId,
        recoveryIssueId: input.recoveryIssueId,
        recoveryActionId: input.recoveryActionId,
        runtimeOutageGroup: input.runtimeOutageGroup,
        sourceIssueId: input.sourceIssueId,
      },
      idempotencyKey,
      requestedByActorType: "system",
      requestedByActorId: ACTOR_ID,
      contextSnapshot: {
        issueId: input.recoveryIssueId,
        taskId: input.recoveryIssueId,
        wakeReason: STRANDED_RUNTIME_RECOVERY_WAKE_REASON,
        source: "issue.stranded_runtime_recovery",
        recoveryIssueId: input.recoveryIssueId,
        recoveryActionId: input.recoveryActionId,
        runtimeOutageGroup: input.runtimeOutageGroup,
      },
      allowRunCoalescing: true,
    });
    if (!wake) return false;

    await logActivity(db, {
      companyId: input.companyId,
      actorType: "system",
      actorId: ACTOR_ID,
      action: "issue.stranded_runtime_recovery_owner_woken",
      entityType: "issue",
      entityId: input.recoveryIssueId,
      agentId: input.ownerAgentId,
      issueId: input.recoveryIssueId,
      details: {
        recoveryIssueId: input.recoveryIssueId,
        recoveryIssueIdentifier: input.recoveryIssueIdentifier,
        recoveryActionId: input.recoveryActionId,
        runtimeOutageGroup: input.runtimeOutageGroup,
        causeSummary: input.causeSummary,
        sourceIssueId: input.sourceIssueId,
        sourceIssueIdentifier: input.sourceIssueIdentifier,
      },
    });
    return true;
  } catch (err) {
    logger.warn(
      {
        err,
        companyId: input.companyId,
        recoveryIssueId: input.recoveryIssueId,
        ownerAgentId: input.ownerAgentId,
        runtimeOutageGroup: input.runtimeOutageGroup,
      },
      "failed to wake agent owner for debounced runtime recovery issue",
    );
    return false;
  }
}
