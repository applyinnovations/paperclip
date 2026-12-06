/** The lifecycle controls admission. Execution status describes current work. */
export const AGENT_LIFECYCLE_STATES = [
  "pending_approval", "preparing", "verifying", "ready", "pausing", "paused",
  "resuming", "terminating", "cleaning_up", "terminated", "rejected",
] as const;
export type AgentLifecycleState = typeof AGENT_LIFECYCLE_STATES[number];

export interface AgentLifecycleOperation {
  id: string;
  resumeState?: "preparing" | "verifying" | "ready";
  hostComplete: boolean;
  completedPluginIds: string[];
  leaseOwner?: string;
  leaseUntil?: string;
  /** The controller process holding the lease; restart recovery settles it once proven gone. */
  leaseHolder?: { bootId: string; pid: number; hostHash: string; processStartedAt: string | null };
  retryAt?: string;
  /** Healthy host verification awaits a durable external producer, not a retry timer. */
  waitingForSignal?: boolean;
  /** A committed recheck raced an active host attempt; its defer must not park it. */
  recheckRequested?: boolean;
  /** A failed configuration check waits for configuration repair or an explicit retry. */
  retryRequired?: boolean;
  /** When the current step started returning pending; it is parked past the worker's ceiling. */
  pendingSince?: string;
  /** Failed generic host verification tests for this saved configuration. */
  verificationFailures?: number;
  attempts: number;
  responsibleUserId?: string | null;
  /** Why a pause started: its holds and the company's pause reason at that moment. Runs the
   * pause stops record it, so a budget resume continues only work its own budget stopped. */
  pauseCause?: { holds: string[]; companyPauseReason: string | null };
  /** The last harness test lifecycle verification ran. Carried across operations. */
  lastHarnessTest?: AgentHarnessTestSummary;
}

/** One harness test check: its code, level and fixed message. Detail and hint are never kept. */
export interface AgentHarnessTestCheckSummary {
  code: string;
  level: "info" | "warn" | "error";
  message: string;
}

/** What the harness test ran in. An image ref and digest only for an immutable sandbox image. */
export interface AgentHarnessTestRunner {
  kind: "sandbox" | "managed_sandbox" | "local" | "provider_api";
  environmentId: string | null;
  image: string | null;
  imageDigest: string | null;
}

/** Secret-free summary of the last harness test lifecycle verification ran. */
export interface AgentHarnessTestSummary {
  testedAt: string;
  status: "pass" | "warn" | "fail";
  passed: boolean;
  /** The lifecycle failure code the result mapped to; null when it passed. */
  failureCode: string | null;
  checks: AgentHarnessTestCheckSummary[];
  runner: AgentHarnessTestRunner | null;
  lifecycleOperationId: string | null;
  lifecycleVersion: number;
  attempts: number | null;
}

/** The lifecycle operation fields an agent-readable view exposes: no lease holder or responsible user. */
export type AgentLifecycleOperationView = Pick<AgentLifecycleOperation,
  "id" | "resumeState" | "hostComplete" | "completedPluginIds" | "retryAt" | "waitingForSignal"
  | "retryRequired" | "pendingSince" | "verificationFailures" | "attempts">;

/** GET /api/agents/:id/lifecycle */
export interface AgentLifecycleView {
  agentId: string;
  companyId: string;
  lifecycleState: AgentLifecycleState;
  lifecycleVersion: number;
  lifecycleError: string | null;
  operation: AgentLifecycleOperationView | null;
  lastHarnessTest: AgentHarnessTestSummary | null;
}

export interface AgentLifecycleRequest {
  companyId: string;
  agentId: string;
  operationId: string;
  version: number;
  phase: AgentLifecycleState;
  environmentDriverKey?: string;
  instanceSecrets?: Record<string, string>;
}
export interface AgentLifecycleResult {
  operationId: string;
  version: number;
  status: "complete" | "pending";
  instanceSecrets?: Record<string, string | null>;
}
