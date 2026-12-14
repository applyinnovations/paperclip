/**
 * Fork (APP-2521): stall wakes that cannot help a waiter whose setup fails the
 * same way on every run.
 *
 * Upstream's sweep (`wakeWaitersOfStalledIssues`) bounds failed runs per stall.
 * APP-2521 saw one waiter, whose `reuse_existing` workspace had been archived,
 * fail setup identically on every stall wake. These checks add two rules on
 * top of upstream's:
 * - after a stall wake's run fails for a reason a retry cannot fix (an
 *   archived workspace, a missing model, denied project access), the waiter is
 *   woken for no stall until one of its setup prerequisites changes
 *   (`setupPrerequisitesKey`), so a second stalled child or a replacement
 *   recovery action does not re-run the same failing setup;
 * - a waiter with a stall wake still waiting to run gets no second one.
 */
import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, executionWorkspaces, heartbeatRuns, issues, projectAccessMembers, projects,
  projectWorkspaces, type Db } from "@paperclipai/db";
import { ISSUE_BLOCKER_STALLED_WAKE_REASON } from "@paperclipai/shared";
import { isConfigurationIncompleteFailedRun, WORKSPACE_VALIDATION_FAILURE_CODE } from "../../modules/wake-queue/domain/values.js";
import { PROJECT_ACCESS_DENIED } from "../project-access-denial.js";

/** A wake that has not run yet: a second stall wake for its waiter waits for it. */
const PENDING_WAKE_STATUSES = ["queued", "deferred_issue_execution", "claimed"];

/**
 * Whether a run's failure code means re-running the same wake fails the same
 * way: the run stopped in setup for a configuration, workspace or access
 * reason that only a person (or a change to the issue) can fix.
 */
export function isDeterministicSetupFailureCode(errorCode: string | null | undefined) {
  if (!errorCode) return false;
  return isConfigurationIncompleteFailedRun({ errorCode }) || errorCode === WORKSPACE_VALIDATION_FAILURE_CODE
    || errorCode === PROJECT_ACCESS_DENIED || errorCode.startsWith("low_trust_");
}

type WaiterSetupInputs = {
  assigneeAgentId: string | null; projectId: string | null;
  executionWorkspaceId: string | null; executionWorkspacePreference: string | null;
  executionWorkspaceSettings: Record<string, unknown> | null;
};

async function readWaiterSetupInputs(db: Db, companyId: string, waiterId: string): Promise<WaiterSetupInputs | null> {
  const [waiter] = await db.select({ assigneeAgentId: issues.assigneeAgentId, projectId: issues.projectId,
    executionWorkspaceId: issues.executionWorkspaceId, executionWorkspacePreference: issues.executionWorkspacePreference,
    executionWorkspaceSettings: issues.executionWorkspaceSettings }).from(issues)
    .where(and(eq(issues.companyId, companyId), eq(issues.id, waiterId))).limit(1);
  return (waiter as WaiterSetupInputs | undefined) ?? null;
}

/**
 * A digest of what a waiter's run setup depends on. A deterministic setup
 * failure is not retried while it is unchanged; repairing any input lets the
 * stall through again: the issue's workspace binding and settings, the bound
 * workspace's status (unarchived), the assignee (reassigned), the agent's
 * adapter, runtime configuration, environment and permissions (model or trust
 * fixed), the project, its visibility, git authority and repositories, and
 * the agent's access to it. Only fields a failed run does not itself touch are
 * read, so a failure never invalidates its own suppression.
 */
