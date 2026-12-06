import { describe, expect, it } from "vitest";
import {
  BROWSER_SIDECAR_ENV_ALLOWLIST,
  BROWSER_WS_ENDPOINT_FILE,
  buildSandboxCrManifest,
  type BuildSandboxCrManifestInput,
} from "../../src/sandbox-cr-builder.js";
import { resolveBrowserSidecar } from "../../src/browser-sidecar.js";

type Mount = { name: string; mountPath: string; readOnly?: boolean };
type Container = {
  name: string;
  image: string;
  command?: string[];
  env: Array<{ name: string; value?: string; valueFrom?: unknown }>;
  envFrom?: unknown[];
  securityContext: Record<string, unknown>;
  resources: Record<string, unknown>;
  volumeMounts: Mount[];
  lifecycle?: unknown;
};
type Volume = { name: string; emptyDir?: { medium?: string; sizeLimit?: string } };
type PodSpec = Record<string, unknown> & { containers: Container[]; volumes: Volume[] };

const SIDECAR_IMAGE = "ghcr.io/paperclipai/paperclip-browser-sidecar@sha256:" + "a".repeat(64);

const baseInput: BuildSandboxCrManifestInput = {
  namespace: "paperclip-acme",
  sandboxName: "pc-01h00000000000000000000000",
  adapterType: "claude_local",
  image: "ghcr.io/paperclipai/agent-runtime-claude:v1",
  envSecretName: "pc-01h00000000000000000000000-env",
  serviceAccountName: "paperclip-tenant-sa",
  labels: { "paperclip.io/run-id": "r1" },
  resources: {},
  shutdownTime: "2026-12-06T21:00:00.000Z",
};

function podSpec(input: BuildSandboxCrManifestInput): PodSpec {
  const manifest = buildSandboxCrManifest(input) as { spec: { podTemplate: { spec: PodSpec } } };
  return manifest.spec.podTemplate.spec;
}

function withBrowser(devShm = true): PodSpec {
  return podSpec({ ...baseInput, browserSidecar: { image: SIDECAR_IMAGE, runId: "run-42", devShm } });
}

const container = (spec: PodSpec, name: string) => spec.containers.find((c) => c.name === name)!;
const mountPaths = (c: Container) => c.volumeMounts.map((m) => m.mountPath);

describe("buildSandboxCrManifest without the browser capability", () => {
  it("builds the same pod spec as before the sidecar existed", () => {
    const spec = podSpec(baseInput);
    expect(Object.keys(spec).sort()).toEqual([
      "automountServiceAccountToken",
      "containers",
      "restartPolicy",
      "securityContext",
      "serviceAccountName",
      "terminationGracePeriodSeconds",
      "volumes",
    ]);
    expect(spec.containers.map((c) => c.name)).toEqual(["agent"]);
    const agent = spec.containers[0]!;
    expect(agent.env).toEqual([{ name: "HOME", value: "/home/paperclip" }]);
    expect(agent.volumeMounts).toEqual([
      { name: "workspace", mountPath: "/workspace" },
      { name: "home", mountPath: "/home/paperclip" },
      { name: "cache", mountPath: "/home/paperclip/.cache" },
      { name: "tmp", mountPath: "/tmp" },
    ]);
    expect(spec.volumes).toEqual([
      { name: "workspace", emptyDir: { sizeLimit: "8Gi" } },
      { name: "home", emptyDir: { sizeLimit: "1Gi" } },
      { name: "cache", emptyDir: { sizeLimit: "1Gi" } },
      { name: "tmp", emptyDir: { sizeLimit: "8Gi" } },
    ]);
  });

  it("is identical whether browserSidecar is omitted or undefined", () => {
    expect(podSpec({ ...baseInput, browserSidecar: undefined })).toEqual(podSpec(baseInput));
  });
});

