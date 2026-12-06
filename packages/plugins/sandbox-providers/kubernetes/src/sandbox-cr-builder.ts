/**
 * Builds a kubernetes-sigs/agent-sandbox Sandbox CR manifest.
 *
 * The Sandbox CR creates a long-lived pod (sleep infinity entrypoint) into
 * which paperclip-server can exec arbitrary commands. This solves the
 * architectural mismatch with the batch/v1 Job backend, which only supports
 * a single one-shot entrypoint — not the multi-command adapter-install pattern
 * used by paperclip-server.
 *
 * Security baseline is identical to buildJobManifest (pod-spec-builder.ts):
 * non-root, drop ALL caps, read-only rootFS, Tini PID 1, seccomp
 * RuntimeDefault, fsGroupChangePolicy OnRootMismatch, automountSAToken=false.
 *
 * Lease release explicitly deletes the Sandbox; the native shutdown deadline
 * also bounds its lifetime if the Paperclip server cannot release it.
 */

import {
  DEFAULT_POD_TERMINATION_GRACE_SEC,
  SANDBOX_KEEPER_COMMAND,
  SANDBOX_PRESTOP_SCRIPT,
} from "./sandbox-prestop.js";

export interface BuildSandboxCrManifestInput {
  namespace: string;
  sandboxName: string;
  adapterType: string;
  image: string;
  envSecretName: string;
  serviceAccountName: string;
  labels: Record<string, string>;
  resources: {
    requests?: { cpu?: string; memory?: string };
    limits?: { cpu?: string; memory?: string };
  };
  runtimeClassName?: string;
  imagePullSecrets?: string[];
  activeDeadlineSec?: number;
  /**
   * Absolute shutdown time (RFC 3339). When set it overrides the
   * `activeDeadlineSec`-relative default, so a caller with its own deadline
   * (a login lease) can bound the Sandbox at or before it and attest that time.
   */
  shutdownTime?: string;
  /**
   * `terminationGracePeriodSeconds`: how long a deleted pod's preStop hook may
   * hold the container so the host can export its workspace. Releasing the
   * lease ends it early.
   */
  terminationGraceSec?: number;
  /**
   * Adds the `browser` sidecar container (APP-1574, RFC §4.1). Only set for
   * agents with `runtimeCapabilities.browser`; without it the pod spec is
   * exactly the one built before the sidecar existed.
   */
  browserSidecar?: BrowserSidecarInput;
}

export interface BrowserSidecarInput {
  /** The `paperclip-browser-sidecar` image, already checked against the allowlist. */
  image: string;
  /** The run id, passed to the sidecar only as a log label. */
  runId: string;
  /** Mount a 512Mi Memory emptyDir at `/dev/shm` for Chromium. */
  devShm: boolean;
}

/** The sidecar's container name. Commands never exec into it. */
export const BROWSER_SIDECAR_CONTAINER = "browser";
/** The sidecar's UID/GID: different from the agent's 1000. */
export const BROWSER_SIDECAR_UID = 1001;
/** The shared emptyDir the sidecar writes its endpoint to; read-only in the agent. */
export const BROWSER_RUN_DIR = "/run/paperclip-browser";
/** The file inside BROWSER_RUN_DIR that holds the sidecar's `ws://` endpoint. */
export const BROWSER_WS_ENDPOINT_FILE = `${BROWSER_RUN_DIR}/ws-endpoint`;
/**
 * The only environment variables the sidecar receives. Nothing comes from the
 * agent's environment or the run's secret.
 */
export const BROWSER_SIDECAR_ENV_ALLOWLIST = [
  "PAPERCLIP_BROWSER_RUN_DIR",
  "PAPERCLIP_BROWSER_WS_ENDPOINT_FILE",
  "PAPERCLIP_BROWSER_DEV_SHM",
  "PAPERCLIP_BROWSER_LOG_RUN_ID",
] as const;

