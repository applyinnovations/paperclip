import { randomBytes } from "node:crypto";
import { definePlugin, type PluginContext } from "@paperclipai/plugin-sdk";
import type {
  PluginEnvironmentAcquireLeaseParams,
  PluginEnvironmentDestroyLeaseParams,
  PluginEnvironmentInspectLeaseParams,
  PluginEnvironmentLeaseObservation,
  PluginEnvironmentTerminationReceipt,
  PluginEnvironmentExecuteParams,
  PluginEnvironmentExecuteResult,
  PluginEnvironmentLease,
  PluginEnvironmentProbeParams,
  PluginEnvironmentProbeResult,
  PluginEnvironmentRealizeWorkspaceParams,
  PluginEnvironmentRealizeWorkspaceResult,
  PluginEnvironmentReleaseLeaseParams,
  PluginEnvironmentResumeLeaseParams,
  PluginEnvironmentSyncInParams,
  PluginEnvironmentSyncOutParams,
  PluginEnvironmentSyncResult,
  PluginEnvironmentValidateConfigParams,
  PluginEnvironmentValidationResult,
} from "@paperclipai/plugin-sdk";
import {
  kubernetesProviderConfigSchema,
  type KubernetesProviderConfig,
  type KubernetesLeaseMetadata,
} from "./types.js";
import { createKubeConfig, makeKubeClients } from "./kube-client.js";
import { getAdapterDefaults, buildAdapterEnv, resolveRunAdapterType } from "./adapter-defaults.js";
import { resolveImage } from "./image-allowlist.js";
import { buildJobManifest } from "./pod-spec-builder.js";
import { buildSandboxCrManifest, resolveSandboxShutdownMs } from "./sandbox-cr-builder.js";
import { creationName, destroyCreation, inspectCreation } from "./creation-recovery.js";
import { ensureTenant } from "./tenant-orchestrator.js";
import { createPerRunSecret } from "./secret-manager.js";
import { FastUploadInterceptor } from "./upload-interceptor.js";
import { jobOrchestrator, JobTimeoutError } from "./job-orchestrator.js";
import {
  patchSandboxShutdownTime,
  sandboxCrOrchestrator,
  SandboxCrTimeoutError,
} from "./sandbox-cr-orchestrator.js";
import { AcquireDeadlineError, sandboxAcquireBudget } from "./acquire-deadline.js";
import { createShutdownRenewer } from "./shutdown-renewal.js";
import { describeExecError, execInPod, execInPodStreaming, openPodPty, wrapCommandWithEnv } from "./pod-exec.js";
import { kubernetesApiUnavailableResult } from "./kubernetes-api-unavailable.js";
import { openKubernetesLoginPtySession, type LoginPodExec } from "./login-pty.js";
import { createLoginPtySessions, type LoginLeaseTarget } from "./login-pty-sessions.js";
import { performSyncIn, performSyncOut, type PodStreamExec } from "./file-sync.js";
import { checkLeaseResumable, confirmLeaseResourcesGone, destroyLeaseResources, inspectLeaseResources, isKubeNotFoundError } from "./lease-lifecycle.js";
import { isKubeApiUnavailableError, logKubeApiAvailability } from "./kube-api-availability.js";
import {
  checkPodIdentity,
  isExecWithoutExitCode,
  isFinalPodLoss,
  isSignalExit,
  LostSandboxRegistry,
  readPodUid,
  sandboxLostMessage,
  sandboxTerminatingMessage,
  type PodIdentityCheck,
} from "./pod-identity.js";
import { SANDBOX_RELEASE_GRACE_SEC } from "./sandbox-prestop.js";
import { describeGoneSandboxCause, isExecPodNotFoundError } from "./sandbox-gone.js";
import {
  appendNetworkEgressDenyHint,
  createScopedNetworkEgressPolicyOrReleaseWorkload,
  NETWORK_EGRESS_GRANT_PATH,
  parseScopedNetworkEgressGrant,
} from "./scoped-network-egress.js";
import { assessEgressPosture, buildEgressProxyEnv, EgressModeCannotEnforceError } from "./egress-mode.js";
import {
  deriveCompanySlug,
  deriveNamespaceName,
  newRunUlidDns,
  paperclipLabels,
} from "./utils.js";

// The namespace paperclip-server itself runs in. Used when building
// NetworkPolicy manifests so the tenant namespace allows inbound traffic
// from the server pod.
const PAPERCLIP_SERVER_NAMESPACE = "paperclip";

// Name of the ServiceAccount created inside each tenant namespace by ensureTenant.
const TENANT_SERVICE_ACCOUNT = "paperclip-tenant-sa";

// Resource quota defaults applied to every tenant namespace (tunable via
// config in a future iteration).
const DEFAULT_RESOURCE_QUOTA = {
  pods: "20",
  requestsCpu: "10",
  requestsMemory: "20Gi",
  limitsCpu: "20",
  limitsMemory: "40Gi",
};

function deriveTenantNamespace(config: KubernetesProviderConfig, companyId: string): string {
  // TODO: future versions could thread companyName through AcquireLeaseParams
  // to get a friendlier slug (e.g. "acme-corp") instead of the UUID-derived one.
  const slug = config.companySlug ?? deriveCompanySlug(companyId);
  return deriveNamespaceName(config.namespacePrefix, slug);
}

function generateBootstrapToken(): string {
  // TODO: tighten once the agent runtime shim (companion images PR) lands its
  // callback auth scheme; paperclip-server's callback auth is out of scope for
  // this plugin. For now this per-run random token is stored in the per-run
  // Secret and read by the runtime image entrypoint for initial registration.
  return randomBytes(32).toString("hex");
}

// One FastUploadInterceptor instance per active lease. Scoping per lease
// prevents `releaseLease` from wiping in-flight upload buffers belonging to
// other concurrent leases — a single shared singleton would do exactly that
// on `reset()`. The Map is keyed by `providerLeaseId`; entries are lazily
// created in `onEnvironmentExecute` and removed in `onEnvironmentReleaseLease`.
const uploadInterceptorsByLease = new Map<string, FastUploadInterceptor>();

function getOrCreateUploadInterceptor(leaseId: string): FastUploadInterceptor {
  let interceptor = uploadInterceptorsByLease.get(leaseId);
  if (!interceptor) {
    interceptor = new FastUploadInterceptor();
    uploadInterceptorsByLease.set(leaseId, interceptor);
  }
  return interceptor;
}

// In-memory cache of sandbox CR names we've already observed reaching the
// Ready condition during the current plugin-worker lifetime. The k8s
// sandbox-cr lifecycle means once a Sandbox pod is Running, subsequent
// execs into it don't need another readiness poll — saves one
// `getNamespacedCustomObject` round-trip per exec, which adds up across
// dozens of sequential exec calls in a typical adapter workflow.
// On worker restart this resets, which is fine: the first exec on each
// lease then re-confirms readiness from scratch.
const readySandboxesByLease = new Set<string>();

// Sandbox leases whose shutdown time follows their activity (see
// shutdown-renewal.ts). A lease with a caller deadline (a sign-in lease) is
// never renewed: its attested expiry must hold.
const shutdownRenewer = createShutdownRenewer();

function holdShutdownRenewal(input: {
  leaseId: string;
  metadata: Record<string, unknown> | undefined;
  config: ReturnType<typeof kubernetesProviderConfigSchema.parse>;
  clients: ReturnType<typeof makeKubeClients>;
  namespace: string;
  shutdownMs?: number;
}): boolean {
  if (input.metadata?.backend !== "sandbox-cr" || input.metadata?.renewShutdownTime !== true) return false;
  shutdownRenewer.hold(input.leaseId, {
    ttlMs: input.config.podActivityDeadlineSec * 1000,
    shutdownMs: input.shutdownMs,
    patchShutdownTime: (shutdownTime) =>
      patchSandboxShutdownTime(input.clients, input.namespace, input.leaseId, shutdownTime),
  });
  return true;
}

// Leases whose Sandbox pod was deleted, replaced or is terminating, observed
// during this worker's lifetime. Never exec into such a lease again: the
// controller may already have recreated an empty pod under the same name.
const lostSandboxes = new LostSandboxRegistry();

function leasePodUid(metadata: Record<string, unknown> | null | undefined): string | null {
  const uid = metadata?.podUid;
  return typeof uid === "string" && uid.length > 0 ? uid : null;
}

