/**
 * Resume + destroy lifecycle helpers for Kubernetes sandbox leases.
 *
 * Resume semantics: a lease is resumable only while its workload resource
 * (Sandbox CR or Job) still exists and its pod is Running/Ready (or becomes
 * Ready within a short bounded wait). Unlike Daytona — where a stopped sandbox
 * can be started again by ID — Kubernetes pods are NOT restartable: once the
 * pod backing a lease is gone or terminally failed, the lease can never be
 * revived in place. That asymmetry is intentional; the plugin reports the
 * lease as expired and the server falls back to a fresh acquireLease, which
 * provisions a new pod.
 *
 * Destroy semantics: the forced cleanup path. Deletes every resource
 * acquireLease created (Sandbox CR / Job, its pod, the per-run Secret),
 * treating 404s as success so it is idempotent and safe to call against
 * half-deleted leases.
 */

import type { KubeClients } from "./kube-client.js";
import { deleteJob, findPodForJob, getJobStatus } from "./job-orchestrator.js";
import {
  deleteSandboxCr,
  findPodForSandbox,
  getSandboxCrStatus,
  waitForSandboxReady,
} from "./sandbox-cr-orchestrator.js";
import { evaluatePodIdentity } from "./pod-identity.js";

/** True when a Kubernetes API error means "resource not found" (HTTP 404). */
export function isKubeNotFoundError(err: unknown): boolean {
  const code = (err as { code?: number; statusCode?: number }).code
    ?? (err as { code?: number; statusCode?: number }).statusCode;
  return code === 404;
}

async function ignoreNotFound(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch (err) {
    if (!isKubeNotFoundError(err)) throw err;
  }
}

export type ResumeCheckResult =
  | { resumable: true; podName: string | null; podUid: string | null; phase: "Pending" | "Running" }
  | { resumable: false; reason: string };

export interface ResumeCheckInput {
  namespace: string;
  /** Workload resource name (Sandbox CR name or Job name) == providerLeaseId. */
  name: string;
  backend: "sandbox-cr" | "job";
  /**
   * UID of the pod the lease started on. The agent-sandbox controller recreates
   * a deleted pod under the same name, empty; a different UID means the
   * original sandbox (and its workspace) is gone, so the lease is not resumable.
   * Absent on leases recorded before UIDs were: then only the name is checked.
   */
  expectedPodUid?: string | null;
  /** Bounded wait for an existing Sandbox pod to report Ready. */
  readyTimeoutMs?: number;
  pollMs?: number;
}

/**
 * Check whether the workload behind a lease is still alive and exec-able.
 * Returns `resumable: false` (never throws "expected" states) when the
 * resource is gone (404), terminally failed, terminating, or doesn't become
 * Ready within the bounded wait — all of which mean the caller should fall
 * back to a fresh acquireLease.
 */