function buildBrowserSidecarContainer(input: BrowserSidecarInput): Record<string, unknown> {
  const env: Array<{ name: (typeof BROWSER_SIDECAR_ENV_ALLOWLIST)[number]; value: string }> = [
    { name: "PAPERCLIP_BROWSER_RUN_DIR", value: BROWSER_RUN_DIR },
    { name: "PAPERCLIP_BROWSER_WS_ENDPOINT_FILE", value: BROWSER_WS_ENDPOINT_FILE },
    // Without /dev/shm, Chromium must run with --disable-dev-shm-usage.
    { name: "PAPERCLIP_BROWSER_DEV_SHM", value: input.devShm ? "1" : "0" },
    // A log label only; the sidecar holds no run credentials.
    { name: "PAPERCLIP_BROWSER_LOG_RUN_ID", value: input.runId },
  ];
  return {
    name: BROWSER_SIDECAR_CONTAINER,
    image: input.image,
    imagePullPolicy: "IfNotPresent",
    // The image entrypoint (tini + supervisor) runs as is.
    env,
    securityContext: {
      runAsNonRoot: true,
      runAsUser: BROWSER_SIDECAR_UID,
      runAsGroup: BROWSER_SIDECAR_UID,
      readOnlyRootFilesystem: true,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
      seccompProfile: { type: "RuntimeDefault" },
    },
    resources: {
      requests: { cpu: "100m", memory: "256Mi" },
      limits: { cpu: "2", memory: "3Gi" },
    },
    // No /workspace, ~/.cache, home, run secret, bridge queue or SA token.
    volumeMounts: [
      { name: "browser-tmp", mountPath: "/tmp" },
      { name: "browser-run", mountPath: BROWSER_RUN_DIR },
      ...(input.devShm ? [{ name: "browser-shm", mountPath: "/dev/shm" }] : []),
    ],
  };
}

function browserSidecarVolumes(input: BrowserSidecarInput): Array<Record<string, unknown>> {
  return [
    // Profiles, downloads (capped at 100 MB by the supervisor) and crash dumps.
    { name: "browser-tmp", emptyDir: { sizeLimit: "1Gi" } },
    // Holds only the endpoint file and a status file.
    { name: "browser-run", emptyDir: { sizeLimit: "1Mi" } },
    ...(input.devShm ? [{ name: "browser-shm", emptyDir: { medium: "Memory", sizeLimit: "512Mi" } }] : []),
  ];
}

/**
 * The Sandbox shutdown time for a new lease: the configured lifetime, cut to the
 * caller's deadline when it is earlier. Rounded down to whole seconds, because
 * the API server stores the time at second precision; the attested expiry is
 * then exactly what the controller enforces, never later.
 */
export function resolveSandboxShutdownMs(input: {
  nowMs: number;
  podActivityDeadlineSec: number;
  requestedExpiresAt?: string | null;
}): { shutdownMs: number; requested: boolean } {
  const defaultMs = input.nowMs + input.podActivityDeadlineSec * 1000;
  const requestedMs = input.requestedExpiresAt ? Date.parse(input.requestedExpiresAt) : Number.NaN;
  const requested = Number.isFinite(requestedMs);
  if (requested && requestedMs <= input.nowMs) {
    throw new Error("Kubernetes lease: the requested expiry has already passed.");
  }
  const shutdownMs = requested ? Math.min(defaultMs, requestedMs) : defaultMs;
  return { shutdownMs: Math.floor(shutdownMs / 1000) * 1000, requested };
}