/**
 * Fails unless `podName` is still the pod the lease started on. Runs before
 * every pod operation, not only the first: readiness is cached per lease, but
 * the controller can replace the pod under the same name between any two
 * operations, and a successful exec into the replacement never reveals that.
 * A terminating pod still held by its preStop hook is the lease's own (the
 * post-run export reads the workspace back from it) and passes. A gone pod
 * names its cause (Sandbox expired or deleted). A lease recorded before pod
 * UIDs were has nothing to compare and passes. Kubernetes API errors
 * propagate (not a confirmed loss).
 */
async function assertLeasePodIdentity(
  clients: ReturnType<typeof makeKubeClients>,
  namespace: string,
  providerLeaseId: string,
  podName: string,
  leaseMetadata: Record<string, unknown> | null | undefined,
): Promise<void> {
  const knownLost = lostSandboxes.reason(providerLeaseId);
  if (knownLost) throw new Error(sandboxLostMessage(knownLost).trim());
  const expectedUid = leasePodUid(leaseMetadata);
  if (!expectedUid) return;
  const identity = await checkPodIdentity(clients, namespace, podName, expectedUid);
  if (identity.ok || !isFinalPodLoss(identity)) return;
  const reason = identity.kind === "gone"
    ? `${identity.reason} ${await describeGoneSandboxCause({
      clients,
      namespace,
      sandboxName: providerLeaseId,
      leaseMetadata,
    })}`
    : identity.reason;
  lostSandboxes.mark(providerLeaseId, reason);
  readySandboxesByLease.delete(providerLeaseId);
  throw new Error(sandboxLostMessage(reason).trim());
}

function forgetLeaseState(providerLeaseId: string): void {
  uploadInterceptorsByLease.delete(providerLeaseId);
  readySandboxesByLease.delete(providerLeaseId);
  lostSandboxes.forget(providerLeaseId);
  shutdownRenewer.forget(providerLeaseId);
}

// How long onEnvironmentResumeLease waits for an existing Sandbox pod to
// report Ready before declaring the lease non-resumable. Deliberately short:
// this is a liveness check on an already-provisioned pod, not a fresh
// provision — if the pod isn't (almost) up, falling back to acquireLease is
// faster and more reliable than waiting.
const RESUME_READY_TIMEOUT_MS = 30_000;
const RESUME_READY_POLL_MS = 1_000;

// The workspace remote dir is the confinement root for native file sync. It is
// recorded on the lease metadata at realizeWorkspace time (`remoteCwd`); require
// it so a sync can never run without a concrete root to confine every sandbox
// path against.
function resolveSyncRemoteDir(lease: PluginEnvironmentLease): string {
  const remoteCwd = lease.metadata?.remoteCwd;
  if (typeof remoteCwd === "string" && remoteCwd.trim().length > 0) {
    return remoteCwd.trim();
  }
  throw new Error("Kubernetes file sync requires a workspace remote dir on the lease metadata.");
}

/**
 * Resolve the running Sandbox-CR pod for a native file-sync operation and return
 * a `PodStreamExec` bound to it, exactly like `onEnvironmentExecute` resolves its exec
 * target: parse config, derive the namespace, wait for the Sandbox pod to reach
 * Ready (cached per lease), and find the pod name. The `job` backend carries no
 * file path and is out of scope — file sync is only supported on `sandbox-cr`.
 */
async function resolveSyncPodExec(
  params:
    | PluginEnvironmentSyncInParams
    | PluginEnvironmentSyncOutParams,
): Promise<{ exec: PodStreamExec; timeoutMs: number }> {
  const { lease } = params;
  if (!lease.providerLeaseId) {
    throw new Error("Kubernetes file sync requires a provider lease ID.");
  }

  const config = kubernetesProviderConfigSchema.parse(params.config);
  const namespace =
    typeof lease.metadata?.namespace === "string"
      ? lease.metadata.namespace
      : deriveTenantNamespace(config, params.companyId);

  const leaseBackend =
    typeof lease.metadata?.backend === "string"
      ? (lease.metadata.backend as "sandbox-cr" | "job")
      : config.backend;
  if (leaseBackend !== "sandbox-cr") {
    throw new Error(
      `Kubernetes file sync is only supported on the sandbox-cr backend (lease backend: ${leaseBackend}).`,
    );
  }

  const kc = createKubeConfig({
    inCluster: config.inCluster,
    kubeconfig: config.kubeconfig,
  });
  const clients = makeKubeClients(kc);
  const timeoutMs = config.podActivityDeadlineSec * 1000;

  const lostReason = lostSandboxes.reason(lease.providerLeaseId);
  if (lostReason) throw new Error(sandboxLostMessage(lostReason).trim());

  // Ensure the Sandbox pod is Ready (wait only the first time for this lease),
  // then resolve the pod name — mirrors the onEnvironmentExecute resolution.
  if (!readySandboxesByLease.has(lease.providerLeaseId)) {
    await sandboxCrOrchestrator.waitForCompletion(clients, namespace, lease.providerLeaseId, {
      timeoutMs,
      pollMs: 2000,
    });
    readySandboxesByLease.add(lease.providerLeaseId);
  }

  const podName =
    typeof lease.metadata?.podName === "string" && lease.metadata.podName
      ? lease.metadata.podName
      : await sandboxCrOrchestrator.findPod(clients, namespace, lease.providerLeaseId);
  if (!podName) {
    throw new Error("Kubernetes file sync could not resolve the Sandbox pod name.");
  }
  // A sync into (or out of) a replacement pod would move an empty workspace.
  // A terminating pod still held by its preStop hook is the lease's own: the
  // post-run export reads the workspace back from it.
  await assertLeasePodIdentity(clients, namespace, lease.providerLeaseId, podName, lease.metadata);

  // Bind the streaming exec: raw tar bytes move over stdin/stdout straight to and
  // from a host file, so neither side buffers the whole payload. The file-sync
  // module bounds the untrusted pod's stdout with its own streamed-bytes disk
  // guard and passes the stderr cap through `io`.
  const providerLeaseId = lease.providerLeaseId;
  if (!shutdownRenewer.isHeld(providerLeaseId)) {
    holdShutdownRenewal({ leaseId: providerLeaseId, metadata: lease.metadata, config, clients, namespace });
  }
  const exec: PodStreamExec = (command, io) =>
    shutdownRenewer.track(providerLeaseId, () =>
      execInPodStreaming(kc, namespace, podName, "agent", command, {
        ...io,
        timeoutMs: io.timeoutMs ?? timeoutMs,
      }),
    );
  return { exec, timeoutMs };
}

// The default working directory of a Sandbox lease: created by the agent user
// (uid 1000) inside the /workspace volume, so the agent owns its repository.
const AGENT_WORKSPACE_DIR = "/workspace/paperclip-workspace";

async function createAgentWorkspaceDir(
  config: ReturnType<typeof kubernetesProviderConfigSchema.parse>,
  companyId: string,
  lease: PluginEnvironmentRealizeWorkspaceParams["lease"],
  dir: string,
): Promise<void> {
  const namespace =
    typeof lease.metadata?.namespace === "string"
      ? lease.metadata.namespace
      : deriveTenantNamespace(config, companyId);
  const kc = createKubeConfig({ inCluster: config.inCluster, kubeconfig: config.kubeconfig });
  const clients = makeKubeClients(kc);
  const providerLeaseId = lease.providerLeaseId!;
  if (!readySandboxesByLease.has(providerLeaseId)) {
    await sandboxCrOrchestrator.waitForCompletion(clients, namespace, providerLeaseId, {
      timeoutMs: config.podStartTimeoutSec * 1000,
      pollMs: 1000,
      onApiAvailability: (event) => logKubeApiAvailability(pluginContext?.logger, undefined, namespace, providerLeaseId, event),
    });
    readySandboxesByLease.add(providerLeaseId);
  }
  const podName =
    typeof lease.metadata?.podName === "string" && lease.metadata.podName
      ? lease.metadata.podName
      : await sandboxCrOrchestrator.findPod(clients, namespace, providerLeaseId);
  if (!podName) throw new Error("Kubernetes workspace setup could not resolve the Sandbox pod name.");
  await assertLeasePodIdentity(clients, namespace, providerLeaseId, podName, lease.metadata);
  // Kubelet mounts /workspace (emptyDir) with fsGroup: 1000 (mode 02777), so a
  // plain `mkdir -p` inherits the setgid bit onto every created directory.
  // Clear g-s on the workspace root so subdirectories created inside it keep
  // ordinary 0777 modes and pass preserveSourceEntries syncOut validation.
  const result = await execInPod(
    kc,
    namespace,
    podName,
    "agent",
    ["sh", "-c", 'mkdir -p "$1" && chmod g-s "$1"', "pc-workspace-dir", dir],
    undefined,
    30_000,
  );
  if (result.exitCode !== 0) {
    throw new Error(`Kubernetes workspace setup could not create ${dir}: ${result.stderr.trim().slice(0, 500)}`);
  }
}

