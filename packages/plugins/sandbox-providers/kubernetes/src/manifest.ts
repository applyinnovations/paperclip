import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { DEFAULT_POD_START_TIMEOUT_SEC } from "./acquire-deadline.js";

const PLUGIN_ID = "paperclip.kubernetes-sandbox-provider";
const PLUGIN_VERSION = "0.1.0-alpha.4";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Kubernetes Sandbox (alpha)",
  description:
    "First-party alpha sandbox-provider plugin using kubernetes-sigs/agent-sandbox v1beta1. Supports multi-command exec and a bounded Sandbox lifetime. Falls back to stable batch/v1 Job mode for one-shot execution without agent-sandbox installed.",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: ["environment.drivers.register"],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  environmentDrivers: [
    {
      driverKey: "kubernetes",
      creationOperationVersion: 1,
      kind: "sandbox_provider",
      defaultAcquireTimeoutMs: DEFAULT_POD_START_TIMEOUT_SEC * 1000,
      displayName: "Kubernetes",
      description:
        "Dispatches agent runs in per-tenant Kubernetes namespaces. Default backend (sandbox-cr, alpha) uses kubernetes-sigs/agent-sandbox for multi-command exec; fallback backend (job) uses stable batch/v1 Job for clusters without agent-sandbox installed.",
      // Subscription sign-in (`claude setup-token`, `codex login --device-auth`)
      // runs on a terminal exec in the lease's Sandbox pod. sandbox-cr backend only.
      supportsLoginPty: true,
      configSchema: {
        type: "object",
        properties: {
          inCluster: {
            type: "boolean",
            description:
              "When true, the plugin uses the in-pod ServiceAccount credentials. Requires paperclip-server to be running inside the target cluster.",
          },
          kubeconfig: {
            type: "string",
            format: "secret-ref",
            description:
              "Inline kubeconfig YAML. Paste a kubeconfig or an existing Paperclip secret reference; pasted values are stored as company secrets.",
          },
          namespacePrefix: {
            type: "string",
            description: "Prefix for the per-company tenant namespace (default: paperclip-).",
          },
          companySlug: {
            type: "string",
            description: "Override the auto-derived company slug used in the tenant namespace name.",
          },
          imageRegistry: {
            type: "string",
            description: "Override the default registry for agent runtime images (default: ghcr.io/paperclipai).",
          },
          imageAllowList: {
            type: "array",
            items: { type: "string" },
            description:
              "Glob patterns of allowed `target.imageOverride` values. Empty list = no override permitted.",
          },
          imagePullSecrets: {
            type: "array",
            items: { type: "string" },
            description: "Names of pre-created Docker image pull secrets in the tenant namespace.",
          },
          egressAllowFqdns: {
            type: "array",
            items: { type: "string" },
            description:
              "Additional FQDNs to allow egress to from agent pods. Adapter-default FQDNs (e.g. api.anthropic.com) are added automatically.",
          },
          egressAllowCidrs: {
            type: "array",
            items: { type: "string" },
            description: "Additional CIDRs to allow egress to from agent pods.",
          },
          egressMode: {
            type: "string",
            enum: ["standard", "cilium", "proxy"],
            description:
              "Egress mode. `standard` is NetworkPolicy only (CIDR-only) and refuses new sandboxes when a hostname list is configured, because it can't enforce one. `cilium` uses CiliumNetworkPolicy toFQDNs. `proxy` sends sandbox HTTP(S) through the egress proxy in `egressProxy`.",
          },
          egressProxy: {
            type: "object",
            description: "Required when egressMode is `proxy`.",
            properties: {
              url: {
                type: "string",
                description: "Egress proxy URL as sandboxes reach it, e.g. http://paperclip-egress-proxy.paperclip.svc:3128. Set as HTTPS_PROXY/HTTP_PROXY.",
              },
              enforcement: {
                type: "string",
                enum: ["observe", "enforce"],
                description:
                  "`observe`: the proxy only logs hostnames; the hostname list is NOT enforced. `enforce`: the proxy denies hosts outside its allowlist.",
              },
              noProxy: {
                type: "array",
                items: { type: "string" },
                description:
                  "Extra NO_PROXY entries. localhost, 127.0.0.1, ::1, paperclip-server, paperclip-server:3100, .svc and .cluster.local are always included.",
              },
            },
            required: ["url", "enforcement"],
          },
          runtimeClassName: {
            type: "string",
            description:
              "Optional RuntimeClass for pod isolation (e.g. `kata-fc` for Firecracker-backed microVMs). Cluster must have the RuntimeClass installed.",
          },
          serviceAccountAnnotations: {
            type: "object",
            additionalProperties: { type: "string" },
            description:
              "Annotations applied to the per-tenant ServiceAccount (e.g. `eks.amazonaws.com/role-arn` for IRSA).",
          },
          jobTtlSecondsAfterFinished: {
            type: "integer",
            minimum: 0,
            description: "Seconds after a Job completes before it is garbage-collected (default: 900).",
          },
          timeoutMs: {
            type: "integer",
            minimum: 1,
            maximum: 86_400_000,
            description:
              "Optional host RPC budget in milliseconds before transport overhead. Lease acquisition defaults to the 300-second pod startup budget.",
          },
          podActivityDeadlineSec: {
            type: "integer",
            minimum: 1,
            description:
              "Sandbox backend: how long a Sandbox outlives its last activity; its shutdown time is renewed while the lease is in use. Job backend: hard ceiling on a run's wall-clock time (default: 3600).",
          },
          podTerminationGraceSec: {
            type: "integer",
            minimum: 1,
            maximum: 3600,
            description:
              "Sandbox pods: seconds a pod deleted mid-run (preemption, eviction, shutdown time) keeps its container after the run is stopped, so its workspace can be exported. Releasing the lease ends the wait early (default: 300).",
          },
          adapterType: {
            type: "string",
            description:
              "The adapter type that Jobs in this environment will run (e.g. `claude_local`, `codex_local`). Defaults to `claude_local`. Each environment is bound to one adapter; create multiple environments for different adapters.",
          },
          backend: {
            type: "string",
            enum: ["sandbox-cr", "job"],
            description:
              "sandbox-cr (default, alpha — requires kubernetes-sigs/agent-sandbox installed) | job (stable fallback — batch/v1 Job, one-shot entrypoint, no multi-command exec)",
          },
        },
        anyOf: [
          { required: ["inCluster"] },
          { required: ["kubeconfig"] },
        ],
      },
    },
  ],
};

export default manifest;
