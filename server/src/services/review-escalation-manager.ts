import type { Db } from "@paperclipai/db";
import { agents } from "@paperclipai/db";
import { isAgentStatusInvokable, type IssueExecutionStagePrincipal } from "@paperclipai/shared";
import { and, eq } from "drizzle-orm";
import { parseIssueExecutionState } from "./issue-execution-policy.js";

/**
 * Resolves `reviewEscalationManager` for `applyIssueExecutionPolicyTransition`:
 * the manager (`reportsTo`) of the pending review stage's return assignee,
 * when that manager is an agent in the same company that can be woken (not
 * paused, terminated or pending approval). Only an agent participant's
 * decision on a pending stage can exhaust review rounds, so any other request
 * returns `{}` without querying.
 *
 * Spread the result into the transition input.
 */
export async function loadReviewEscalationManager(
  db: Db,
  input: {
    companyId: string;
    executionState: unknown;
    actorAgentId: string | null | undefined;
  },
): Promise<{ reviewEscalationManager?: IssueExecutionStagePrincipal | null }> {
  const state = parseIssueExecutionState(input.executionState);
  const returnAgentId = state?.returnAssignee?.type === "agent" ? state.returnAssignee.agentId : null;
  if (
    !input.actorAgentId ||
    state?.status !== "pending" ||
    state.currentParticipant?.type !== "agent" ||
    state.currentParticipant.agentId !== input.actorAgentId ||
    !returnAgentId
  ) {
    return {};
  }

  const implementer = await db
    .select({ reportsTo: agents.reportsTo })
    .from(agents)
    .where(and(eq(agents.id, returnAgentId), eq(agents.companyId, input.companyId)))
    .then((rows) => rows[0] ?? null);
  const managerId = implementer?.reportsTo ?? null;
  if (!managerId) return { reviewEscalationManager: null };

  const manager = await db
    .select({ id: agents.id, status: agents.status })
    .from(agents)
    .where(and(eq(agents.id, managerId), eq(agents.companyId, input.companyId)))
    .then((rows) => rows[0] ?? null);
  if (!manager || !isAgentStatusInvokable(manager.status)) return { reviewEscalationManager: null };
  return { reviewEscalationManager: { type: "agent", agentId: manager.id, userId: null } };
}