export async function checkLeaseResumable(
  clients: KubeClients,
  input: ResumeCheckInput,
): Promise<ResumeCheckResult> {
  if (input.backend === "sandbox-cr") {
    // Bounded wait for the Sandbox to report Ready. waitForSandboxReady fails
    // fast on Failed/Terminating; a timeout means the pod never came up. None
    // of those states are resumable — k8s pods cannot be restarted in place.
    try {
      await waitForSandboxReady(clients, input.namespace, input.name, {
        timeoutMs: input.readyTimeoutMs ?? 30_000,
        pollMs: input.pollMs ?? 1_000,
      });
    } catch (err) {
      if (isKubeNotFoundError(err)) {
        return { resumable: false, reason: "Sandbox CR no longer exists" };
      }
      return {
        resumable: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    let podName: string | null;
    try {
      podName = await findPodForSandbox(clients, input.namespace, input.name);
    } catch (err) {
      // CR deleted between the readiness check and the pod lookup.
      if (isKubeNotFoundError(err)) {
        return { resumable: false, reason: "Sandbox CR no longer exists" };
      }
      throw err;
    }
    if (!podName) {
      return {
        resumable: false,
        reason: "Sandbox is Ready but no backing pod was found",
      };
    }

    // Confirm the pod itself is Running and not being torn down — the CR
    // status can lag pod deletion.
    let pod: { metadata?: { uid?: string; deletionTimestamp?: unknown }; status?: { phase?: string } };
    try {
      pod = await clients.core.readNamespacedPod({
        namespace: input.namespace,
        name: podName,
      }) as typeof pod;
    } catch (err) {
      if (isKubeNotFoundError(err)) {
        return { resumable: false, reason: `Pod ${podName} no longer exists` };
      }
      throw err;
    }
    // A replaced pod is Running and Ready under the same name, so check its
    // identity before its phase.
    const identity = evaluatePodIdentity(podName, pod, input.expectedPodUid);
    if (!identity.ok && identity.kind === "replaced") {
      return { resumable: false, reason: identity.reason };
    }
    const podPhase = pod.status?.phase;
    const terminating = Boolean(pod.metadata?.deletionTimestamp);
    if (podPhase !== "Running" || terminating) {
      return {
        resumable: false,
        reason: `Pod ${podName} is ${terminating ? "terminating" : podPhase ?? "in an unknown phase"}`,
      };
    }
    return { resumable: true, podName, podUid: identity.ok ? identity.uid : null, phase: "Running" };
  }

  // ── Job backend ───────────────────────────────────────────────────────────
  let status;
  try {
    status = await getJobStatus(clients, input.namespace, input.name);
  } catch (err) {
    if (isKubeNotFoundError(err)) {
      return { resumable: false, reason: "Job no longer exists" };
    }
    throw err;
  }
  if (status.phase === "Succeeded" || status.phase === "Failed") {
    // Terminal Jobs cannot be re-run in place.
    return { resumable: false, reason: `Job is ${status.phase}` };
  }
  // Pending/Running Jobs are resumable: execute() waits for completion
  // itself, so a not-yet-scheduled pod (podName null) is fine here.
  const podName = await findPodForJob(clients, input.namespace, input.name);
  return {
    resumable: true,
    podName,
    podUid: null,
    phase: status.phase === "Running" ? "Running" : "Pending",
  };
}

export interface ConfirmGoneInput {
  namespace: string;
  /** Workload resource name (Sandbox CR name or Job name) == providerLeaseId. */
  name: string;
  backend: "sandbox-cr" | "job";
  /** The lease's pod, when known; checked as well as the workload. */
  podName: string | null;
  timeoutMs: number;
  pollMs?: number;
}

/**
 * Wait until the lease's workload, and its pod when known, no longer exist.
 * Both backends delete with Foreground propagation, so the API server removes
 * the Sandbox CR or Job only after its pods are gone: the workload's 404 means
 * nothing of the lease can still execute. Returns false if anything is still
 * present at the deadline (the caller then gives no termination receipt and
 * the host retries the release). Errors other than 404 propagate.
 */
export async function confirmLeaseResourcesGone(
  clients: KubeClients,
  input: ConfirmGoneInput,
): Promise<boolean> {
  const exists = async (read: () => Promise<unknown>) => {
    try {
      await read();
      return true;
    } catch (err) {
      if (isKubeNotFoundError(err)) return false;
      throw err;
    }
  };
  const deadline = Date.now() + input.timeoutMs;
  for (;;) {
    const workload = await exists(() =>
      input.backend === "sandbox-cr"
        ? getSandboxCrStatus(clients, input.namespace, input.name)
        : getJobStatus(clients, input.namespace, input.name),
    );
    const pod = !workload && input.podName
      ? await exists(() => clients.core.readNamespacedPod({ namespace: input.namespace, name: input.podName! }))
      : workload;
    if (!workload && !pod) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, input.pollMs ?? 1000));
  }
}

export interface InspectLeaseInput {
  namespace: string;
  /** Workload resource name (Sandbox CR name or Job name) == providerLeaseId. */
  name: string;
  backend: "sandbox-cr" | "job";
  /** The lease's pod, when known; checked when the workload is already gone or terminal. */
  podName: string | null;
  /**
   * UID of the pod the lease started on (sandbox-cr only). The agent-sandbox
   * controller recreates an evicted or deleted pod empty under the same name
   * while the Sandbox CR lives on, so a present CR alone does not mean the
   * lease's sandbox still exists. Absent on legacy leases: then a present CR
   * always reads as active.
   */
  podUid?: string | null;
}

