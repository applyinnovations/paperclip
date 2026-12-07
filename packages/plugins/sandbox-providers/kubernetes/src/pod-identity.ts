/**
 * Pod identity for Sandbox leases.
 *
 * The agent-sandbox controller recreates a Sandbox's pod under the SAME name
 * when the pod is deleted (preemption, eviction, node failure). The new pod is
 * empty: its emptyDir workspace, the running agent and every unpushed change
 * went with the old one. Addressing pods by name alone would let a lease (or a
 * resumed lease) keep exec'ing into that fresh pod as if nothing happened.
 *
 * A lease therefore records the UID of the pod it started on, and the plugin
 * treats any other UID, a missing pod or a terminating pod as "sandbox lost",
 * carrying `SANDBOX_LOST_MARKER` so the host can tell the loss of the sandbox
 * apart from a failing command. A gone, replaced or stopped pod is never
 * exec'd into again in this worker: every later command fails fast. A
 * terminating pod whose container the preStop hook still holds stays usable,
 * so the host can export its workspace before it exits.
 */

import type { KubeClients } from "./kube-client.js";

// Local copy of lease-lifecycle's 404 check: lease-lifecycle imports this
// module, so importing back would be a cycle.
function isKubeNotFoundError(err: unknown): boolean {
  const code = (err as { code?: number; statusCode?: number }).code
    ?? (err as { code?: number; statusCode?: number }).statusCode;
  return code === 404;
}

/** Stable token in stderr / error messages that identifies a lost sandbox. */
export const SANDBOX_LOST_MARKER = "[paperclip:sandbox_lost]";

/**
 * The exec diagnostic `exitFromExecStatus` writes when the exec itself failed
 * (no command exit code): the container is gone or refused the exec.
 */
const EXEC_WITHOUT_EXIT_CODE = "Kubernetes exec failed without a command exit code";

export type PodIdentityCheck =
  | { ok: true; uid: string | null }
  | { ok: false; kind: "gone" | "replaced" | "terminating" | "stopped"; reason: string };

type PodLike = {
  metadata?: { uid?: string; deletionTimestamp?: unknown };
  status?: {
    phase?: string;
    containerStatuses?: Array<{ name?: string; state?: { running?: unknown } }>;
  };
};

/** The container the Sandbox runs its commands in (sandbox-cr-builder). */
const AGENT_CONTAINER = "agent";

/**
 * True while the agent container still runs. Without container statuses
 * (an older or partial pod object) the container is assumed to be running.
 */
function agentContainerRunning(pod: PodLike): boolean {
  const statuses = pod.status?.containerStatuses;
  if (!Array.isArray(statuses)) return true;
  const agent = statuses.find((status) => status?.name === AGENT_CONTAINER);
  return agent ? Boolean(agent.state?.running) : true;
}

/** The pod's UID, or null when the pod is gone. Other API errors propagate. */
export async function readPodUid(
  clients: KubeClients,
  namespace: string,
  podName: string,
): Promise<string | null> {
  try {
    const pod = (await clients.core.readNamespacedPod({ namespace, name: podName })) as PodLike;
    return typeof pod?.metadata?.uid === "string" && pod.metadata.uid ? pod.metadata.uid : null;
  } catch (err) {
    if (isKubeNotFoundError(err)) return null;
    throw err;
  }
}

/**
 * Pure check of a pod object against the UID the lease started on. A lease
 * without a recorded UID (created before UIDs were recorded) only fails on a
 * missing, terminating or stopped pod.
 */
