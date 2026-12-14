import type { PluginEnvironmentSandboxNotReadyDiagnostic } from "@paperclipai/plugin-sdk";
import type { KubeClients } from "./kube-client.js";
import { isKubeNotFoundError } from "./lease-lifecycle.js";
import { SANDBOX_GROUP, SANDBOX_PLURAL, SANDBOX_VERSION } from "./sandbox-cr-orchestrator.js";

export interface SandboxConditionLike {
  type?: string;
  status?: string;
  reason?: string;
  message?: string;
}

export interface SandboxCrDiagnosticLike {
  status?: {
    podName?: string;
    phase?: string;
    conditions?: SandboxConditionLike[];
  };
}

export interface ContainerStatusLike {
  name?: string;
  state?: {
    waiting?: {
      reason?: string;
      message?: string;
    };
  };
}

export interface PodConditionLike {
  type?: string;
  status?: string;
  reason?: string;
  message?: string;
}

export interface PodDiagnosticLike {
  metadata?: {
    name?: string;
  };
  status?: {
    phase?: string;
    initContainerStatuses?: ContainerStatusLike[];
    containerStatuses?: ContainerStatusLike[];
    conditions?: PodConditionLike[];
  };
}

export interface KubeEventLike {
  reason?: string;
  message?: string;
  type?: string;
  lastTimestamp?: string | Date;
  eventTime?: string | Date;
  firstTimestamp?: string | Date;
  involvedObject?: {
    name?: string;
    kind?: string;
  };
}

const MAX_DETAIL_CHARS = 200;

const IMAGE_PULL_REASONS = new Set(["ImagePullBackOff", "ErrImagePull"]);
const FAILED_CREATE_REASON_PATTERN = /^(?:FailedCreate|SandboxPodCreateFailed|PodCreationFailed|AdmissionDenied)$/i;

function cleanDetail(value: string | undefined | null): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_DETAIL_CHARS
    ? `${cleaned.slice(0, MAX_DETAIL_CHARS - 1).trimEnd()}…`
    : cleaned;
}

function formatContainerReason(name: string | undefined, reason: string): string {
  const container = cleanDetail(name);
  return container ? `${container} ${reason}` : reason;
}

function formatConditionDetail(condition: { reason?: string; message?: string } | undefined): string | undefined {
  if (!condition) return undefined;
  const reason = cleanDetail(condition.reason);
  const message = cleanDetail(condition.message);
  if (reason && message) {
    return message.toLowerCase().startsWith(reason.toLowerCase()) ? message : cleanDetail(`${reason}: ${message}`);
  }
  return message ?? reason;
}

function isFailedCreateReason(reason: string | undefined): boolean {
  return typeof reason === "string" && FAILED_CREATE_REASON_PATTERN.test(reason.trim());
}