// How long a release or destroy waits to confirm the lease's workload and pod
// are gone. Pods get a 30 s termination grace period by default.
const TERMINATION_CONFIRM_TIMEOUT_MS = 60_000;

/**
 * The termination receipt for a released or destroyed lease: `destroyed` once
 * its workload and pod are confirmed gone. If they are still terminating at the
 * deadline there is no receipt, and the host retries the release, which then
 * confirms. A receipt must never stand for a delete request alone.
 */
/**
 * A Sandbox pod deleted mid-run is held by its preStop hook for the grace
 * period so the host can export the workspace (sandbox-prestop.ts). Once the
 * lease is released the host is done with it: delete the pod again with a
 * short grace period so it (and the node capacity a preemptor waits for) goes
 * now. Best effort; the grace period bounds the wait either way.
 */
async function endSandboxPodGracePeriod(
  clients: ReturnType<typeof makeKubeClients>,
  namespace: string,
  podName: string,
): Promise<void> {
  try {
    await clients.core.deleteNamespacedPod({
      namespace,
      name: podName,
      gracePeriodSeconds: SANDBOX_RELEASE_GRACE_SEC,
    });
  } catch {
    // 404: already gone. Anything else: the grace period still bounds it.
  }
}

async function terminationReceiptOnceGone(
  clients: ReturnType<typeof makeKubeClients>,
  input: { namespace: string; name: string; backend: "sandbox-cr" | "job"; podName: string | null },
): Promise<PluginEnvironmentTerminationReceipt | void> {
  const gone = await confirmLeaseResourcesGone(clients, {
    ...input,
    timeoutMs: TERMINATION_CONFIRM_TIMEOUT_MS,
  });
  if (gone) return { providerLeaseId: input.name, state: "destroyed" };
}

// Login pseudo-terminals (see login-pty-sessions.ts) and the context their
// output and exit notifications go through.
const loginPtySessions = createLoginPtySessions();
let pluginContext: PluginContext | null = null;

// The host gives a login PTY open 30 s. Waiting for the pod uses most of that and
// leaves room for the session-home exec and the terminal attach.
const LOGIN_PTY_READY_TIMEOUT_MS = 20_000;
const LOGIN_PTY_HOME_EXEC_TIMEOUT_MS = 5_000;

/** Waits for the lease's Sandbox pod and binds the two execs a login needs to it. */
async function resolveLoginPodExec(target: LoginLeaseTarget): Promise<LoginPodExec> {
  const kc = createKubeConfig({
    inCluster: target.config.inCluster,
    kubeconfig: target.config.kubeconfig,
  });
  const clients = makeKubeClients(kc);
  if (!readySandboxesByLease.has(target.providerLeaseId)) {
    await sandboxCrOrchestrator.waitForCompletion(clients, target.namespace, target.providerLeaseId, {
      timeoutMs: LOGIN_PTY_READY_TIMEOUT_MS,
      pollMs: 1000,
    });
    readySandboxesByLease.add(target.providerLeaseId);
  }
  const podName =
    target.podName ??
    (await sandboxCrOrchestrator.findPod(clients, target.namespace, target.providerLeaseId));
  if (!podName) {
    throw new Error("Kubernetes login PTY could not resolve the Sandbox pod name.");
  }
  return {
    run: async (argv) => {
      const result = await execInPod(
        kc, target.namespace, podName, "agent", argv, undefined, LOGIN_PTY_HOME_EXEC_TIMEOUT_MS,
        64 * 1024, 64 * 1024,
      );
      return { exitCode: result.exitCode };
    },
    openPty: (argv) => openPodPty(kc, target.namespace, podName, "agent", argv),
  };
}

/**
 * Egress status for probe output, using the environment's default adapter.
 * Never throws: a mode that can't enforce the hostname list is reported as
 * "new sandboxes are refused" rather than failing the probe.
 */
function describeEgress(config: KubernetesProviderConfig): {
  mode: KubernetesProviderConfig["egressMode"];
  enforcement: "observe" | "enforce" | null;
  hostnamesEnforced: boolean;
  provisionsNewSandboxes: boolean;
  summary: string;
} {
  const base = {
    mode: config.egressMode,
    enforcement: config.egressMode === "proxy" ? config.egressProxy?.enforcement ?? null : null,
  };
  const adapterDefaults = getAdapterDefaults(config.adapterType, config.adapters);
  try {
    const posture = assessEgressPosture(config, [...adapterDefaults.allowFqdns, ...config.egressAllowFqdns]);
    return { ...base, ...posture, provisionsNewSandboxes: true };
  } catch (err) {
    if (!(err instanceof EgressModeCannotEnforceError)) throw err;
    return { ...base, hostnamesEnforced: false, provisionsNewSandboxes: false, summary: err.message };
  }
}

