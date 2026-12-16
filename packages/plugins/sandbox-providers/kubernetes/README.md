# @paperclipai/plugin-kubernetes (alpha)

First-party Paperclip sandbox-provider plugin for Kubernetes.

**Alpha provider:** the default backend (`sandbox-cr`) uses the `kubernetes-sigs/agent-sandbox` v1beta1 API. A stable fallback backend (`job`, using `batch/v1` Job) is available for clusters without agent-sandbox installed, but it does NOT support multi-command exec (paperclip-server's adapter-install pattern requires sandbox-cr).

## Prerequisites

### For `sandbox-cr` backend (default, recommended)

1. A Kubernetes cluster running k8s 1.27+
2. A pinned [`kubernetes-sigs/agent-sandbox`](https://github.com/kubernetes-sigs/agent-sandbox) controller serving `sandboxes.agents.x-k8s.io/v1beta1`
3. Paperclip-server running with access to the cluster (in-cluster via `inCluster: true` or external via `kubeconfig`)

### For `job` backend (stable fallback)

1. A Kubernetes cluster running k8s 1.27+
2. Paperclip-server with cluster access — no additional controllers or CRDs required

## Installation

```bash
paperclipai plugin install @paperclipai/plugin-kubernetes
```

Or, for local development:

```bash
paperclipai plugin install --local /path/to/paperclip/packages/plugins/sandbox-providers/kubernetes
```

## Backends

The plugin supports two backend modes, selected via the `backend` config field:

| Backend | Default | Stability | Multi-command exec | Requires |
|---|---|---|---|---|
| `sandbox-cr` | Yes | Alpha | Yes | `kubernetes-sigs/agent-sandbox` controller |
| `job` | No | Stable | No | Nothing beyond k8s 1.27+ |

**`sandbox-cr` (default):** Creates a `Sandbox` CR (`agents.x-k8s.io/v1beta1`) whose controller provisions a long-lived pod running `sleep infinity`. paperclip-server execs individual commands into the running pod — this is the multi-command adapter-install pattern. When you `releaseLease`, the Sandbox CR is deleted and the controller tears down the pod. The CR has an absolute `shutdownTime` with `shutdownPolicy: Delete`. When the host sends `acquireDeadlineAt`, the initial shutdown time is capped at the RPC deadline rounded up to a whole second. A failed host or lost create response therefore leaves the controller a short deadline. The provider reserves five seconds for cleanup and the reply. Once the pod is ready and identified, the provider must be able to patch the original Sandbox UID to its normal lifetime before it returns the lease. A shorter requested expiry always wins. Hosts that omit the field retain the original start-up budget and lifetime.

While the lease is in use (a command or file sync running in the pod, or the lease resumed) the plugin moves `shutdownTime` forward, so a run may last longer than `podActivityDeadlineSec`; an idle lease is reaped `podActivityDeadlineSec` after its last use. This needs `patch` on `sandboxes` in the tenant namespace; without it the renewal is logged and the Sandbox keeps its first deadline. Workspace/home/cache are ephemeral and disappear with the pod; retain important outputs through Paperclip's file sync/storage. When the pod is deleted mid-run (preemption, eviction, `shutdownTime`), a `preStop` hook stops the run and keeps the container for up to `podTerminationGraceSec`, so the host's usual post-run workspace export still runs; releasing the lease then ends the pod at once.

**`job` (stable fallback):** Creates a `batch/v1` Job. The container entrypoint runs once and exits — no multi-command exec possible. Use this when you cannot install agent-sandbox, or when you need strictly stable Kubernetes APIs. Note: paperclip-server's adapter-install pattern will not work in job mode.

### Migrating from `job` to `sandbox-cr`

1. Install the agent-sandbox controller: `kubectl apply -f https://github.com/kubernetes-sigs/agent-sandbox/releases/latest/download/sandbox.yaml`
2. Update your environment config to set `backend: "sandbox-cr"` (or remove `backend` since `sandbox-cr` is the default)
3. New leases will use the Sandbox CR backend. Existing leases created with `job` mode continue to use job semantics until they are released.

## Configuration

Create a `sandbox` environment with `driver: kubernetes`. One of these auth fields is required:

- `inCluster: true` — use the in-pod ServiceAccount credentials (when paperclip-server runs inside the same cluster).
- `kubeconfig: <YAML>` — inline kubeconfig (stored as a company secret).
- `kubeconfigSecretRef: <secret-uuid>` — reference to an existing Paperclip secret.

Common optional fields:

| Field | Default | Purpose |
|---|---|---|
| `backend` | `"sandbox-cr"` | `sandbox-cr` (alpha, requires agent-sandbox controller) or `job` (stable, one-shot entrypoint). |
| `adapterType` | `"claude_local"` | One of the supported adapter types (claude_local, codex_local, gemini_local, cursor_local, opencode_local, pi_local). Determines runtime image + env keys + egress allow-list. |
| `namespacePrefix` | `"paperclip-"` | Prefix for the per-company tenant namespace. |
| `companySlug` | derived from companyId | Override the auto-derived company slug. |
| `imageRegistry` | (none) | Override the default registry for agent runtime images. |
| `imageAllowList` | `[]` | Glob patterns of allowed `target.imageOverride` values. Empty = no override permitted. |
| `imagePullSecrets` | `[]` | Names of pre-created Docker image pull secrets in the tenant namespace. |
| `egressAllowFqdns` | `[]` | Additional FQDNs (beyond adapter defaults like `api.anthropic.com`). |
| `egressAllowCidrs` | `[]` | Additional CIDRs to allow egress to. |
| `egressMode` | `"standard"` | `standard` (NetworkPolicy + CIDRs; refuses new sandboxes when a hostname list is configured), `cilium` (CiliumNetworkPolicy + FQDN allow-list) or `proxy` (in-cluster egress proxy, see below). |
| `egressProxy` | — | Required when `egressMode` is `proxy`: `{ url, enforcement: "observe" \| "enforce", noProxy? }`. |
| `runtimeClassName` | (none) | e.g. `kata-fc` for Firecracker-backed microVMs. Cluster must have the RuntimeClass installed. |
| `serviceAccountAnnotations` | `{}` | Annotations applied to per-tenant ServiceAccount (e.g. IRSA `eks.amazonaws.com/role-arn`). |
| `jobTtlSecondsAfterFinished` | `900` | Seconds after a Job completes before garbage-collection. |
| `podActivityDeadlineSec` | `3600` | On `sandbox-cr`, how long a Sandbox outlives its last activity: the Sandbox `shutdownTime` stays this far ahead while the lease is in use. A caller's deadline (a sign-in lease) caps it and is never extended. On `job`, a hard ceiling on the run's wall-clock time. |
| `podTerminationGraceSec` | `300` | `sandbox-cr`: `terminationGracePeriodSeconds` of the Sandbox pod, the longest a pod deleted mid-run keeps its container for the workspace export. Releasing the lease ends it early. Longer values delay a preemptor's scheduling when the export is slow. |

Full JSON Schema in `src/manifest.ts`.

### Task-scoped egress grants

Keep provider-level egress defaults narrow, then grant only the destinations a task needs through its execution workspace settings:

```json
{
  "executionWorkspaceSettings": {
    "networkEgress": {
      "allowFqdns": ["github.com", "pypi.org"],
      "allowCidrs": []
    }
  }
}
```

The provider creates a workload-owned policy selected by the task run label, so the additional destinations do not become reachable from other concurrent agent pods. Cilium mode filters on resolved IPs and cannot distinguish hostnames sharing an IP. Standard NetworkPolicy mode cannot express FQDNs, so it refuses a new sandbox whose grant includes an FQDN. In `proxy` mode the scoped policy carries only CIDRs; hostnames are the egress proxy's job. Network failures that look policy-related include the grant path in stderr, and the sandbox exposes the effective policy through `PAPERCLIP_NETWORK_EGRESS_*` environment variables.

## Subscription sign-in (login PTY)

The driver advertises `supportsLoginPty`, so Paperclip's provider-generic sign-in flows can create a Claude (`claude setup-token`) or ChatGPT (`codex login --device-auth`) subscription connection in the company's own sandbox. The login runs on a terminal exec (`tty=true`) in a fresh Sandbox pod, never in the Paperclip server or plugin worker process.

- **Command:** the server sends a closed command key and a session home of the exact shape `/tmp/paperclip-adapter-login/<uuid>`, never a command string. The plugin maps the key to a fixed command and runs `["/bin/sh", "-c", "exec <command>"]`; Codex gets `CODEX_HOME=<session home>` through `env`. The session home is created with `mkdir -m 700 -p` first. The browser code reaches the command over the exec stdin channel, never a command line.
- **Lifetime:** when the server asks for a deadline (`requestedExpiresAt`, sent by the Claude flow), the Sandbox `shutdownTime` is the earlier of that deadline and `podActivityDeadlineSec`, and the lease returns it as `expiresAt`. A deadline that has already passed is refused before anything is created. The plugin also stops the command at the earliest of the open request's deadline (newer servers send one) and that expiry.
- **Backend:** `sandbox-cr` only. The `job` backend has no exec channel, attests no expiry and refuses the terminal.
- **Worker state:** the open request names only the provider lease, so the worker resolves the pod from the lease it acquired or resumed. After a worker restart an unfinished login fails closed; start it again.
- **Credential read:** Codex writes `auth.json` (mode 0600) in the session home; the server reads it back with one `node -e` exec through the normal execute path. Claude prints its token on the terminal.

### Runtime image requirements

The adapter's runtime image must provide `/bin/sh`, `mkdir`, and the CLI on the container `PATH` (the exec does not source login profiles): `claude` for `claude_local`, `codex` for `codex_local`. The Codex credential read also needs `node`. The command runs as the pod user (UID 1000) with `HOME=/home/paperclip`; `/tmp` is a writable `emptyDir`.

### Hostname enforcement and the `proxy` egress mode

Every built-in adapter has a hostname list (`allowFqdns`, e.g. `api.anthropic.com`). Kubernetes NetworkPolicy is CIDR-only and cannot enforce it, so the plugin **fails closed**: in `standard` mode, acquiring a new sandbox with a non-empty hostname list (adapter, `egressAllowFqdns` or task grant) is refused with an error that names the mode and the fix. There is no "public IPv4 on 80/443" fallback. Running sandboxes are not re-checked, and `validateConfig` still accepts the config (with a warning) so an environment is never taken offline by it.

`proxy` mode points sandboxes at an in-cluster egress proxy. The plugin sets `HTTPS_PROXY`/`HTTP_PROXY` (and lower-case forms) to `egressProxy.url`, and `NO_PROXY` and `no_proxy` to `localhost,127.0.0.1,::1,paperclip-server,paperclip-server:3100,.svc,.cluster.local` plus `egressProxy.noProxy`, so the in-pod runner, the paperclip-server callback and other cluster Services stay direct. The plugin does not run or configure the proxy, and does not change NetworkPolicy for it.

`egressProxy.enforcement` must be set explicitly:

- `observe`: the proxy only logs destination hostnames. **The hostname list is not enforced.** The plugin says so in `validateConfig` warnings, the probe summary and a log line per new sandbox.
- `enforce`: the proxy denies hostnames outside its allowlist. Enforcement also needs the cluster to deny direct public egress, which is outside this plugin.

```json
{
  "egressMode": "proxy",
  "egressProxy": { "url": "http://paperclip-egress-proxy.paperclip.svc.cluster.local:3128", "enforcement": "observe" }
}
```

When migrating a server that uses the environment bootstrap and hostname lists, deploy the new image and these settings together. Verify that the Service is reachable first. Without the mode switch, new leases will fail.

```dotenv
PAPERCLIP_K8S_EGRESS_MODE=proxy
PAPERCLIP_K8S_EGRESS_PROXY_URL=http://paperclip-egress-proxy.paperclip.svc.cluster.local:3128
PAPERCLIP_K8S_EGRESS_PROXY_ENFORCEMENT=observe
```

The server adds the hostnames from `PAPERCLIP_PUBLIC_URL` and `PAPERCLIP_RUNNER_PUBLIC_URL` to the bypass list. Optionally set `PAPERCLIP_K8S_EGRESS_PROXY_NO_PROXY` to a comma-separated list of extra internal hosts. The defaults remain in effect.

Sandboxes also get `PAPERCLIP_NETWORK_EGRESS_MODE` and, in proxy mode, `PAPERCLIP_NETWORK_EGRESS_PROXY_ENFORCEMENT`.

### Sign-in egress

The browser opens the provider's authorize page on the user's machine; the sandbox only calls the token endpoints:

| Adapter | `loginAllowFqdns` default | Also needed (already in `allowFqdns`) |
|---|---|---|
| `claude_local` | `platform.claude.com` | `api.anthropic.com` |
| `codex_local` | `auth.openai.com` | none |

In `cilium` mode these hosts are added to the run's scoped policy (below). The sandbox-provider acquire does not say whether a lease is for a login, so they apply to every lease of that adapter unless the server marks the lease `purpose: "run"`. In `standard` mode FQDNs cannot be enforced, so new sandboxes are refused (see above). In `proxy` mode sign-in hosts go through the proxy like any other host. With an adapter registry (`adapters`, replace semantics) set `loginAllowFqdns` on the entry; an entry without it allows no sign-in hosts.

Running an agent on the subscription afterwards needs the provider's runtime hosts as well (for Codex, `chatgpt.com` and `auth.openai.com` for token refresh). Add them with `egressAllowFqdns`, a task grant, or the registry entry's `allowFqdns`.

## What gets created in your cluster

For each company that runs agents (created lazily on first dispatch):

```
Namespace          paperclip-{companySlug}        (PSS: restricted enforce + audit)
ServiceAccount     paperclip-tenant-sa
Role               paperclip-tenant-role          (only get pods/log)
RoleBinding        paperclip-tenant-rb
ResourceQuota      paperclip-quota                (pods, requests/limits cpu+memory)
LimitRange         paperclip-limits               (container max/min/default/defaultRequest)
NetworkPolicy      paperclip-deny-all             (deny ingress + egress baseline)
NetworkPolicy      paperclip-egress-allow         (DNS + paperclip-server callback + user CIDRs)
                   OR CiliumNetworkPolicy paperclip-egress-fqdn if egressMode=cilium
```

For each agent run (sandbox-cr backend):

```
Sandbox CR         pc-{ulid}                       (agents.x-k8s.io/v1beta1; release or absolute shutdown deadline)
Pod                pc-{ulid}                       (managed by Sandbox controller; torn down on CR delete)
Secret             pc-{ulid}-env                   (owned by Sandbox CR; cascade-deleted)
```

For each agent run (job backend):

```
Job                pc-{ulid}                       (backoffLimit: 0, ttlSecondsAfterFinished from config)
Pod                pc-{ulid}-{podSuffix}           (owned by Job; cascade-deleted)
Secret             pc-{ulid}-env                   (owned by Job; cascade-deleted)
```

## Security baseline

Every agent pod is:

- non-root (`runAsUser: 1000`, `runAsGroup: 1000`, `runAsNonRoot: true`)
- drops ALL Linux capabilities, `allowPrivilegeEscalation: false`
- `readOnlyRootFilesystem: true` with explicit `emptyDir` mounts for `/workspace`, `/home/paperclip`, `/home/paperclip/.cache`, `/tmp`
- `seccompProfile: RuntimeDefault`
- Tini as PID 1 (reaps zombies, forwards signals)
- `fsGroupChangePolicy: OnRootMismatch` (fast PVC startup; openclaw-operator lesson)
- `automountServiceAccountToken: false` (callbacks use Paperclip credentials, not Kubernetes API credentials)

Plus per-namespace `pod-security.kubernetes.io/enforce: restricted` and a deny-all NetworkPolicy baseline with explicit egress allow-list (DNS, paperclip-server, configured FQDNs/CIDRs).

The per-run Secret carrying the bootstrap token and adapter API keys has `ownerReferences` pointing at the owning Job, so a single `kubectl delete job …` cascades cleanly to the Pod and Secret.

## Optional Kata-FC microVM isolation

For stronger isolation, install [Kata Containers](https://github.com/kata-containers/kata-containers) with the Firecracker hypervisor, then set `runtimeClassName: kata-fc` in the plugin config. Each agent pod will run inside a Firecracker microVM. Requires nested-virt-capable nodes (bare-metal or specific cloud instance types).

## Roadmap

- **Phase A (done):** `sandbox-cr` backend — multi-command exec via agent-sandbox Sandbox CRD.
- **Phase B:** Warm pool support — pre-provisioned Sandbox CRs for sub-second cold starts. The `SandboxOrchestrator` interface reserves optional `pause?`/`resume?` extension slots.
- **Phase C:** Kata-FC + snapshots — `runtimeClassName: kata-fc` with VM snapshot for fast restore.
- **Phase D:** Contribute back to agent-sandbox upstream if their Beta model diverges from our needs. The `SandboxOrchestrator` interface (`src/sandbox-orchestrator.ts`) is the clean swap point — a new implementation can be added without touching `plugin.ts` business logic.

## Lessons learned (from openclaw-operator)

This plugin adopts patterns from `openclaw-rocks/openclaw-operator`:

- Tini PID 1 (issue #471 — zombie helper processes)
- Read-only rootFS with explicit writable mounts (issue #456 — ~/.config not writable)
- Strategic merge on reconcile (issue #446 — preserve third-party annotations)
- Multi-storage-class testing (issue #448 — `local-path-provisioner` differences)
- Image version compat matrix (issue #462 — runtime deps cannot resolve after upgrade)

## Development

```bash
cd packages/plugins/sandbox-providers/kubernetes
pnpm install --ignore-workspace
pnpm test           # unit tests only (fast)
pnpm typecheck
pnpm build
```

To run the kind-cluster integration test (requires `kubectl --context kind-paperclip` and a pre-loaded alpine image; see `test/integration/end-to-end-run.test.ts`):

```bash
RUN_K8S_INTEGRATION_TESTS=1 pnpm test test/integration/end-to-end-run.test.ts
```