export function buildSandboxCrManifest(
  input: BuildSandboxCrManifestInput,
): Record<string, unknown> {
  const podLabels: Record<string, string> = {
    ...input.labels,
    "paperclip.io/role": "agent",
  };
  const browser = input.browserSidecar;
  return {
    apiVersion: "agents.x-k8s.io/v1beta1",
    kind: "Sandbox",
    metadata: {
      name: input.sandboxName,
      namespace: input.namespace,
      labels: { ...input.labels },
      // The lease lifecycle owns deletion; its absolute deadline also reaps orphans.
    },
    spec: {
      // The controller reaps an orphan even if Paperclip cannot release it.
      shutdownTime:
        input.shutdownTime ??
        new Date(Date.now() + (input.activeDeadlineSec ?? 3600) * 1000).toISOString(),
      shutdownPolicy: "Delete",
      podTemplate: {
        metadata: {
          labels: podLabels,
        },
        spec: {
          serviceAccountName: input.serviceAccountName,
          // Agent containers call back to paperclip-server via HTTPS egress;
          // they never call the Kubernetes API, so mounting an SA token is
          // unnecessary attack surface.
          automountServiceAccountToken: false,
          // Sandbox controller requires restartPolicy: Always so the pod
          // stays running between exec calls.
          restartPolicy: "Always",
          // A pod deleted mid-run keeps its container for this long, so the
          // host can export the workspace (see the preStop hook below).
          terminationGracePeriodSeconds:
            input.terminationGraceSec ?? DEFAULT_POD_TERMINATION_GRACE_SEC,
          ...(input.runtimeClassName
            ? { runtimeClassName: input.runtimeClassName }
            : {}),
          ...(input.imagePullSecrets && input.imagePullSecrets.length > 0
            ? {
                imagePullSecrets: input.imagePullSecrets.map((name) => ({
                  name,
                })),
              }
            : {}),
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 1000,
            runAsGroup: 1000,
            fsGroup: 1000,
            fsGroupChangePolicy: "OnRootMismatch",
            seccompProfile: { type: "RuntimeDefault" },
          },
          ...(browser
            ? {
                // The sidecar must not see the agent's processes (and their
                // /proc/<pid>/environ). False is the default; set it explicitly.
                shareProcessNamespace: false,
                // Keep Service env vars out of the sidecar's fixed environment.
                enableServiceLinks: false,
              }
            : {}),
          containers: [
            {
              name: "agent",
              image: input.image,
              imagePullPolicy: "IfNotPresent",
              // sleep infinity keeps the pod running; paperclip-server execs
              // commands into it via Kubernetes exec API. Tini as PID 1 for
              // proper signal forwarding and zombie reaping. `exec` makes the
              // keeper one process on every shell: dash on Ubuntu 22.04 would
              // otherwise keep the shell and fork sleep, a layout the preStop
              // hook must then tell apart from a run (sandbox-prestop.ts).
              command: [
                "/usr/bin/tini",
                "--",
                "/bin/sh",
                "-c",
                SANDBOX_KEEPER_COMMAND,
              ],
              // HOME must point at a writable mount; the image's default
               // HOME=/home/node is inside the readOnly root filesystem.
               // Claude (and most agent runtimes) silently exit with code 0
               // and no output when HOME is unwritable, so set this explicitly.
              env: [
                { name: "HOME", value: "/home/paperclip" },
                ...(browser
                  ? [{ name: "PAPERCLIP_BROWSER_WS_ENDPOINT", value: BROWSER_WS_ENDPOINT_FILE }]
                  : []),
              ],
              envFrom: [{ secretRef: { name: input.envSecretName } }],
              // Preemption, eviction and shutdownTime delete the pod mid-run.
              // Stop the run and keep the container until the host has
              // exported the workspace (sandbox-prestop.ts).
              lifecycle: {
                preStop: {
                  exec: { command: ["/bin/sh", "-c", SANDBOX_PRESTOP_SCRIPT] },
                },
              },
              securityContext: {
                runAsNonRoot: true,
                runAsUser: 1000,
                runAsGroup: 1000,
                readOnlyRootFilesystem: true,
                allowPrivilegeEscalation: false,
                capabilities: { drop: ["ALL"] },
              },
              resources: {
                requests: input.resources.requests ?? {
                  cpu: "250m",
                  memory: "512Mi",
                },
                limits: input.resources.limits ?? {
                  cpu: "2",
                  memory: "4Gi",
                },
              },
              volumeMounts: [
                { name: "workspace", mountPath: "/workspace" },
                { name: "home", mountPath: "/home/paperclip" },
                { name: "cache", mountPath: "/home/paperclip/.cache" },
                { name: "tmp", mountPath: "/tmp" },
                ...(browser
                  ? [{ name: "browser-run", mountPath: BROWSER_RUN_DIR, readOnly: true }]
                  : []),
              ],
            },
            ...(browser ? [buildBrowserSidecarContainer(browser)] : []),
          ],
          volumes: [
            { name: "workspace", emptyDir: { sizeLimit: "8Gi" } },
            { name: "home", emptyDir: { sizeLimit: "1Gi" } },
            { name: "cache", emptyDir: { sizeLimit: "1Gi" } },
            // The run points HOME, XDG_* and provider homes under /tmp, so package
            // stores and build caches land here; 2Gi evicted agents mid-run.
            { name: "tmp", emptyDir: { sizeLimit: "8Gi" } },
            ...(browser ? browserSidecarVolumes(browser) : []),
          ],
        },
      },
    },
  };
}