function eventTimestampMs(event: KubeEventLike): number {
  const raw = event.lastTimestamp ?? event.eventTime ?? event.firstTimestamp;
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.getTime() : 0;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/**
 * Classify why a Sandbox did not reach Ready before its start-up timeout from
 * structured Kubernetes status objects (Sandbox CR conditions, pod container
 * and scheduling conditions, and Sandbox events).
 */
export function classifySandboxNotReady(input: {
  cr?: SandboxCrDiagnosticLike | null;
  pod?: PodDiagnosticLike | null;
  events?: readonly KubeEventLike[] | null;
}): PluginEnvironmentSandboxNotReadyDiagnostic {
  const containerStatuses = [
    ...(input.pod?.status?.initContainerStatuses ?? []),
    ...(input.pod?.status?.containerStatuses ?? []),
  ];

  // 1. Container crash loops (init containers first, then main containers).
  for (const container of containerStatuses) {
    const waitingReason = container.state?.waiting?.reason?.trim();
    if (waitingReason === "CrashLoopBackOff") {
      return {
        reason: "crash_loop",
        detail: formatContainerReason(container.name, waitingReason),
      };
    }
  }

  // 2. Image pull failures.
  for (const container of containerStatuses) {
    const waitingReason = container.state?.waiting?.reason?.trim();
    if (waitingReason && IMAGE_PULL_REASONS.has(waitingReason)) {
      return {
        reason: "image_pull",
        detail: formatContainerReason(container.name, waitingReason),
      };
    }
  }

  // 3. Unschedulable pod.
  const podConditions = input.pod?.status?.conditions ?? [];
  const unschedulable = podConditions.find(
    (condition) =>
      condition.type === "PodScheduled" &&
      condition.status === "False" &&
      condition.reason === "Unschedulable",
  );
  if (unschedulable) {
    return {
      reason: "unschedulable",
      detail: cleanDetail(unschedulable.message) ?? "Unschedulable",
    };
  }

  const crConditions = input.cr?.status?.conditions ?? [];
  const failedCond = crConditions.find((condition) => condition.type === "Failed" && condition.status === "True");
  const readyCond = crConditions.find((condition) => condition.type === "Ready");

  // 4. Admission refusal: no pod exists and the Sandbox CR or its events
  // report a FailedCreate / SandboxPodCreateFailed condition or event.
  if (!input.pod) {
    const createFailureCond = [failedCond, readyCond].find(
      (condition) =>
        condition &&
        ((condition.type === "Failed" && condition.status === "True") ||
          (condition.type === "Ready" && condition.status === "False")) &&
        isFailedCreateReason(condition.reason),
    );
    if (createFailureCond) {
      const detail = cleanDetail(createFailureCond.message) ?? cleanDetail(createFailureCond.reason);
      return {
        reason: "admission_denied",
        ...(detail ? { detail } : {}),
      };
    }

    const events = [...(input.events ?? [])];
    events.sort((a, b) => eventTimestampMs(b) - eventTimestampMs(a));
    const createFailureEvent = events.find((event) => isFailedCreateReason(event.reason));
    if (createFailureEvent) {
      const detail = cleanDetail(createFailureEvent.message) ?? cleanDetail(createFailureEvent.reason);
      return {
        reason: "admission_denied",
        ...(detail ? { detail } : {}),
      };
    }
  }

  // 5. Fallback: generic not_ready with the most informative structured detail.
  const waitingContainer = containerStatuses.find((container) => Boolean(container.state?.waiting?.reason?.trim()));
  const podNotReadyCond = podConditions.find((condition) => condition.type === "Ready" && condition.status === "False");
  const detail =
    formatConditionDetail(failedCond) ??
    (readyCond && readyCond.status !== "True" ? formatConditionDetail(readyCond) : undefined) ??
    (waitingContainer?.state?.waiting?.reason
      ? formatContainerReason(waitingContainer.name, waitingContainer.state.waiting.reason.trim())
      : undefined) ??
    formatConditionDetail(podNotReadyCond);

  return {
    reason: "not_ready",
    ...(detail ? { detail } : {}),
  };
}

/**
 * Best-effort read of the Sandbox CR, its backing pod (if any), and Sandbox
 * events (when no pod exists) before releasing a timed-out Sandbox. Never
 * throws so cleanup always runs.
 */
export async function diagnoseSandboxNotReady(
  clients: KubeClients,
  namespace: string,
  sandboxName: string,
): Promise<{ diagnostic: PluginEnvironmentSandboxNotReadyDiagnostic; podName: string | null }> {
  let cr: SandboxCrDiagnosticLike | null = null;
  try {
    if (typeof clients.custom?.getNamespacedCustomObject === "function") {
      cr = (await clients.custom.getNamespacedCustomObject({
        group: SANDBOX_GROUP,
        version: SANDBOX_VERSION,
        namespace,
        plural: SANDBOX_PLURAL,
        name: sandboxName,
      })) as SandboxCrDiagnosticLike | null;
    }
  } catch {
    // Best-effort diagnostic read.
  }

  const crPodName =
    typeof cr?.status?.podName === "string" && cr.status.podName.trim().length > 0
      ? cr.status.podName.trim()
      : null;

  let pod: PodDiagnosticLike | null = null;
  const candidatePodName = crPodName ?? sandboxName;
  try {
    if (typeof clients.core?.readNamespacedPod === "function") {
      pod = (await clients.core.readNamespacedPod({
        namespace,
        name: candidatePodName,
      })) as PodDiagnosticLike | null;
    }
  } catch (err) {
    if (!isKubeNotFoundError(err)) {
      // Best-effort diagnostic read.
    }
  }

  if (!pod && !crPodName) {
    try {
      if (typeof clients.core?.listNamespacedPod === "function") {
        const listed = (await clients.core.listNamespacedPod({
          namespace,
          labelSelector: `agents.x-k8s.io/sandbox-name=${sandboxName}`,
        })) as { items?: PodDiagnosticLike[] } | null;
        if (Array.isArray(listed?.items) && listed.items.length > 0) {
          pod = listed.items[0] ?? null;
        }
      }
    } catch {
      // Best-effort diagnostic read.
    }
  }

  let events: KubeEventLike[] = [];
  if (!pod) {
    try {
      if (typeof clients.core?.listNamespacedEvent === "function") {
        const listed = (await clients.core.listNamespacedEvent({
          namespace,
          fieldSelector: `involvedObject.name=${sandboxName}`,
        })) as { items?: KubeEventLike[] } | null;
        if (Array.isArray(listed?.items)) {
          events = listed.items.filter(
            (event) => !event.involvedObject?.name || event.involvedObject.name === sandboxName,
          );
        }
      }
    } catch {
      // Best-effort diagnostic read (e.g. if RBAC does not allow listing events).
    }
  }

  return {
    diagnostic: classifySandboxNotReady({ cr, pod, events }),
    podName: pod?.metadata?.name ?? crPodName ?? null,
  };
}