export async function setupPrerequisitesKey(db: Db, companyId: string, waiterId: string) {
  const waiter = await readWaiterSetupInputs(db, companyId, waiterId);
  if (!waiter) return null;
  const [workspace] = waiter.executionWorkspaceId
    ? await db.select({ status: executionWorkspaces.status }).from(executionWorkspaces)
      .where(and(eq(executionWorkspaces.companyId, companyId), eq(executionWorkspaces.id, waiter.executionWorkspaceId))).limit(1)
    : [];
  const [agent] = waiter.assigneeAgentId
    ? await db.select({ adapterType: agents.adapterType, adapterConfig: agents.adapterConfig, runtimeConfig: agents.runtimeConfig,
      defaultEnvironmentId: agents.defaultEnvironmentId, permissions: agents.permissions }).from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.id, waiter.assigneeAgentId))).limit(1)
    : [];
  let project: unknown = null;
  if (waiter.projectId) {
    const [row] = await db.select({ visibility: projects.visibility, gitAuthorizedByUserId: projects.gitAuthorizedByUserId })
      .from(projects).where(and(eq(projects.companyId, companyId), eq(projects.id, waiter.projectId))).limit(1);
    const repositories = await db.select({ id: projectWorkspaces.id, sourceType: projectWorkspaces.sourceType,
      cwd: projectWorkspaces.cwd, repoUrl: projectWorkspaces.repoUrl, repoRef: projectWorkspaces.repoRef,
      remoteProvider: projectWorkspaces.remoteProvider, remoteWorkspaceRef: projectWorkspaces.remoteWorkspaceRef })
      .from(projectWorkspaces).where(and(eq(projectWorkspaces.companyId, companyId), eq(projectWorkspaces.projectId, waiter.projectId)))
      .orderBy(asc(projectWorkspaces.id));
    const [member] = waiter.assigneeAgentId
      ? await db.select({ id: projectAccessMembers.id }).from(projectAccessMembers)
        .where(and(eq(projectAccessMembers.projectId, waiter.projectId), eq(projectAccessMembers.subjectType, "agent"),
          eq(projectAccessMembers.subjectId, waiter.assigneeAgentId))).limit(1)
      : [];
    project = { ...row, repositories, agentIsMember: Boolean(member) };
  }
  return createHash("sha256").update(JSON.stringify([
    waiter.executionWorkspaceId, waiter.executionWorkspacePreference, waiter.executionWorkspaceSettings ?? null,
    workspace?.status ?? null, waiter.assigneeAgentId, agent ?? null, waiter.projectId, project,
  ])).digest("hex").slice(0, 32);
}

const waiterStallWakeKeys = (waiterId: string) =>
  sql`${agentWakeupRequests.idempotencyKey} like ${`${ISSUE_BLOCKER_STALLED_WAKE_REASON}:${waiterId}:%`}`;

/**
 * The stall-wake checks for one waiter. `prerequisites()` is computed at most
 * once and is recorded on the wake's payload (`waiterSetupPrerequisites`).
 */
export function waiterStallWakeSetup(db: Db, companyId: string, waiter: { id: string }) {
  let prerequisites: Promise<string | null> | undefined;
  const prerequisitesKey = () => (prerequisites ??= setupPrerequisitesKey(db, companyId, waiter.id));
  return {
    prerequisitesKey,
    /**
     * Whether the waiter's latest stall wake that ran, for any stall or
     * recovery action, failed setup deterministically and its prerequisites
     * are unchanged: every stall for this waiter would fail the same way.
     */
    async settledByDeterministicFailure() {
      const [lastRun] = await db.select({ payload: agentWakeupRequests.payload, runErrorCode: heartbeatRuns.errorCode })
        .from(agentWakeupRequests)
        .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, agentWakeupRequests.runId))
        .where(and(eq(agentWakeupRequests.companyId, companyId),
          sql`${agentWakeupRequests.payload}->>'issueId' = ${waiter.id}`,
          waiterStallWakeKeys(waiter.id), isNotNull(agentWakeupRequests.runId)))
        .orderBy(desc(agentWakeupRequests.requestedAt)).limit(1);
      if (!lastRun || !isDeterministicSetupFailureCode(lastRun.runErrorCode)) return false;
      const key = await prerequisitesKey();
      return key !== null && (lastRun.payload as Record<string, unknown> | null)?.waiterSetupPrerequisites === key;
    },
    /** Whether another stall's wake for this waiter is still waiting to run. */
    async hasPendingStallWake() {
      const [pending] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.companyId, companyId),
          sql`${agentWakeupRequests.payload}->>'issueId' = ${waiter.id}`,
          waiterStallWakeKeys(waiter.id), inArray(agentWakeupRequests.status, PENDING_WAKE_STATUSES))).limit(1);
      return Boolean(pending);
    },
  };
}