type JobStatusBody = {
  status?: {
    active?: number;
    terminating?: number;
    succeeded?: number;
    failed?: number;
    conditions?: Array<{
      type?: string;
      status?: string;
    }>;
  };
};

type PodLike = {
  metadata?: {
    name?: string;
    uid?: string;
    deletionTimestamp?: unknown;
  };
  status?: {
    phase?: string;
    containerStatuses?: Array<{ state?: { running?: unknown } }>;
    initContainerStatuses?: Array<{ state?: { running?: unknown } }>;
  };
};

function isPodTerminallyStopped(pod: PodLike): boolean {
  const phase = pod.status?.phase;
  if (phase !== "Succeeded" && phase !== "Failed") return false;
  const statuses = [
    ...(pod.status?.initContainerStatuses ?? []),
    ...(pod.status?.containerStatuses ?? []),
  ];
  if (statuses.some((status) => Boolean(status.state?.running))) return false;
  return true;
}

async function listPodsForJob(
  clients: KubeClients,
  namespace: string,
  jobName: string,
): Promise<PodLike[]> {
  try {
    const result = await clients.core.listNamespacedPod({
      namespace,
      labelSelector: `job-name=${jobName}`,
    });
    const items = (result as { items?: PodLike[] } | null | undefined)?.items;
    return Array.isArray(items) ? items : [];
  } catch (err) {
    if (isKubeNotFoundError(err)) return [];
    throw err;
  }
}

async function readPodIfPresent(
  clients: KubeClients,
  namespace: string,
  podName: string,
): Promise<PodLike | null> {
  try {
    return (await clients.core.readNamespacedPod({
      namespace,
      name: podName,
    })) as PodLike | null;
  } catch (err) {
    if (isKubeNotFoundError(err)) return null;
    throw err;
  }
}

/**
 * True when the Sandbox's pod is provably no longer the lease's sandbox:
 * replaced by a pod with another UID, gone, or the original pod terminally
 * stopped. Needs the UID the lease started on; without one, nothing is
 * provable. A pod without a UID, or the original pod still running or
 * terminating, is not a loss. Non-404 API errors propagate.
 */
async function recordedSandboxPodLost(
  clients: KubeClients,
  input: InspectLeaseInput,
): Promise<boolean> {
  if (!input.podUid) return false;
  const pod = await readPodIfPresent(clients, input.namespace, input.podName ?? input.name);
  // The pod existed when its UID was recorded and pods are never renamed, so a
  // missing pod means the original is gone, even if a replacement follows.
  if (!pod) return true;
  const uid = typeof pod.metadata?.uid === "string" && pod.metadata.uid ? pod.metadata.uid : null;
  if (!uid) return false;
  if (uid !== input.podUid) return true;
  return isPodTerminallyStopped(pod);
}

/**
 * Observation of a lease's Kubernetes workload and backing pod(s).
 * Returns `"destroyed"` when both the workload and any backing pods return
 * 404 / empty (so nothing of the lease can still execute). For the Job backend,
 * returns `"stopped"` only when the Job carries an authoritative terminal
 * condition (`Complete=True` or `Failed=True`), reports `active === 0` and
 * `terminating === 0`, and backing pod inspection confirms no pod can still
 * execute. Otherwise fails closed with `"active"`. Non-404 API errors propagate.
 *
 * A Sandbox CR that outlives the lease's pod is the one exception to the
 * read-only rule. When kubelet evicts the pod, the agent-sandbox controller
 * keeps the CR and starts an empty replacement pod under the same name. The
 * lease's agent and its emptyDir workspace are gone, and the lease can never
 * resume onto the replacement (checkLeaseResumable rejects it). So when the
 * recorded pod UID proves the original pod is replaced, gone or terminally
 * stopped, this deletes the orphaned CR, which would otherwise hold a tenant
 * quota slot until its shutdownTime, and reports `"destroyed"`. A stop-only
 * cleanup then settles at once as source unavailable. Without a recorded UID,
 * or while the original pod is alive, the CR reads as `"active"`.
 */