describe("buildSandboxCrManifest with the browser sidecar", () => {
  it("adds a second container named browser from the configured image", () => {
    const spec = withBrowser();
    expect(spec.containers.map((c) => c.name)).toEqual(["agent", "browser"]);
    expect(container(spec, "browser").image).toBe(SIDECAR_IMAGE);
    // The image entrypoint runs unchanged.
    expect(container(spec, "browser").command).toBeUndefined();
  });

  it("does not share the process namespace and keeps service links out", () => {
    const spec = withBrowser();
    expect(spec.shareProcessNamespace).toBe(false);
    expect(spec.enableServiceLinks).toBe(false);
    expect(spec.automountServiceAccountToken).toBe(false);
  });

  it("runs the sidecar as uid 1001 with the agent container's hardening", () => {
    expect(container(withBrowser(), "browser").securityContext).toEqual({
      runAsNonRoot: true,
      runAsUser: 1001,
      runAsGroup: 1001,
      readOnlyRootFilesystem: true,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
      seccompProfile: { type: "RuntimeDefault" },
    });
  });

  it("requests 100m / 256Mi and limits the sidecar to 2 CPU / 3Gi", () => {
    expect(container(withBrowser(), "browser").resources).toEqual({
      requests: { cpu: "100m", memory: "256Mi" },
      limits: { cpu: "2", memory: "3Gi" },
    });
  });

  it("mounts only its own /tmp, the shared run dir and /dev/shm", () => {
    const spec = withBrowser();
    const browser = container(spec, "browser");
    expect(browser.volumeMounts).toEqual([
      { name: "browser-tmp", mountPath: "/tmp" },
      { name: "browser-run", mountPath: "/run/paperclip-browser" },
      { name: "browser-shm", mountPath: "/dev/shm" },
    ]);
    // Never the agent's workspace, home, cache or tmp.
    const agentVolumes = container(spec, "agent").volumeMounts.map((m) => m.name).filter((n) => n !== "browser-run");
    for (const name of agentVolumes) {
      expect(browser.volumeMounts.map((m) => m.name)).not.toContain(name);
    }
    for (const path of ["/workspace", "/home/paperclip", "/home/paperclip/.cache"]) {
      expect(mountPaths(browser)).not.toContain(path);
    }
    expect(mountPaths(browser).some((p) => p.includes("paperclip-bridge") || p.includes("serviceaccount"))).toBe(false);
  });

  it("gives the sidecar no secret: no envFrom, no valueFrom, no secret or projected volumes", () => {
    const spec = withBrowser();
    const browser = container(spec, "browser");
    expect(browser.envFrom).toBeUndefined();
    expect(browser.env.every((e) => e.valueFrom === undefined)).toBe(true);
    for (const volume of spec.volumes) {
      expect(Object.keys(volume).sort()).toEqual(["emptyDir", "name"]);
    }
  });

  it("sets only the fixed env allowlist, with the run id as a log label", () => {
    const browser = container(withBrowser(), "browser");
    expect(browser.env.map((e) => e.name)).toEqual([...BROWSER_SIDECAR_ENV_ALLOWLIST]);
    expect(browser.env).toEqual([
      { name: "PAPERCLIP_BROWSER_RUN_DIR", value: "/run/paperclip-browser" },
      { name: "PAPERCLIP_BROWSER_WS_ENDPOINT_FILE", value: "/run/paperclip-browser/ws-endpoint" },
      { name: "PAPERCLIP_BROWSER_DEV_SHM", value: "1" },
      { name: "PAPERCLIP_BROWSER_LOG_RUN_ID", value: "run-42" },
    ]);
  });

  it("adds the sidecar volumes: a Memory /dev/shm capped at 512Mi", () => {
    const volumes = withBrowser().volumes;
    expect(volumes.slice(-3)).toEqual([
      { name: "browser-tmp", emptyDir: { sizeLimit: "1Gi" } },
      { name: "browser-run", emptyDir: { sizeLimit: "1Mi" } },
      { name: "browser-shm", emptyDir: { medium: "Memory", sizeLimit: "512Mi" } },
    ]);
  });

  it("omits /dev/shm when devShm is off and tells the sidecar", () => {
    const spec = withBrowser(false);
    const browser = container(spec, "browser");
    expect(mountPaths(browser)).not.toContain("/dev/shm");
    expect(spec.volumes.map((v) => v.name)).not.toContain("browser-shm");
    expect(browser.env).toContainEqual({ name: "PAPERCLIP_BROWSER_DEV_SHM", value: "0" });
  });

  it("mounts the shared run dir read-only in the agent and points it at the endpoint file", () => {
    const agent = container(withBrowser(), "agent");
    expect(agent.volumeMounts).toContainEqual({ name: "browser-run", mountPath: "/run/paperclip-browser", readOnly: true });
    expect(agent.env).toContainEqual({ name: "PAPERCLIP_BROWSER_WS_ENDPOINT", value: BROWSER_WS_ENDPOINT_FILE });
    expect(BROWSER_WS_ENDPOINT_FILE.startsWith("/run/paperclip-browser/")).toBe(true);
  });

  it("leaves the agent container otherwise as it was", () => {
    const before = container(podSpec(baseInput), "agent");
    const after = container(withBrowser(), "agent");
    expect({ ...after, env: undefined, volumeMounts: undefined }).toEqual({ ...before, env: undefined, volumeMounts: undefined });
    expect(after.volumeMounts.slice(0, before.volumeMounts.length)).toEqual(before.volumeMounts);
    expect(after.env.slice(0, before.env.length)).toEqual(before.env);
  });
});

describe("resolveBrowserSidecar", () => {
  const config = {
    backend: "sandbox-cr" as const,
    imageAllowList: ["ghcr.io/paperclipai/paperclip-browser-sidecar@*"],
    browserSidecar: { image: SIDECAR_IMAGE, devShm: true },
  };

  it("adds nothing when the agent did not ask for a browser", () => {
    expect(resolveBrowserSidecar({ requested: false, config, runId: "r" })).toBeUndefined();
  });

  it("returns the configured image when it passes the allowlist", () => {
    expect(resolveBrowserSidecar({ requested: true, config, runId: "r" })).toEqual({
      image: SIDECAR_IMAGE,
      runId: "r",
      devShm: true,
    });
  });

  it("refuses when no sidecar image is configured", () => {
    expect(() =>
      resolveBrowserSidecar({ requested: true, config: { ...config, browserSidecar: undefined }, runId: "r" }),
    ).toThrow(/no browserSidecar.image/);
  });

  it("refuses an image outside the allowlist", () => {
    expect(() =>
      resolveBrowserSidecar({ requested: true, config: { ...config, imageAllowList: [] }, runId: "r" }),
    ).toThrow(/not in imageAllowList/);
  });

  it("refuses the job backend, which cannot run the sidecar", () => {
    expect(() =>
      resolveBrowserSidecar({ requested: true, config: { ...config, backend: "job" }, runId: "r" }),
    ).toThrow(/sandbox-cr backend/);
  });
});
