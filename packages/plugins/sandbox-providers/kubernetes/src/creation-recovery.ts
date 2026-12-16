import { createHash } from "node:crypto";
import {
  readEnvironmentCreationCleanupError,
  type PluginEnvironmentDestroyLeaseParams,
  type PluginEnvironmentInspectLeaseParams,
  type PluginEnvironmentLeaseObservation,
  type PluginEnvironmentTerminationReceipt,
} from "@paperclipai/plugin-sdk";
import type { KubeClients } from "./kube-client.js";
import { deleteJob } from "./job-orchestrator.js";
import { isKubeNotFoundError } from "./lease-lifecycle.js";
import { deleteSandboxCr, SANDBOX_GROUP, SANDBOX_PLURAL, SANDBOX_VERSION } from "./sandbox-cr-orchestrator.js";
import type { KubernetesProviderConfig } from "./types.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export function creationName(id: string): string {
  if (typeof id !== "string" || !uuid.test(id)) throw new Error("Invalid creation operation ID");
  return "pc-" + id.replaceAll("-", "").toLowerCase();
}

type Target = {
  clients: KubeClients;
  namespace: string;
  config: KubernetesProviderConfig;
};

function ownership(target: Target, companyId: string, environmentId: string, attemptId: string, runId: string) {
  if (typeof runId !== "string" || !uuid.test(runId)) throw new Error("Invalid creation run ID");
  const { config, namespace } = target;
  return {
    providerLeaseId: creationName(attemptId), companyId, environmentId, attemptId, runId,
    accountFingerprint: createHash("sha256").update(JSON.stringify([
      "kubernetes", namespace, config.backend, config.inCluster ? "in-cluster" : config.kubeconfig,
    ])).digest("hex"),
    labels: {
      "paperclip-company-id": companyId,
      "paperclip-run-id": runId,
      "paperclip-creation-operation-id": attemptId,
    },
  };
}

// Read the exact workload even when it is pending or terminating. Pod readiness
// and phase cannot prove the absence of an interrupted creation.
async function lookup({ clients, namespace, config }: Target, owner: ReturnType<typeof ownership>) {
  const name = owner.providerLeaseId;
  let resource: { metadata?: { name?: string; uid?: string; labels?: Record<string, string> } };
  try {
    resource = config.backend === "job"
      ? await clients.batch.readNamespacedJob({ namespace, name })
      : await clients.custom.getNamespacedCustomObject({
          group: SANDBOX_GROUP, version: SANDBOX_VERSION, plural: SANDBOX_PLURAL, namespace, name,
        });
  } catch (error) {
    if (isKubeNotFoundError(error)) return null;
    throw error;
  }
  const metadata = resource.metadata;
  if (metadata?.name !== name || !metadata.uid || Object.entries(owner.labels).some(([key, value]) =>
    metadata.labels?.[key.replace("paperclip-", "paperclip.io/")] !== value)) {
    throw new Error("Kubernetes creation ownership does not match");
  }
  return metadata.uid;
}

export async function inspectCreation(
  target: Target, params: PluginEnvironmentInspectLeaseParams,
): Promise<PluginEnvironmentLeaseObservation> {
  const { id, runId } = params.creationOperation!;
  const owner = ownership(target, params.companyId, params.environmentId, id, runId);
  const uid = await lookup(target, owner);
  if (!uid) return { providerLeaseId: owner.providerLeaseId, state: "destroyed" };
  return { providerLeaseId: owner.providerLeaseId, state: "active",
    creationCleanup: { ...owner, observedProviderLeaseId: uid } };
}

export async function destroyCreation(
  target: Target, params: PluginEnvironmentDestroyLeaseParams,
): Promise<PluginEnvironmentTerminationReceipt> {
  const cleanup = readEnvironmentCreationCleanupError({ data: {
    schema: "paperclip/environment-creation-cleanup/v1", cleanup: params.leaseMetadata?.failedCreateCleanup,
  } });
  if (!cleanup?.runId || !cleanup.observedProviderLeaseId || cleanup.companyId !== params.companyId ||
      cleanup.environmentId !== params.environmentId || cleanup.providerLeaseId !== params.providerLeaseId ||
      (params.leaseMetadata?.creationOperationId !== undefined && params.leaseMetadata.creationOperationId !== cleanup.attemptId)) {
    throw new Error("Failed creation cleanup scope does not match");
  }
  const owner = ownership(target, params.companyId, params.environmentId, cleanup.attemptId, cleanup.runId);
  if (owner.providerLeaseId !== cleanup.providerLeaseId || owner.accountFingerprint !== cleanup.accountFingerprint ||
      Object.entries(owner.labels).some(([key, value]) => cleanup.labels[key] !== value)) {
    throw new Error("Failed creation cleanup identity does not match");
  }
  const uid = await lookup(target, owner);
  if (uid) {
    if (uid !== cleanup.observedProviderLeaseId) throw new Error("Kubernetes creation UID changed");
    const remove = target.config.backend === "job" ? deleteJob : deleteSandboxCr;
    try {
      await remove(target.clients, target.namespace, owner.providerLeaseId, uid);
    } catch (error) {
      if (!isKubeNotFoundError(error)) throw error;
      return { providerLeaseId: owner.providerLeaseId, state: "destroyed" };
    }
    // Foreground deletion may still be waiting for dependents. Let the host retry.
    if (await lookup(target, owner)) throw new Error("Kubernetes creation is still terminating");
  }
  return { providerLeaseId: owner.providerLeaseId, state: "destroyed" };
}
