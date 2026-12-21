import { z } from "zod";
import { DEFAULT_POD_START_TIMEOUT_SEC } from "./acquire-deadline.js";
import { adapterRegistrySchema } from "./adapter-registry.js";
import { KNOWN_ADAPTER_TYPES } from "./adapter-defaults.js";
import { DEFAULT_POD_TERMINATION_GRACE_SEC } from "./sandbox-prestop.js";

const cidrRegex = /^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;

export const kubernetesProviderConfigSchema = z
  .object({
    inCluster: z.boolean().default(false),
    kubeconfig: z.string().optional(),

    namespacePrefix: z.string().regex(/^[a-z0-9-]{1,32}$/).default("paperclip-"),
    companySlug: z.string().regex(/^[a-z0-9-]{1,32}$/).optional(),

    imageRegistry: z.string().url().optional(),
    imageAllowList: z.array(z.string()).default([]),
    imagePullSecrets: z.array(z.string()).default([]),

    egressAllowFqdns: z.array(z.string()).default([]),
    egressAllowCidrs: z.array(z.string().regex(cidrRegex, "Invalid CIDR")).default([]),
    /**
     * - `standard`: NetworkPolicy only (CIDR-only). Refuses new sandboxes
     *   when a hostname list is configured, because it can't enforce one.
     * - `cilium`: CiliumNetworkPolicy `toFQDNs`.
     * - `proxy`: sandboxes use the in-cluster egress proxy in `egressProxy`.
     */
    egressMode: z.enum(["cilium", "standard", "proxy"]).default("standard"),
    /**
     * Required when `egressMode` is `proxy`. `enforcement` is deliberately
     * not defaulted: the operator states whether the proxy only observes
     * (hostnames NOT enforced) or enforces its allowlist.
     */
    egressProxy: z
      .object({
        /** Proxy URL as sandboxes should see it, e.g. `http://paperclip-egress-proxy.paperclip.svc:3128`. */
        url: z
          .string()
          .url()
          .refine((v) => /^https?:\/\//.test(v), { message: "egressProxy.url must be an http:// or https:// URL" }),
        enforcement: z.enum(["observe", "enforce"]),
        /** Extra NO_PROXY entries, added to the built-in cluster-internal list. */
        noProxy: z.array(z.string().min(1)).default([]),
      })
      .optional(),

    defaultResources: z
      .object({
        requests: z.object({ cpu: z.string(), memory: z.string() }).partial().optional(),
        limits: z.object({ cpu: z.string(), memory: z.string() }).partial().optional(),
      })
      .optional(),

    runtimeClassName: z.string().optional(),
    serviceAccountAnnotations: z.record(z.string(), z.string()).default({}),

    jobTtlSecondsAfterFinished: z.number().int().nonnegative().default(900),
    podActivityDeadlineSec: z.number().int().positive().default(3600),
    /**
     * How long acquiring a Sandbox lease waits for its pod to become Ready
     * (scheduling, image pull, container start). Kept apart from command
     * timeouts so a cold start never fails the first command.
     */
    podStartTimeoutSec: z.number().int().positive().default(DEFAULT_POD_START_TIMEOUT_SEC),
    // Environment saves persist this normalized config. Retain the host's
    // explicit RPC budget even when the edit only changes another setting.
    timeoutMs: z.number().int().positive().max(86_400_000).optional(),
    /**
     * Sandbox pods: how long a pod deleted mid-run (preemption, eviction,
     * shutdownTime) keeps its container after the run is stopped, so the
     * host can export the workspace. Releasing the lease ends it early, so
     * this only bounds the wait when the export is slow or never comes.
     */
    podTerminationGraceSec: z.number().int().min(1).max(3600).default(DEFAULT_POD_TERMINATION_GRACE_SEC),

    /**
     * The adapter type that Jobs in this environment will run.
     * Each Kubernetes environment is bound to one adapter; create multiple
     * environments for different adapters.
     * Defaults to `"claude_local"`.
     */
    adapterType: z
      .string()
      .default("claude_local")
      .refine((v) => KNOWN_ADAPTER_TYPES.has(v), {
        message: "adapterType must be one of the known adapter types",
      }),

    /**
     * Optional declarative adapter registry. When present it is authoritative
     * for runtime image / envKeys / allowFqdns / probe / defaultEnv resolution
     * (replace semantics). Absent = built-in defaults.
     */
    adapters: adapterRegistrySchema.optional(),

    /**
     * The sandbox backend to use.
     *
     * - `"sandbox-cr"` (default, alpha) — uses the kubernetes-sigs/agent-sandbox
     *   Sandbox CRD (agents.x-k8s.io/v1beta1). Creates a long-lived pod that
     *   paperclip-server can exec into for multi-command adapter-install workflows.
     *   Requires the agent-sandbox controller to be installed in the cluster.
     *
     * - `"job"` — uses batch/v1 Job (stable fallback). One-shot entrypoint; does
     *   NOT support multi-command exec. Use this for clusters without agent-sandbox
     *   installed, or when you need stable (non-alpha) k8s APIs.
     */
    backend: z.enum(["sandbox-cr", "job"]).default("sandbox-cr"),
  })
  .refine(
    (cfg) => cfg.inCluster || cfg.kubeconfig,
    {
      message:
        "kubernetes provider requires one of `inCluster` or `kubeconfig`",
    },
  )
  .refine(
    (cfg) => cfg.egressMode !== "proxy" || cfg.egressProxy !== undefined,
    {
      message:
        'egressMode=proxy requires egressProxy.url and egressProxy.enforcement ("observe" or "enforce")',
      path: ["egressProxy"],
    },
  );

export type KubernetesProviderConfig = z.infer<typeof kubernetesProviderConfigSchema>;

export function parseKubernetesProviderConfig(input: unknown): KubernetesProviderConfig {
  return kubernetesProviderConfigSchema.parse(input);
}

export interface KubernetesLeaseMetadata {
  image?: string;
  namespace: string;
  /** Name of the workload resource (Job name for job backend, Sandbox CR name for sandbox-cr backend). */
  jobName: string;
  podName: string | null;
  /**
   * UID of the pod the lease started on (sandbox-cr backend). The controller
   * recreates a deleted pod under the same name; a different UID means the
   * sandbox and its workspace were lost. Null for job leases and leases
   * recorded before UIDs were.
   */
  podUid?: string | null;
  secretName: string;
  phase: "Pending" | "Running" | "Succeeded" | "Failed";
  /** Which backend provisioned this lease. */
  backend: "sandbox-cr" | "job";
  scopedNetworkPolicyName: string | null;
  scopedNetworkEgress: {
    allowFqdns: string[];
    allowCidrs: string[];
  };
  /**
   * True when this lease's backend has NO data channel for the native file-sync
   * transport. Native sync streams over a pod exec, which only the `sandbox-cr`
   * backend exposes; the `job` backend carries no exec path, so its sync hook
   * rejects immediately. The server's per-lease sync-capability gate honors this
   * opt-out so a job lease keeps the byte-identical base64 fallback instead of
   * being routed to a native hook that would only error. Absent/false ⇒ native
   * sync may be used when the worker advertises the verbs.
   */
  nativeFileSyncUnsupported?: boolean;
  /**
   * The `spec.shutdownTime` the Sandbox was created with (sandbox-cr backend).
   * Only used to name the cause when the Sandbox is already gone; the live
   * Sandbox's own value wins whenever it can be read.
   */
  shutdownTime?: string;
  /**
   * When this lease's pod is shut down (RFC 3339), for every backend. For
   * `sandbox-cr` it is the Sandbox `shutdownTime`. For `job` it is acquire time
   * plus `activeDeadlineSeconds`, which is no later than the Job's real
   * deadline. Informational only: unlike the lease `expiresAt` it is not an
   * attested expiry. The host uses it to stop the agent, and to tell it its
   * deadline, before the pod dies with the agent's work still in it (APP-859).
   */
  shutdownAt?: string;
  /**
   * True when the plugin keeps the Sandbox `shutdownTime` ahead of the lease's
   * activity (a `sandbox-cr` lease without a caller deadline). A lease with a
   * caller deadline keeps the attested `shutdownTime` it was created with.
   */
  renewShutdownTime?: boolean;
}
