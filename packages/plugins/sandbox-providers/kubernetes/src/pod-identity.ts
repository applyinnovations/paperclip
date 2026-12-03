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
 * treats any other UID, a missing pod or a terminating pod as "sandbox lost".
 * A lost lease is never exec'd into again in this worker: every later command
 * fails fast with the same reason, carrying `SANDBOX_LOST_MARKER` so the host
 * can tell the loss of the sandbox apart from a failing command.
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
  status?: { phase?: string };
};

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
    return { ok: false, kind: "terminating", reason: `Sandbox pod ${podName} is terminating` };
  }
  const phase = pod.status?.phase;
  if (phase === "Succeeded" || phase === "Failed") {
    return { ok: false, kind: "stopped", reason: `Sandbox pod ${podName} is ${phase}` };
  }
  return { ok: true, uid };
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
