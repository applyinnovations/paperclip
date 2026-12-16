import type {
  AgentLifecycleOperation,
  AgentLifecycleState,
  AgentLifecycleView,
} from "@paperclipai/shared";
import { sanitizeHarnessTestSummary } from "./agent-harness-test-summary.js";

/**
 * The read-only lifecycle view an actor who can read the agent may see: the
 * lifecycle state, a projection of the current operation and the last harness
 * test summary. The lease holder (process identity), lease owner and the
 * responsible user stay server-side.
 */
export function presentAgentLifecycle(row: {
  id: string;
  companyId: string;
  lifecycleState: AgentLifecycleState;
  lifecycleVersion: number;
  lifecycleError: string | null;
  lifecycleOperation: AgentLifecycleOperation | null;
}): AgentLifecycleView {
  const operation = row.lifecycleOperation;
  return {
    agentId: row.id,
    companyId: row.companyId,
    lifecycleState: row.lifecycleState,
    lifecycleVersion: row.lifecycleVersion,
    lifecycleError: row.lifecycleError,
    operation: operation ? {
      id: operation.id,
      resumeState: operation.resumeState,
      hostComplete: operation.hostComplete,
      completedPluginIds: operation.completedPluginIds,
      retryAt: operation.retryAt,
      waitingForSignal: operation.waitingForSignal,
      retryRequired: operation.retryRequired,
      pendingSince: operation.pendingSince,
      verificationFailures: operation.verificationFailures,
      attempts: operation.attempts,
    } : null,
    lastHarnessTest: operation?.lastHarnessTest ? sanitizeHarnessTestSummary(operation.lastHarnessTest) : null,
  };
}