export function evaluatePodIdentity(
  podName: string,
  pod: PodLike | null,
  expectedUid: string | null | undefined,
): PodIdentityCheck {
  if (!pod) return { ok: false, kind: "gone", reason: `Sandbox pod ${podName} no longer exists` };
  const uid = typeof pod.metadata?.uid === "string" && pod.metadata.uid ? pod.metadata.uid : null;
  if (expectedUid && uid !== expectedUid) {
    return {
      ok: false,
      kind: "replaced",
      reason:
        `Sandbox pod ${podName} was replaced (uid ${expectedUid} -> ${uid ?? "unknown"}); ` +
        "the original pod and its workspace are gone",
    };
  }
  if (pod.metadata?.deletionTimestamp) {
    // The preStop hook holds a deleted pod's container for the grace period, so
    // the host can still export its workspace (sandbox-prestop.ts). Once the
    // container has stopped, nothing is left to export.
    if (!agentContainerRunning(pod)) {
      return { ok: false, kind: "stopped", reason: `Sandbox pod ${podName} is terminating and its container has stopped` };
    }
    return { ok: false, kind: "terminating", reason: `Sandbox pod ${podName} is terminating` };
  }
  const phase = pod.status?.phase;
  if (phase === "Succeeded" || phase === "Failed") {
    return { ok: false, kind: "stopped", reason: `Sandbox pod ${podName} is ${phase}` };
  }
  return { ok: true, uid };
}

/**
 * True when no further command can run in the lease's sandbox. A terminating
 * pod whose container still runs is not final: the run is over, but the host
 * can and must still export its workspace from it.
 */
export function isFinalPodLoss(check: PodIdentityCheck): boolean {
  return !check.ok && check.kind !== "terminating";
}

/**
 * True when an exec ended because its process was killed by a signal
 * (128 + signal number, e.g. 143 for SIGTERM), as the preStop hook does to a
 * run when the pod is deleted.
 */
export function isSignalExit(exitCode: number | null | undefined): boolean {
  return typeof exitCode === "number" && exitCode > 128 && exitCode < 160;
}

/** Read the pod and evaluate it against the lease's recorded UID. */
export async function checkPodIdentity(
  clients: KubeClients,
  namespace: string,
  podName: string,
  expectedUid: string | null | undefined,
): Promise<PodIdentityCheck> {
  let pod: PodLike | null;
  try {
    pod = (await clients.core.readNamespacedPod({ namespace, name: podName })) as PodLike;
  } catch (err) {
    if (!isKubeNotFoundError(err)) throw err;
    pod = null;
  }
  return evaluatePodIdentity(podName, pod, expectedUid);
}

/** True when an exec result looks like the container, not the command, failed. */
export function isExecWithoutExitCode(stderr: string | null | undefined): boolean {
  return typeof stderr === "string" && stderr.includes(EXEC_WITHOUT_EXIT_CODE);
}

/** Human-readable stderr line for a lost sandbox, carrying the marker. */
export function sandboxLostMessage(reason: string): string {
  return `${SANDBOX_LOST_MARKER} The sandbox pod was lost mid-run: ${reason}. ` +
    "Its workspace cannot be recovered from this lease; a new lease is required.\n";
}

/**
 * Stderr line for a run stopped because its pod is being deleted. The pod's
 * container is still held by the preStop hook, so the host's post-run export
 * keeps the workspace; the retry needs a new lease and starts from it.
 */
export function sandboxTerminatingMessage(reason: string): string {
  return `${SANDBOX_LOST_MARKER} The sandbox pod was lost mid-run: ${reason}. ` +
    "The run was stopped; the workspace is exported from the pod before it exits " +
    "and the retry on a new lease starts from it.\n";
}

/** True when a message (stderr or error text) reports a lost sandbox. */
export function isSandboxLostMessage(value: unknown): boolean {
  return typeof value === "string" && value.includes(SANDBOX_LOST_MARKER);
}

/**
 * Per-worker record of leases whose pod was lost. Keyed by providerLeaseId.
 * Bounded: a worker holds few leases at once, and entries are dropped on
 * release/destroy; the cap only guards against a leak.
 */
export class LostSandboxRegistry {
  private readonly reasons = new Map<string, string>();

  constructor(private readonly maxEntries = 1_000) {}

  mark(leaseId: string, reason: string): void {
    if (this.reasons.has(leaseId)) return;
    if (this.reasons.size >= this.maxEntries) {
      const oldest = this.reasons.keys().next().value;
      if (oldest !== undefined) this.reasons.delete(oldest);
    }
    this.reasons.set(leaseId, reason);
  }

  reason(leaseId: string): string | null {
    return this.reasons.get(leaseId) ?? null;
  }

  forget(leaseId: string): void {
    this.reasons.delete(leaseId);
  }
}