const plugin = definePlugin({
  async setup(ctx) {
    pluginContext = ctx;
    ctx.logger.info("Kubernetes sandbox provider plugin ready");
  },

  async onHealth() {
    return { status: "ok", message: "Kubernetes sandbox provider plugin healthy" };
  },

  async onEnvironmentValidateConfig(
    params: PluginEnvironmentValidateConfigParams,
  ): Promise<PluginEnvironmentValidationResult> {
    const parsed = kubernetesProviderConfigSchema.safeParse(params.config);
    if (!parsed.success) {
      return {
        ok: false,
        errors: parsed.error.issues.map((i) => i.message),
      };
    }
    const warnings: string[] = [];
    const cfg = parsed.data;
    // A mode that can't enforce the hostname list is reported here, but the
    // config is still accepted: rejecting it would take the whole environment
    // (and its running sandboxes) offline. New sandboxes are refused at
    // acquire time instead.
    const egress = describeEgress(cfg);
    if (!egress.provisionsNewSandboxes || (cfg.egressMode === "proxy" && !egress.hostnamesEnforced)) {
      warnings.push(egress.summary);
    }
    return { ok: true, normalizedConfig: cfg as Record<string, unknown>, warnings: warnings.length > 0 ? warnings : undefined };
  },

  async onEnvironmentProbe(
    params: PluginEnvironmentProbeParams,
  ): Promise<PluginEnvironmentProbeResult> {
    const parsed = kubernetesProviderConfigSchema.safeParse(params.config);
    if (!parsed.success) {
      return {
        ok: false,
        summary: "Invalid Kubernetes provider configuration.",
        metadata: {
          errors: parsed.error.issues.map((i) => i.message),
        },
      };
    }
    const config = parsed.data;
    const namespace = deriveTenantNamespace(config, params.companyId);

    try {
      const kc = createKubeConfig({
        inCluster: config.inCluster,
        kubeconfig: config.kubeconfig,
      });
      const clients = makeKubeClients(kc);
      // Reachability check: list pods in the tenant namespace. If the namespace
      // doesn't exist yet this will throw a 404 which we treat as "reachable
      // but namespace not provisioned" — still a successful probe.
      try {
        await clients.core.listNamespacedPod({ namespace });
      } catch (err) {
        const code = (err as { code?: number; statusCode?: number }).code
          ?? (err as { code?: number; statusCode?: number }).statusCode;
        if (code !== 404) throw err;
        // 404 means namespace doesn't exist yet — cluster is reachable.
      }
      const egress = describeEgress(config);
      return {
        ok: true,
        summary: `Kubernetes cluster reachable. Tenant namespace: ${namespace}. ${egress.summary}`,
        metadata: { namespace, provider: "kubernetes", egress },
      };
    } catch (err) {
      return {
        ok: false,
        summary: "Kubernetes cluster probe failed.",
        metadata: {
          namespace,
          provider: "kubernetes",
          error: err instanceof Error ? err.message : String(err),
        },
      };
    }
  },

  async onEnvironmentAcquireLease(
    // `adapterType` is an optional per-run hint the server may pass once the
    // SDK lease params grow that field (companion server-integration PR). The
    // plugin works without it: absent means "use the environment's configured
    // default adapter", so it stays compatible with the current SDK.
    params: PluginEnvironmentAcquireLeaseParams & {
      adapterType?: string;
      executionWorkspaceSettings?: Record<string, unknown> | null;
      // Newer hosts say whether the lease is for a run or a login.
      purpose?: "run" | "login";
    },
  ): Promise<PluginEnvironmentLease> {
    const config = kubernetesProviderConfigSchema.parse(params.config);
    const namespace = deriveTenantNamespace(config, params.companyId);
    // Validate the caller's deadline before anything is created in the cluster.
    const shutdown = resolveSandboxShutdownMs({
      nowMs: Date.now(),
      podActivityDeadlineSec: config.podActivityDeadlineSec,
      requestedExpiresAt: params.requestedExpiresAt,
    });

    // The adapter for THIS run is the agent's adapter (params.adapterType) when
    // supplied, so one environment can serve mixed harnesses; otherwise fall back
    // to the environment's configured default adapter. getAdapterDefaults validates
    // it is a registered adapter (throws otherwise), so a curated-out adapter fails
    // the lease as before.
    const effectiveAdapterType = resolveRunAdapterType(params.adapterType, config.adapterType);

    // Fail closed before anything is created in the cluster: a hostname list
    // the active egress mode can't enforce refuses the new sandbox (APP-464
    // AC4). Running sandboxes are never re-checked.
    const scopedNetworkEgress = parseScopedNetworkEgressGrant(params.executionWorkspaceSettings);
    const adapterDefaults = getAdapterDefaults(effectiveAdapterType, config.adapters);
    // Older hosts omit purpose. Include sign-in hosts unless this is a run.
    const loginAllowFqdns = params.purpose === "run" ? [] : adapterDefaults.loginAllowFqdns ?? [];
    const egressPosture = assessEgressPosture(config, [
      ...loginAllowFqdns,
      ...adapterDefaults.allowFqdns,
      ...config.egressAllowFqdns,
      ...scopedNetworkEgress.allowFqdns,
    ]);
    if (!egressPosture.hostnamesEnforced && config.egressMode === "proxy") {
      console.warn(`[plugin-kubernetes] ${egressPosture.summary}`);
    }

    const kc = createKubeConfig({
      inCluster: config.inCluster,
      kubeconfig: config.kubeconfig,
    });
    const clients = makeKubeClients(kc);

    const jobName = params.creationOperationId === undefined ? `pc-${newRunUlidDns()}` : creationName(params.creationOperationId);

    // Ensure the tenant namespace and all its RBAC / network policy resources
    // exist before we try to create the Job.
    await ensureTenant(clients, {
      namespace,
      companyId: params.companyId,
      paperclipServerNamespace: PAPERCLIP_SERVER_NAMESPACE,
      serviceAccountAnnotations: config.serviceAccountAnnotations,
      egressMode: config.egressMode,
      egressAllowFqdns: [...adapterDefaults.allowFqdns, ...config.egressAllowFqdns],
      egressAllowCidrs: config.egressAllowCidrs,
      resourceQuota: DEFAULT_RESOURCE_QUOTA,
    });

    const secretName = `${jobName}-env`;

    const labels = paperclipLabels({
      runId: params.runId,
      agentId: params.agentId,
      companyId: params.companyId,
      adapterType: effectiveAdapterType,
    });

    if (params.creationOperationId !== undefined) labels["paperclip.io/creation-operation-id"] = params.creationOperationId;

    const image = resolveImage(
      { imageOverride: null },
      adapterDefaults,
      { imageAllowList: config.imageAllowList, imageRegistry: config.imageRegistry },
    );

    // Pick the orchestrator and build the appropriate manifest based on backend.
    const isSandboxCrBackend = config.backend === "sandbox-cr";
    const orchestrator = isSandboxCrBackend ? sandboxCrOrchestrator : jobOrchestrator;

    const budget = sandboxAcquireBudget(isSandboxCrBackend ? params.acquireDeadlineAt : undefined, shutdown.shutdownMs);
    budget.remainingMs();
    const manifest = isSandboxCrBackend
      ? buildSandboxCrManifest({
          namespace,
          sandboxName: jobName,
          adapterType: effectiveAdapterType,
          image,
          envSecretName: secretName,
          serviceAccountName: TENANT_SERVICE_ACCOUNT,
          labels,
          resources: config.defaultResources ?? {},
          runtimeClassName: config.runtimeClassName,
          imagePullSecrets: config.imagePullSecrets,
          activeDeadlineSec: config.podActivityDeadlineSec,
          shutdownTime: new Date(budget.initialShutdownMs).toISOString(),
          terminationGraceSec: config.podTerminationGraceSec,
        })
      : buildJobManifest({
          namespace,
          jobName,
          adapterType: effectiveAdapterType,
          image,
          envSecretName: secretName,
          serviceAccountName: TENANT_SERVICE_ACCOUNT,
          labels,
          resources: config.defaultResources ?? {},
          runtimeClassName: config.runtimeClassName,
          activeDeadlineSec: config.podActivityDeadlineSec,
          ttlSecondsAfterFinished: config.jobTtlSecondsAfterFinished,
          imagePullSecrets: config.imagePullSecrets,
        });

    const { uid: ownerUid } = await orchestrator.claim(clients, namespace, manifest);
    const scopedPolicyGrant = {
      allowFqdns: config.egressMode === "cilium"
        ? [...new Set([...scopedNetworkEgress.allowFqdns, ...loginAllowFqdns])]
        : scopedNetworkEgress.allowFqdns,
      allowCidrs: scopedNetworkEgress.allowCidrs,
    };
    const scopedNetworkPolicyName = await createScopedNetworkEgressPolicyOrReleaseWorkload(
      {
        clients,
        namespace,
        mode: config.egressMode,
        runId: params.runId,
        workloadName: jobName,
        ownerReference: {
          apiVersion: isSandboxCrBackend ? "agents.x-k8s.io/v1beta1" : "batch/v1",
          kind: isSandboxCrBackend ? "Sandbox" : "Job",
          name: jobName,
          uid: ownerUid,
          controller: false,
          blockOwnerDeletion: false,
        },
        grant: scopedPolicyGrant,
      },
      () => orchestrator.release(clients, namespace, jobName, ownerUid),
    );

    try {
      budget.remainingMs();
      // defaultEnv (non-secret base, e.g. the inference base URL) is layered first;
      // the process-env secrets named by envKeys override it.
      const adapterEnv = buildAdapterEnv(adapterDefaults);
      adapterEnv.PAPERCLIP_NETWORK_EGRESS_POLICY = "kubernetes-default-deny";
      adapterEnv.PAPERCLIP_NETWORK_EGRESS_GRANT_PATH = NETWORK_EGRESS_GRANT_PATH;
      adapterEnv.PAPERCLIP_NETWORK_EGRESS_ALLOW_FQDNS = scopedNetworkEgress.allowFqdns.join(",");
      adapterEnv.PAPERCLIP_NETWORK_EGRESS_ALLOW_CIDRS = scopedNetworkEgress.allowCidrs.join(",");
      adapterEnv.PAPERCLIP_NETWORK_EGRESS_MODE = config.egressMode;
      if (config.egressMode === "proxy") {
        adapterEnv.PAPERCLIP_NETWORK_EGRESS_PROXY_ENFORCEMENT = config.egressProxy!.enforcement;
      }
      Object.assign(adapterEnv, buildEgressProxyEnv(config));
      const bootstrapToken = generateBootstrapToken();

      // Secret ownerRef: for job backend, the Job owns the Secret (cascade delete).
      // For sandbox-cr backend, the Sandbox CR owns the Secret.
      // NOTE: For sandbox-cr, if the Secret outlives the Sandbox due to a cluster
      // quirk, the release() call will still clean it up via namespace GC or
      // explicit delete in a future iteration.
      await createPerRunSecret(clients, {
        namespace,
        secretName,
        runId: params.runId,
        ownerKind: isSandboxCrBackend ? "Sandbox" : "Job",
        ownerApiVersion: isSandboxCrBackend ? "agents.x-k8s.io/v1beta1" : "batch/v1",
        ownerName: jobName,
        ownerUid,
        bootstrapToken,
        adapterEnv,
      });

      if (isSandboxCrBackend) {
        const configuredMs = config.podStartTimeoutSec * 1000;
        const timeoutMs = Math.min(configuredMs, budget.remainingMs());
        try {
          await sandboxCrOrchestrator.waitForCompletion(clients, namespace, jobName, {
            timeoutMs,
            pollMs: 1000,
            onApiAvailability: (event) => logKubeApiAvailability(pluginContext?.logger, params.runId, namespace, jobName, event),
          });
        } catch (error) {
          if (error instanceof SandboxCrTimeoutError && timeoutMs < configuredMs) throw new AcquireDeadlineError();
          throw error;
        }
        budget.remainingMs();
      }

      const podName = await orchestrator.findPod(clients, namespace, jobName);
      // Pin the lease to this exact pod: the controller recreates a deleted pod
      // under the same name, and that replacement must never pass for this one.
      const podUid = isSandboxCrBackend && podName
        ? await readPodUid(clients, namespace, podName)
        : null;

      if (isSandboxCrBackend) {
        budget.remainingMs();
        if (budget.initialShutdownMs < shutdown.shutdownMs) {
          if (!podName || !podUid) throw new Error("Cannot extend a sandbox without a live pod identity");
          await patchSandboxShutdownTime(clients, namespace, jobName, new Date(shutdown.shutdownMs).toISOString(), ownerUid);
          budget.remainingMs();
        }
        readySandboxesByLease.add(jobName);
      }

      const leaseMetadata: KubernetesLeaseMetadata = {
        image,
        namespace,
        jobName,
        podName,
        podUid,
        // The deadline the Sandbox was created with, so a later "pod gone"
        // can say the Sandbox expired (sandbox-gone.ts).
        ...(isSandboxCrBackend ? { shutdownTime: new Date(shutdown.shutdownMs).toISOString() } : {}),
        secretName,
        phase: "Pending",
        backend: config.backend,
        scopedNetworkPolicyName,
        scopedNetworkEgress,
        // Native file sync streams over a pod exec; only the sandbox-cr backend
        // exposes one. Flag the job backend so the server keeps the base64 fallback
        // rather than routing its sync to a hook that would reject immediately.
        nativeFileSyncUnsupported: config.backend !== "sandbox-cr",
        shutdownAt: new Date(shutdown.shutdownMs).toISOString(),
        // A Sandbox without a caller deadline lives as long as it is in use.
        renewShutdownTime: isSandboxCrBackend && !shutdown.requested,
      };
      holdShutdownRenewal({
        leaseId: jobName,
        metadata: leaseMetadata as unknown as Record<string, unknown>,
        config,
        clients,
        namespace,
        shutdownMs: shutdown.shutdownMs,
      });

      // Only the Sandbox shutdown time is an absolute, controller-enforced
      // deadline. A Job's activeDeadlineSeconds counts from when it starts, so a
      // job lease attests no expiry and a caller with a deadline fails closed.
      const attestedExpiresAt =
        isSandboxCrBackend && shutdown.requested ? new Date(shutdown.shutdownMs).toISOString() : undefined;
      loginPtySessions.rememberLease({
        providerLeaseId: jobName,
        companyId: params.companyId,
        environmentId: params.environmentId,
        config,
        namespace,
        podName,
        backend: config.backend,
        expiresAtMs: isSandboxCrBackend ? shutdown.shutdownMs : null,
      });

      return {
        providerLeaseId: jobName,
        metadata: leaseMetadata as unknown as Record<string, unknown>,
        ...(attestedExpiresAt ? { expiresAt: attestedExpiresAt } : {}),
      };
    } catch (error) {
      forgetLeaseState(jobName);
      try {
        await orchestrator.release(clients, namespace, jobName, ownerUid);
      } catch (releaseError) {
        if (!isKubeNotFoundError(releaseError)) {
          // Preserve transient API diagnostics across the RPC boundary.
          const cause = [error, releaseError].find(isKubeApiUnavailableError) ?? error;
          throw new AggregateError([error, releaseError], "Sandbox acquisition and cleanup failed", { cause });
        }
      }
      throw error;
    }
  },

  async onEnvironmentResumeLease(
    params: PluginEnvironmentResumeLeaseParams,
  ): Promise<PluginEnvironmentLease> {
    const config = kubernetesProviderConfigSchema.parse(params.config);
    const namespace =
      typeof params.leaseMetadata?.namespace === "string"
        ? params.leaseMetadata.namespace
        : deriveTenantNamespace(config, params.companyId);
    const leaseBackend =
      typeof params.leaseMetadata?.backend === "string"
        ? (params.leaseMetadata.backend as "sandbox-cr" | "job")
        : config.backend;
    // acquireLease names the per-run Secret `${jobName}-env` and uses jobName
    // as the providerLeaseId, so the suffix fallback reconstructs it exactly.
    const secretName =
      typeof params.leaseMetadata?.secretName === "string"
        ? params.leaseMetadata.secretName
        : `${params.providerLeaseId}-env`;

    const kc = createKubeConfig({
      inCluster: config.inCluster,
      kubeconfig: config.kubeconfig,
    });
    const clients = makeKubeClients(kc);

    const check = await checkLeaseResumable(clients, {
      namespace,
      name: params.providerLeaseId,
      backend: leaseBackend,
      expectedPodUid: leasePodUid(params.leaseMetadata),
      readyTimeoutMs: RESUME_READY_TIMEOUT_MS,
      pollMs: RESUME_READY_POLL_MS,
    });

    if (!check.resumable) {
      // Kubernetes pods are NOT restartable the way Daytona sandboxes are: a
      // stopped Daytona sandbox can be started again by ID, but a k8s pod that
      // is gone or terminally failed can never be revived in place. Gone = not
      // resumable, by design. Returning providerLeaseId: null tells the server
      // the lease expired so it falls back to a fresh acquireLease.
      forgetLeaseState(params.providerLeaseId);
      return {
        providerLeaseId: null,
        metadata: { expired: true, reason: check.reason },
      };
    }

    // A resumed lease starts with clean per-lease state: drop any stale upload
    // interceptor buffers a previous run on this lease may have left behind.
    uploadInterceptorsByLease.delete(params.providerLeaseId);
    if (leaseBackend === "sandbox-cr") {
      // We just observed the Sandbox pod Ready, so the first exec on the
      // resumed lease can skip its readiness poll.
      readySandboxesByLease.add(params.providerLeaseId);
    }

    loginPtySessions.rememberLease({
      providerLeaseId: params.providerLeaseId,
      companyId: params.companyId,
      environmentId: params.environmentId,
      config,
      namespace,
      podName: check.podName,
      backend: leaseBackend,
      expiresAtMs: null,
    });

    const leaseMetadata: KubernetesLeaseMetadata = {
      namespace,
      ...(typeof params.leaseMetadata?.image === "string" ? { image: params.leaseMetadata.image } : {}),
      jobName: params.providerLeaseId,
      podName: check.podName,
      // Keep the recorded UID; a legacy lease adopts the UID just verified.
      podUid: leasePodUid(params.leaseMetadata) ?? check.podUid,
      secretName,
      phase: check.phase,
      backend: leaseBackend,
      scopedNetworkPolicyName:
        typeof params.leaseMetadata?.scopedNetworkPolicyName === "string"
          ? params.leaseMetadata.scopedNetworkPolicyName
          : null,
      scopedNetworkEgress: parseScopedNetworkEgressGrant({
        networkEgress: params.leaseMetadata?.scopedNetworkEgress,
      }),
      // See acquireLease: only the sandbox-cr backend has a pod-exec channel for
      // native sync, so a resumed job lease must keep the base64 fallback.
      nativeFileSyncUnsupported: leaseBackend !== "sandbox-cr",
      // A resumed pod keeps the shutdown time it was created with.
      ...(typeof params.leaseMetadata?.shutdownAt === "string"
        ? { shutdownAt: params.leaseMetadata.shutdownAt }
        : {}),
      renewShutdownTime: leaseBackend === "sandbox-cr" && params.leaseMetadata?.renewShutdownTime === true,
    };
    // A resumed lease is in use again: give it a full deadline from now.
    if (
      holdShutdownRenewal({
        leaseId: params.providerLeaseId,
        metadata: leaseMetadata as unknown as Record<string, unknown>,
        config,
        clients,
        namespace,
      })
    ) {
      await shutdownRenewer.touch(params.providerLeaseId);
    }

    return {
      providerLeaseId: params.providerLeaseId,
      metadata: {
        ...leaseMetadata,
        resumedLease: true,
      } as unknown as Record<string, unknown>,
    };
  },

  async onEnvironmentRealizeWorkspace(
    params: PluginEnvironmentRealizeWorkspaceParams,
  ): Promise<PluginEnvironmentRealizeWorkspaceResult> {
    // Honor a caller-supplied remotePath. Otherwise a Sandbox lease works in
    // a directory the agent user creates inside the /workspace emptyDir: the
    // kubelet creates the volume root owned by root (group fsGroup), and Git
    // refuses a repository whose root another user owns ("detected dubious
    // ownership"). The run's Git launchers ignore system and global config,
    // so a safe.directory exception can't fix that; ownership does.
    const supplied = params.workspace.remotePath?.trim();
    const config = kubernetesProviderConfigSchema.parse(params.config);
    const leaseBackend =
      typeof params.lease.metadata?.backend === "string"
        ? (params.lease.metadata.backend as "sandbox-cr" | "job")
        : config.backend;
    const cwd = supplied || (leaseBackend === "sandbox-cr" ? AGENT_WORKSPACE_DIR : "/workspace");
    if (!supplied && leaseBackend === "sandbox-cr" && params.lease.providerLeaseId) {
      await createAgentWorkspaceDir(config, params.companyId, params.lease, cwd);
    }
    return {
      cwd,
      metadata: {
        provider: "kubernetes",
        remoteCwd: cwd,
      },
    };
  },

  async onEnvironmentReleaseLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    const config = kubernetesProviderConfigSchema.parse(params.config);
    const namespace =
      typeof params.leaseMetadata?.namespace === "string"
        ? params.leaseMetadata.namespace
        : deriveTenantNamespace(config, params.companyId);

    const kc = createKubeConfig({
      inCluster: config.inCluster,
      kubeconfig: config.kubeconfig,
    });
    const clients = makeKubeClients(kc);

    const leaseBackend =
      typeof params.leaseMetadata?.backend === "string"
        ? (params.leaseMetadata.backend as "sandbox-cr" | "job")
        : config.backend;
    const releaseOrchestrator =
      leaseBackend === "sandbox-cr" ? sandboxCrOrchestrator : jobOrchestrator;

    // Drop the FastUploadInterceptor associated with THIS lease (only).
    // Each lease has its own interceptor instance via uploadInterceptorsByLease,
    // so unrelated concurrent leases keep their in-flight buffers intact.
    forgetLeaseState(params.providerLeaseId);
    await loginPtySessions.forgetLease(params.providerLeaseId);

    try {
      await releaseOrchestrator.release(clients, namespace, params.providerLeaseId);
    } catch (err) {
      // If the resource is already gone (404), that's fine.
      const code = (err as { code?: number; statusCode?: number }).code
        ?? (err as { code?: number; statusCode?: number }).statusCode;
      if (code !== 404) throw err;
    }
    const releasedPodName = typeof params.leaseMetadata?.podName === "string" && params.leaseMetadata.podName
      ? params.leaseMetadata.podName
      : null;
    if (leaseBackend === "sandbox-cr" && releasedPodName) {
      await endSandboxPodGracePeriod(clients, namespace, releasedPodName);
    }
    return terminationReceiptOnceGone(clients, {
      namespace,
      name: params.providerLeaseId,
      backend: leaseBackend,
      podName: releasedPodName,
    });
  },

  async onEnvironmentDestroyLease(
    params: PluginEnvironmentDestroyLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    const config = kubernetesProviderConfigSchema.parse(params.config);
    if (params.leaseMetadata?.failedCreateCleanup !== undefined) {
      return destroyCreation({
        clients: makeKubeClients(createKubeConfig(config)),
        namespace: deriveTenantNamespace(config, params.companyId),
        config,
      }, params);
    }
    const namespace =
      typeof params.leaseMetadata?.namespace === "string"
        ? params.leaseMetadata.namespace
        : deriveTenantNamespace(config, params.companyId);
    const leaseBackend =
      typeof params.leaseMetadata?.backend === "string"
        ? (params.leaseMetadata.backend as "sandbox-cr" | "job")
        : config.backend;
    const secretName =
      typeof params.leaseMetadata?.secretName === "string"
        ? params.leaseMetadata.secretName
        : `${params.providerLeaseId}-env`;
    const podName =
      typeof params.leaseMetadata?.podName === "string" &&
      params.leaseMetadata.podName.length > 0
        ? params.leaseMetadata.podName
        : null;

    // Clear per-lease in-memory state up front, regardless of what the
    // cluster says — the lease is dead either way.
    forgetLeaseState(params.providerLeaseId);
    await loginPtySessions.forgetLease(params.providerLeaseId);

    const kc = createKubeConfig({
      inCluster: config.inCluster,
      kubeconfig: config.kubeconfig,
    });
    const clients = makeKubeClients(kc);

    // Forcibly delete everything acquireLease created (Sandbox CR / Job, pod,
    // per-run Secret). 404s are success — destroy must be idempotent.
    await destroyLeaseResources(clients, {
      namespace,
      name: params.providerLeaseId,
      backend: leaseBackend,
      podName,
      secretName,
      ...(leaseBackend === "sandbox-cr" ? { podGracePeriodSec: SANDBOX_RELEASE_GRACE_SEC } : {}),
    });
    return terminationReceiptOnceGone(clients, {
      namespace,
      name: params.providerLeaseId,
      backend: leaseBackend,
      podName,
    });
  },

  async onEnvironmentInspectLease(
    params: PluginEnvironmentInspectLeaseParams,
  ): Promise<PluginEnvironmentLeaseObservation> {
    const config = kubernetesProviderConfigSchema.parse(params.config);
    if (params.creationOperation !== undefined) {
      return inspectCreation({
        clients: makeKubeClients(createKubeConfig(config)),
        namespace: deriveTenantNamespace(config, params.companyId),
        config,
      }, params);
    }
    const namespace =
      typeof params.leaseMetadata?.namespace === "string"
        ? params.leaseMetadata.namespace
        : deriveTenantNamespace(config, params.companyId);
    const leaseBackend =
      typeof params.leaseMetadata?.backend === "string"
        ? (params.leaseMetadata.backend as "sandbox-cr" | "job")
        : config.backend;
    const podName =
      typeof params.leaseMetadata?.podName === "string" &&
      params.leaseMetadata.podName.length > 0
        ? params.leaseMetadata.podName
        : null;
    const kc = createKubeConfig({
      inCluster: config.inCluster,
      kubeconfig: config.kubeconfig,
    });
    const clients = makeKubeClients(kc);
    const state = await inspectLeaseResources(clients, {
      namespace,
      name: params.providerLeaseId,
      backend: leaseBackend,
      podName,
      podUid: leasePodUid(params.leaseMetadata),
    });
    return { providerLeaseId: params.providerLeaseId, state };
  },

  async onEnvironmentExecute(
    params: PluginEnvironmentExecuteParams,
  ): Promise<PluginEnvironmentExecuteResult> {
    const { lease, timeoutMs } = params;

    if (!lease.providerLeaseId) {
      return {
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: "No provider lease ID available for execution.",
      };
    }

    const config = kubernetesProviderConfigSchema.parse(params.config);
    const scopedNetworkEgress = parseScopedNetworkEgressGrant({
      networkEgress: lease.metadata?.scopedNetworkEgress,
    });
    const namespace =
      typeof lease.metadata?.namespace === "string"
        ? lease.metadata.namespace
        : deriveTenantNamespace(config, params.companyId);

    // Determine which backend this lease was created with.
    const leaseBackend =
      typeof lease.metadata?.backend === "string"
        ? (lease.metadata.backend as "sandbox-cr" | "job")
        : config.backend;

    const kc = createKubeConfig({
      inCluster: config.inCluster,
      kubeconfig: config.kubeconfig,
    });
    const clients = makeKubeClients(kc);

    const effectiveTimeoutMs =
      typeof timeoutMs === "number" && timeoutMs > 0
        ? timeoutMs
        : config.podActivityDeadlineSec * 1000;

    if (leaseBackend === "sandbox-cr") {
      // ── Sandbox-CR backend ──────────────────────────────────────────────────
      // 1. Ensure the Sandbox pod is Ready (wait only on first exec for this lease).
      // 2. Exec the command into the running pod.
      // 3. Return exec result directly (no log scraping needed).

      let podName =
        typeof lease.metadata?.podName === "string" && lease.metadata.podName
          ? lease.metadata.podName
          : null;

      // Skip the readiness poll if we've already observed this Sandbox CR
      // reaching Ready during this worker's lifetime. See readySandboxesByLease
      // declaration for rationale.
      const podAlreadyKnownReady = readySandboxesByLease.has(lease.providerLeaseId);

      // A worker that restarted mid-lease no longer holds it; pick it up again.
      if (!shutdownRenewer.isHeld(lease.providerLeaseId)) {
        holdShutdownRenewal({ leaseId: lease.providerLeaseId, metadata: lease.metadata, config, clients, namespace });
      }
      const providerLeaseId = lease.providerLeaseId;

      // The caller's timeout is a budget for the WHOLE execute call: readiness
      // wait + exec must share it, or the first exec on a fresh lease could
      // block for up to twice the requested timeout.
      const executeStartedAt = Date.now();

      const expectedPodUid = leasePodUid(lease.metadata);
      type SandboxLoss = { reason: string; final: boolean };
      // `final: false` is a terminating pod whose container the preStop hook
      // still holds: the run is over, but its workspace can still be exported.
      const sandboxLostResult = (loss: SandboxLoss, lostPodName: string | null) => ({
        exitCode: null,
        timedOut: false,
        stdout: "",
        stderr: loss.final ? sandboxLostMessage(loss.reason) : sandboxTerminatingMessage(loss.reason),
        metadata: {
          provider: "kubernetes",
          backend: "sandbox-cr",
          namespace,
          sandboxName: lease.providerLeaseId,
          podName: lostPodName,
          sandboxLost: { reason: loss.reason, workspaceExportable: !loss.final },
        },
      });
      // After an exec failed without a command exit code, or was killed by a
      // signal, find out whether the pod itself is going away. Only a confirmed
      // final loss marks the lease; an API error leaves the original result.
      const leaseId = lease.providerLeaseId;
      // A gone pod names its cause: the Sandbox expired (with its
      // shutdownTime) or was deleted.
      const lossReason = async (identity: PodIdentityCheck & { ok: false }): Promise<string> =>
        identity.kind === "gone"
          ? `${identity.reason} ${await describeGoneSandboxCause({
            clients,
            namespace,
            sandboxName: leaseId,
            leaseMetadata: lease.metadata,
          })}`
          : identity.reason;
      // `execError` is the exec failure that prompted the check: when the pod
      // read itself fails, an exec refused with HTTP 404 still proves the pod
      // is gone.
      const confirmSandboxLost = async (target: string, execError?: unknown): Promise<SandboxLoss | null> => {
        let identity: PodIdentityCheck | null = await checkPodIdentity(clients, namespace, target, expectedPodUid)
          .catch(() => null);
        if (!identity && isExecPodNotFoundError(execError)) {
          identity = { ok: false, kind: "gone", reason: `Sandbox pod ${target} no longer exists` };
        }
        if (!identity || identity.ok) return null;
        const reason = await lossReason(identity);
        const final = isFinalPodLoss(identity);
        if (final) {
          lostSandboxes.mark(leaseId, reason);
          readySandboxesByLease.delete(leaseId);
        }
        return { reason, final };
      };

      const knownLost = lostSandboxes.reason(lease.providerLeaseId);
      if (knownLost) return sandboxLostResult({ reason: knownLost, final: true }, podName);

      if (!podAlreadyKnownReady) {
        try {
          await sandboxCrOrchestrator.waitForCompletion(
            clients,
            namespace,
            lease.providerLeaseId,
            { timeoutMs: effectiveTimeoutMs, pollMs: 2000 },
          );
          readySandboxesByLease.add(lease.providerLeaseId);
        } catch (err) {
          if (err instanceof SandboxCrTimeoutError) {
            return {
              exitCode: null,
              timedOut: true,
              stdout: "",
              stderr: `Sandbox pod did not become Ready within ${effectiveTimeoutMs}ms`,
              metadata: {
                provider: "kubernetes",
                backend: "sandbox-cr",
                namespace,
                sandboxName: lease.providerLeaseId,
              },
            };
          }
          const apiUnavailable = kubernetesApiUnavailableResult(
            err,
            `Sandbox readiness check could not reach the Kubernetes API: ${describeExecError(err)}`,
            { provider: "kubernetes", backend: "sandbox-cr", namespace, sandboxName: lease.providerLeaseId },
          );
          if (apiUnavailable) return apiUnavailable;
          throw err;
        }
      }

      // Resolve pod name (may now be populated in Sandbox status).
      if (!podName) {
        try {
          podName = await sandboxCrOrchestrator.findPod(
            clients,
            namespace,
            lease.providerLeaseId,
          );
        } catch (err) {
          const apiUnavailable = kubernetesApiUnavailableResult(
            err,
            `Sandbox pod lookup could not reach the Kubernetes API: ${describeExecError(err)}`,
            { provider: "kubernetes", backend: "sandbox-cr", namespace, sandboxName: lease.providerLeaseId },
          );
          if (apiUnavailable) return apiUnavailable;
          throw err;
        }
      }

      if (!podName) {
        return {
          exitCode: 1,
          timedOut: false,
          stdout: "",
          stderr: "Sandbox pod is Ready but podName could not be resolved.",
          metadata: {
            provider: "kubernetes",
            backend: "sandbox-cr",
            namespace,
            sandboxName: lease.providerLeaseId,
          },
        };
      }

      // Before every exec, not only the first: cached readiness says nothing
      // about whether the controller has since replaced the pod under the
      // same name, and a command that succeeds in the empty replacement would
      // never trip the post-exec loss check. A terminating pod still held by
      // its preStop hook is the lease's own (workspace export). A pod read
      // that fails (API error, not a 404) propagates without marking the
      // lease lost: cached readiness cannot vouch for the pod's current
      // identity, so an unverified pod is never exec'd into.
      if (expectedPodUid) {
        const identity = await checkPodIdentity(clients, namespace, podName, expectedPodUid);
        if (!identity.ok && isFinalPodLoss(identity)) {
          const reason = await lossReason(identity);
          lostSandboxes.mark(lease.providerLeaseId, reason);
          readySandboxesByLease.delete(lease.providerLeaseId);
          return sandboxLostResult({ reason, final: true }, podName);
        }
      }

      // Build the command to exec. The adapter passes shell invocations as
      // `command: "sh", args: ["-c", "<script>"]` — must combine both, NOT
      // drop args. If only command is present (no args), wrap in a login shell.
      const command = typeof params.command === "string" ? params.command.trim() : "";
      const args = Array.isArray(params.args) ? params.args : [];

      // Fast-upload interceptor: short-circuit the chunked-shell file transfer
      // protocol (adapter-utils writeFile) so an N-chunk upload becomes 1 exec
      // instead of N+2. Falls back transparently when patterns don't match.
      // See upload-interceptor.ts.
      const shellScript =
        command === "sh" && args[0] === "-c" && typeof args[1] === "string"
          ? args[1]
          : null;
      if (shellScript) {
        const decision = getOrCreateUploadInterceptor(lease.providerLeaseId).decide(shellScript);
        if (decision.action === "ack") {
          return {
            exitCode: 0,
            timedOut: false,
            stdout: "",
            stderr: "",
            metadata: {
              provider: "kubernetes",
              backend: "sandbox-cr",
              namespace,
              sandboxName: lease.providerLeaseId,
              podName,
              fastUpload: "ack",
            },
          };
        }
        if (decision.action === "flush") {
          // Single exec: `head -c <N> | base64 -d > '<TARGET>'` with stdin =
          // base64 ASCII. `head -c` reads EXACTLY N bytes and exits, so we
          // don't depend on WebSocket-driven EOF detection on stdin (which is
          // racy against the `base64 -d` exit timing in @kubernetes/client-node
          // v0.21.0 — see pod-exec.ts). All bytes are sent through the
          // WebSocket data channel; size is unbounded by ARG_MAX.
          const base64Body = decision.flush.payload.toString("base64");
          const dir = decision.flush.targetPath.substring(
            0,
            decision.flush.targetPath.lastIndexOf("/"),
          );
          const script =
            `mkdir -p '${dir}' && ` +
            `head -c ${base64Body.length} | base64 -d > '${decision.flush.targetPath}'`;
          // The flush shares the caller's single execute budget (same contract
          // as the normal exec path below) and surfaces watchdog/WebSocket
          // failures as a timed-out result instead of an uncaught throw.
          const flushTimeoutMs = Math.max(
            5_000,
            effectiveTimeoutMs - (Date.now() - executeStartedAt),
          );
          let flushResult: { exitCode: number; stdout: string; stderr: string };
          try {
            flushResult = await shutdownRenewer.track(providerLeaseId, () =>
              execInPod(
                kc,
                namespace,
                podName,
                "agent",
                ["/bin/sh", "-c", script],
                base64Body,
                flushTimeoutMs,
              ),
            );
          } catch (err) {
            const loss = await confirmSandboxLost(podName, err);
            if (loss) return sandboxLostResult(loss, podName);
            const flushMetadata = {
              provider: "kubernetes",
              backend: "sandbox-cr",
              namespace,
              sandboxName: lease.providerLeaseId,
              podName,
              fastUpload: "flush",
            };
            const flushStderr = `fast-upload flush failed: ${describeExecError(err)}`;
            return kubernetesApiUnavailableResult(err, flushStderr, flushMetadata) ?? {
              exitCode: null,
              timedOut: true,
              stdout: "",
              stderr: flushStderr,
              metadata: flushMetadata,
            };
          }
          return {
            exitCode: flushResult.exitCode,
            timedOut: false,
            stdout: flushResult.stdout,
            stderr: flushResult.stderr,
            metadata: {
              provider: "kubernetes",
              backend: "sandbox-cr",
              namespace,
              sandboxName: lease.providerLeaseId,
              podName,
              fastUpload: "flush",
              uploadedBytes: decision.flush.payload.length,
            },
          };
        }
        // decision.action === "passthrough" — fall through to normal exec
      }

      const baseExecCommand =
        command.length > 0 && args.length > 0
          ? [command, ...args]
          : command.length > 0
            ? ["/bin/sh", "-lc", command]
            : ["/bin/sh", "-l"];

      // Apply the caller-provided run env (params.env) to the in-pod process. Without
      // this the adapter's runtime env (e.g. XDG_CONFIG_HOME pointing at the shipped
      // OpenCode config, plus helper settings like small_model/provider routing) never
      // reaches the harness, which falls back to its in-image HOME config -> wrong or
      // partial behaviour.
      // The env goes over the exec's stdin, never into its argv (see wrapCommandWithEnv).
      const execWithEnv = wrapCommandWithEnv(
        baseExecCommand,
        params.env,
        typeof params.stdin === "string" ? params.stdin : undefined,
      );

      // Remaining share of the caller's budget after the readiness wait (floor
      // of 5s so an exec attempt is still made when readiness consumed most of
      // it; the watchdog then bounds it tightly).
      const remainingTimeoutMs = Math.max(
        5_000,
        effectiveTimeoutMs - (Date.now() - executeStartedAt),
      );

      let execResult: { exitCode: number; stdout: string; stderr: string };
      try {
        // A command can run for longer than the Sandbox deadline (the agent's
        // own run is one command); keep the deadline ahead while it runs.
        execResult = await shutdownRenewer.track(providerLeaseId, () =>
          execInPod(
            kc,
            namespace,
            podName,
            "agent",
            execWithEnv.command,
            execWithEnv.stdin,
            remainingTimeoutMs,
          ),
        );
      } catch (err) {
        // The WebSocket may have dropped because the pod went away.
        const loss = await confirmSandboxLost(podName, err);
        if (loss) return sandboxLostResult(loss, podName);
        // Watchdog-fired or WebSocket-setup error. Surface as a timeout so
        // the caller can retry instead of hanging forever. A connection-level
        // failure to reach the API server (for example during a control-plane
        // upgrade) also carries the typed `kubernetes_api_unavailable` code.
        const execMetadata = {
          provider: "kubernetes",
          backend: "sandbox-cr",
          namespace,
          sandboxName: lease.providerLeaseId,
          podName,
        };
        const execStderr = appendNetworkEgressDenyHint(describeExecError(err), scopedNetworkEgress);
        return kubernetesApiUnavailableResult(err, execStderr, execMetadata) ?? {
          exitCode: null,
          timedOut: true,
          stdout: "",
          stderr: execStderr,
          metadata: execMetadata,
        };
      }

      // A command killed by a signal may be the run the preStop hook stopped
      // because the pod is being deleted (preemption, eviction, shutdownTime).
      if (isExecWithoutExitCode(execResult.stderr) || isSignalExit(execResult.exitCode)) {
        const loss = await confirmSandboxLost(podName);
        if (loss) {
          const lost = sandboxLostResult(loss, podName);
          return { ...lost, stdout: execResult.stdout, stderr: `${execResult.stderr}${lost.stderr}` };
        }
      }

      return {
        exitCode: execResult.exitCode,
        timedOut: false,
        stdout: execResult.stdout,
        stderr: appendNetworkEgressDenyHint(execResult.stderr, scopedNetworkEgress),
        metadata: {
          provider: "kubernetes",
          backend: "sandbox-cr",
          namespace,
          sandboxName: lease.providerLeaseId,
          podName,
        },
      };
    } else {
      // ── Job backend (legacy / stable fallback) ──────────────────────────────
      // The container entrypoint is baked into the Job spec (Tini + paperclip-agent-shim).
      // We do NOT re-exec command/args — instead we wait for the Job to finish
      // and collect its logs.
      //
      // params.command / params.args / params.stdin are intentionally ignored.

      let status;
      let timedOut = false;
      try {
        status = await jobOrchestrator.waitForCompletion(
          clients,
          namespace,
          lease.providerLeaseId,
          { timeoutMs: effectiveTimeoutMs, pollMs: 2000 },
        );
      } catch (err) {
        if (err instanceof JobTimeoutError) {
          timedOut = true;
          status = null;
        } else {
          throw err;
        }
      }

      // Collect logs from the pod.
      const podName =
        typeof lease.metadata?.podName === "string"
          ? lease.metadata.podName
          : await jobOrchestrator.findPod(
              clients,
              namespace,
              lease.providerLeaseId,
            );

      const stdoutChunks: string[] = [];
      const stderrChunks: string[] = [];

      if (podName) {
        await jobOrchestrator.streamLogs(
          clients,
          namespace,
          podName,
          async (stream, text) => {
            if (stream === "stdout") stdoutChunks.push(text);
            else stderrChunks.push(text);
          },
        );
      }

      return {
        exitCode: timedOut ? null : status?.phase === "Succeeded" ? 0 : 1,
        timedOut,
        stdout: stdoutChunks.join(""),
        stderr: appendNetworkEgressDenyHint(stderrChunks.join(""), scopedNetworkEgress),
        metadata: {
          provider: "kubernetes",
          backend: "job",
          namespace,
          jobName: lease.providerLeaseId,
          podName: podName ?? null,
          phase: status?.phase ?? null,
        },
      };
    }
  },

  // Opt-in native inbound transfer. Defining this hook (with onEnvironmentSyncOut)
  // makes the worker advertise `environmentSyncIn`/`environmentSyncOut`, so the
  // host runner routes workspace/asset transfers through a single pod exec per
  // operation (host tar streamed over the exec stdin → in-pod `head -c <N> | tar
  // -x` → stage-then-atomic-`mv -f`) instead of the base64-over-exec chunk loop.
  // Only the sandbox-cr backend is supported; the job backend carries no file
  // path. Providers that do not define these keep the byte-identical fallback.
  async onEnvironmentSyncIn(
    params: PluginEnvironmentSyncInParams,
  ): Promise<PluginEnvironmentSyncResult> {
    const remoteDir = resolveSyncRemoteDir(params.lease);
    const { exec, timeoutMs } = await resolveSyncPodExec(params);
    return await performSyncIn({
      exec,
      operations: params.operations,
      remoteDir,
      timeoutMs,
    });
  },

  // Opt-in native outbound transfer. See onEnvironmentSyncIn.
  async onEnvironmentSyncOut(
    params: PluginEnvironmentSyncOutParams,
  ): Promise<PluginEnvironmentSyncResult> {
    const remoteDir = resolveSyncRemoteDir(params.lease);
    const { exec, timeoutMs } = await resolveSyncPodExec(params);
    return await performSyncOut({
      exec,
      operations: params.operations,
      remoteDir,
      timeoutMs,
    });
  },

  // Login pseudo-terminal for the provider-generic sign-in flow. The fixed
  // command runs on a terminal exec in the lease's Sandbox pod, never in the
  // server or worker process. Output and exit go through `ctx.loginPty`. A lease
  // this worker did not acquire or resume, a lease of another company or
  // environment, and a job-backend lease fail closed.
  async onLoginPtyOpen(params) {
    return await loginPtySessions.open(params, {
      openSession: async (target, request) =>
        openKubernetesLoginPtySession(await resolveLoginPodExec(target), {
          loginCommandKey: request.loginCommandKey,
          sessionHome: request.sessionHome,
        }),
      output: (hostRouteId, workerSessionId, chunk) =>
        pluginContext?.loginPty.output(hostRouteId, workerSessionId, chunk),
      exit: (hostRouteId, workerSessionId, exitCode) =>
        pluginContext?.loginPty.exit(hostRouteId, workerSessionId, exitCode),
    });
  },

  async onLoginPtyInput(params) {
    loginPtySessions.input(params);
  },

  async onLoginPtyStop(params) {
    loginPtySessions.stop(params);
  },

  // Idempotent: acknowledges a route that is already closed or never opened.
  async onLoginPtyClose(params) {
    return await loginPtySessions.close(params);
  },

  async onShutdown() {
    await loginPtySessions.closeAll();
  },
});

export default plugin;