export async function inspectLeaseResources(
  clients: KubeClients,
  input: InspectLeaseInput,
): Promise<"active" | "stopped" | "destroyed"> {
  if (input.backend === "sandbox-cr") {
    let workloadPresent = true;
    try {
      await getSandboxCrStatus(clients, input.namespace, input.name);
    } catch (err) {
      if (isKubeNotFoundError(err)) workloadPresent = false;
      else throw err;
    }
    if (workloadPresent) {
      if (!(await recordedSandboxPodLost(clients, input))) return "active";
      await ignoreNotFound(deleteSandboxCr(clients, input.namespace, input.name));
      return "destroyed";
    }
    if (input.podName) {
      const recordedPod = await readPodIfPresent(clients, input.namespace, input.podName);
      if (recordedPod) return "active";
    }
    return "destroyed";
  }

  let job: JobStatusBody | null = null;
  try {
    job = (await clients.batch.readNamespacedJobStatus({
      namespace: input.namespace,
      name: input.name,
    })) as JobStatusBody | null;
  } catch (err) {
    if (!isKubeNotFoundError(err)) throw err;
  }
  if (!job) {
    if (input.podName) {
      const recordedPod = await readPodIfPresent(clients, input.namespace, input.podName);
      if (recordedPod) return "active";
    }
    const listedPods = await listPodsForJob(clients, input.namespace, input.name);
    if (listedPods.length > 0) return "active";
    return "destroyed";
  }

  const status = job.status ?? {};
  const conditions = Array.isArray(status.conditions) ? status.conditions : [];
  const hasTerminalCondition = conditions.some(
    (c) => (c.type === "Complete" || c.type === "Failed") && c.status === "True",
  );
  const active = typeof status.active === "number" ? status.active : 0;
  const terminating = typeof status.terminating === "number" ? status.terminating : 0;
  if (!hasTerminalCondition || active !== 0 || terminating !== 0) {
    return "active";
  }

  const listedPods = await listPodsForJob(clients, input.namespace, input.name);
  if (listedPods.some((pod) => !isPodTerminallyStopped(pod))) {
    return "active";
  }

  if (
    input.podName &&
    !listedPods.some((pod) => pod.metadata?.name === input.podName)
  ) {
    const recordedPod = await readPodIfPresent(clients, input.namespace, input.podName);
    if (recordedPod && !isPodTerminallyStopped(recordedPod)) {
      return "active";
    }
  }

  return "stopped";
}

export interface DestroyLeaseInput {
  namespace: string;
  /** Workload resource name (Sandbox CR name or Job name) == providerLeaseId. */
  name: string;
  backend: "sandbox-cr" | "job";
  podName: string | null;
  secretName: string | null;
  /**
   * Grace period for the explicit pod delete. Sandbox pods set a short one so
   * a pod whose preStop hook holds it for a workspace export goes at once.
   */
  podGracePeriodSec?: number;
}

/**
 * Forcibly delete every resource acquireLease created for this lease.
 * Workload first (its deletion cascades to the pod and, via ownerReferences,
 * the per-run Secret in the normal case); then the pod and Secret explicitly
 * so a wedged controller or broken ownerRef cannot strand them. Every delete
 * treats 404 as success — destroy is idempotent.
 */
export async function destroyLeaseResources(
  clients: KubeClients,
  input: DestroyLeaseInput,
): Promise<void> {
  if (input.backend === "sandbox-cr") {
    await ignoreNotFound(deleteSandboxCr(clients, input.namespace, input.name));
  } else {
    await ignoreNotFound(deleteJob(clients, input.namespace, input.name));
  }
  if (input.podName) {
    await ignoreNotFound(
      clients.core.deleteNamespacedPod({
        namespace: input.namespace,
        name: input.podName,
        ...(input.podGracePeriodSec !== undefined ? { gracePeriodSeconds: input.podGracePeriodSec } : {}),
      }),
    );
  }
  if (input.secretName) {
    await ignoreNotFound(
      clients.core.deleteNamespacedSecret({
        namespace: input.namespace,
        name: input.secretName,
      }),
    );
  }
}
