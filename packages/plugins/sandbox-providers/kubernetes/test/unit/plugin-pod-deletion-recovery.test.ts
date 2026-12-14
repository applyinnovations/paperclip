import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Readable, Writable } from "node:stream";

/**
 * APP-2709 (APP-2679 slice 4): Provider integration test for mid-run Sandbox
 * pod deletion and recovery.
 *
 * Drives the real `@paperclipai/plugin-kubernetes` lifecycle handlers
 * (`onEnvironmentAcquireLease`, `onEnvironmentRealizeWorkspace`,
 * `onEnvironmentSyncIn`, `onEnvironmentExecute`, `onEnvironmentSyncOut`,
 * `onEnvironmentReleaseLease`, `onEnvironmentResumeLease`) against a stateful
 * in-memory Kubernetes API + real OS subprocesses + real per-pod `emptyDir`
 * directories on disk.
 *
 * Proves:
 *  1. Graceful pod deletion mid-run (preemption / `kubectl delete pod`) stops
 *     the running agent process with SIGTERM (exit 143) while keeping the
 *     container alive under `preStop`, reports `[paperclip:sandbox_lost]` with
 *     `workspaceExportable: true`, allows real git-bundle + file export from
 *     the held terminating pod back to the host, ends the held pod with
 *     `gracePeriodSeconds: 1` on release, refuses resuming the dead lease, and
 *     restores the unpushed work into a fresh pod on a new lease.
 *  2. Abrupt pod replacement under the same name (controller recreating an
 *     empty pod with a new UID) reports `workspaceExportable: false`, never
 *     executes or syncs into the replacement pod, and forces a new lease on
 *     resume.
 */

type FakePod = {
  namespace: string;
  name: string;
  uid: string;
  phase: "Running" | "Succeeded" | "Failed";
  deletionTimestamp?: string;
  containerRunning: boolean;
  emptyDir: string;
  activeProcs: Set<ChildProcess>;
  execCount: number;
  lastDeleteGracePeriodSeconds?: number;
};

type FakeSandbox = {
  namespace: string;
  name: string;
  uid: string;
  podName: string;
  manifest: Record<string, unknown>;
  deletionTimestamp?: string;
};

function notFound(what: string): Error {
  return Object.assign(new Error(`${what} not found`), { code: 404 });
}

const cluster = vi.hoisted(() => ({
  rootDir: "",
  nextUid: 0,
  sandboxes: new Map<string, FakeSandbox>(),
  pods: new Map<string, FakePod>(),
  forceExecErrorByPod: new Map<string, { stderr?: string; error?: Error }>(),
  podKey(namespace: string, name: string) {
    return `${namespace}/${name}`;
  },
  reset(rootDir: string) {
    for (const pod of cluster.pods.values()) {
      for (const child of pod.activeProcs) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
    cluster.rootDir = rootDir;
    cluster.nextUid = 0;
    cluster.sandboxes.clear();
    cluster.pods.clear();
    cluster.forceExecErrorByPod.clear();
  },
  newEmptyDir(uid: string): string {
    const dir = path.join(cluster.rootDir, "pods", uid);
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    // Clear inherited setgid bit when parent temp dir has 2777 so file-sync's
    // special-mode-bit guard accepts files written inside this pod emptyDir.
    chmodSync(dir, 0o755);
    return dir;
  },
  toK8sPod(pod: FakePod) {
    return {
      metadata: {
        name: pod.name,
        namespace: pod.namespace,
        uid: pod.uid,
        ...(pod.deletionTimestamp ? { deletionTimestamp: pod.deletionTimestamp } : {}),
      },
      status: {
        phase: pod.phase,
        containerStatuses: [
          {
            name: "agent",
            state: pod.containerRunning ? { running: {} } : { terminated: { exitCode: 143 } },
          },
        ],
      },
    };
  },
  /**
   * Simulate graceful `kubectl delete pod` / scheduler preemption:
   * sets `deletionTimestamp` while keeping the `agent` container running (held
   * by the `preStop` hook) and sends real SIGTERM to in-flight run processes.
   */
  gracefullyDeletePod(namespace: string, podName: string) {
    const pod = cluster.pods.get(cluster.podKey(namespace, podName));
    if (!pod) throw new Error(`Fake pod ${namespace}/${podName} does not exist`);
    pod.deletionTimestamp = new Date().toISOString();
    pod.containerRunning = true;
    for (const child of [...pod.activeProcs]) {
      try {
        // Kill the process group if detached, falling back to direct PID.
        if (child.pid) {
          try {
            process.kill(-child.pid, "SIGTERM");
          } catch {
            child.kill("SIGTERM");
          }
        }
      } catch {
        // already exited
      }
    }
  },
  /**
   * Simulate the agent-sandbox controller recreating a deleted pod under the
   * SAME name with a new UID and a fresh empty `emptyDir`.
   */
  replacePodWithSameName(namespace: string, podName: string): FakePod {
    const key = cluster.podKey(namespace, podName);
    const oldPod = cluster.pods.get(key);
    if (oldPod) {
      for (const child of [...oldPod.activeProcs]) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      rmSync(oldPod.emptyDir, { recursive: true, force: true });
    }
    const uid = `pod-uid-replaced-${++cluster.nextUid}`;
    const replacement: FakePod = {
      namespace,
      name: podName,
      uid,
      phase: "Running",
      containerRunning: true,
      emptyDir: cluster.newEmptyDir(uid),
      activeProcs: new Set(),
      execCount: 0,
    };
    cluster.pods.set(key, replacement);
    return replacement;
  },
}));

vi.mock("../../src/tenant-orchestrator.js", () => ({
  ensureTenant: vi.fn(async () => undefined),
}));

vi.mock("../../src/secret-manager.js", () => ({
  createPerRunSecret: vi.fn(async () => undefined),
}));

vi.mock("../../src/scoped-network-egress.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/scoped-network-egress.js")>();
  return {
    ...actual,
    createScopedNetworkEgressPolicyOrReleaseWorkload: vi.fn(async () => null),
  };
});

vi.mock("../../src/kube-client.js", () => ({
  createKubeConfig: vi.fn(() => ({})),
  makeKubeClients: vi.fn(() => ({
    custom: {
      createNamespacedCustomObject: vi.fn(async (req: { namespace: string; body: Record<string, unknown> }) => {
        const meta = (req.body.metadata ?? {}) as { name?: string };
        const name = meta.name!;
        const crUid = `sandbox-uid-${++cluster.nextUid}`;
        const podUid = `pod-uid-${cluster.nextUid}`;
        const key = cluster.podKey(req.namespace, name);
        const sandbox: FakeSandbox = {
          namespace: req.namespace,
          name,
          uid: crUid,
          podName: name,
          manifest: req.body,
        };
        const pod: FakePod = {
          namespace: req.namespace,
          name,
          uid: podUid,
          phase: "Running",
          containerRunning: true,
          emptyDir: cluster.newEmptyDir(podUid),
          activeProcs: new Set(),
          execCount: 0,
        };
        cluster.sandboxes.set(key, sandbox);
        cluster.pods.set(key, pod);
        return { metadata: { name, uid: crUid } };
      }),
      getNamespacedCustomObject: vi.fn(async (req: { namespace: string; name: string }) => {
        const sb = cluster.sandboxes.get(cluster.podKey(req.namespace, req.name));
        if (!sb) throw notFound(`Sandbox ${req.namespace}/${req.name}`);
        return {
          metadata: {
            name: sb.name,
            uid: sb.uid,
            ...(sb.deletionTimestamp ? { deletionTimestamp: sb.deletionTimestamp } : {}),
          },
          spec: sb.manifest.spec,
          status: {
            podName: sb.podName,
            conditions: [{ type: "Ready", status: "True" }],
          },
        };
      }),
      deleteNamespacedCustomObject: vi.fn(async (req: { namespace: string; name: string }) => {
        const key = cluster.podKey(req.namespace, req.name);
        if (!cluster.sandboxes.has(key)) throw notFound(`Sandbox ${req.namespace}/${req.name}`);
        cluster.sandboxes.delete(key);
        return {};
      }),
    },
    core: {
      readNamespacedPod: vi.fn(async (req: { namespace: string; name: string }) => {
        const pod = cluster.pods.get(cluster.podKey(req.namespace, req.name));
        if (!pod) throw notFound(`Pod ${req.namespace}/${req.name}`);
        return cluster.toK8sPod(pod);
      }),
      listNamespacedPod: vi.fn(async (req: { namespace: string }) => {
        const items = [...cluster.pods.values()]
          .filter((pod) => pod.namespace === req.namespace)
          .map((pod) => cluster.toK8sPod(pod));
        return { items };
      }),
      deleteNamespacedPod: vi.fn(async (req: { namespace: string; name: string; gracePeriodSeconds?: number }) => {
        const key = cluster.podKey(req.namespace, req.name);
        const pod = cluster.pods.get(key);
        if (!pod) throw notFound(`Pod ${req.namespace}/${req.name}`);
        pod.lastDeleteGracePeriodSeconds = req.gracePeriodSeconds;
        for (const child of [...pod.activeProcs]) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
        // Destroying the pod destroys its ephemeral emptyDir volume.
        rmSync(pod.emptyDir, { recursive: true, force: true });
        cluster.pods.delete(key);
        return {};
      }),
      deleteNamespacedSecret: vi.fn(async () => ({})),
    },
  })),
}));

vi.mock("../../src/pod-exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/pod-exec.js")>();
  return {
    ...actual,
    execInPod: vi.fn(
      async (
        _kc: unknown,
        namespace: string,
        podName: string,
        _container: string,
        command: string[],
        stdin?: string,
        timeoutMs = 30_000,
      ): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
        const key = cluster.podKey(namespace, podName);
        const pod = cluster.pods.get(key);
        if (!pod || !pod.containerRunning) {
          throw new Error("Unexpected server response: 404");
        }
        const forced = cluster.forceExecErrorByPod.get(key);
        if (forced) {
          cluster.forceExecErrorByPod.delete(key);
          pod.execCount += 1;
          if (forced.error) throw forced.error;
          return { exitCode: 1, stdout: "", stderr: forced.stderr ?? "" };
        }
        pod.execCount += 1;
        return await new Promise((resolve, reject) => {
          const child = spawn(command[0]!, command.slice(1), {
            cwd: pod.emptyDir,
            stdio: ["pipe", "pipe", "pipe"],
            detached: true,
          });
          pod.activeProcs.add(child);
          const stdoutChunks: Buffer[] = [];
          const stderrChunks: Buffer[] = [];
          child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
          child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
          const timer = setTimeout(() => {
            try {
              if (child.pid) process.kill(-child.pid, "SIGKILL");
            } catch {
              child.kill("SIGKILL");
            }
          }, timeoutMs);
          child.on("error", (err) => {
            clearTimeout(timer);
            pod.activeProcs.delete(child);
            reject(err);
          });
          child.on("close", (code, signal) => {
            clearTimeout(timer);
            pod.activeProcs.delete(child);
            const sigNum = signal === "SIGTERM" ? 15 : signal === "SIGKILL" ? 9 : signal === "SIGINT" ? 2 : 0;
            const exitCode = code !== null ? code : sigNum > 0 ? 128 + sigNum : 1;
            resolve({
              exitCode,
              stdout: Buffer.concat(stdoutChunks).toString("utf8"),
              stderr: Buffer.concat(stderrChunks).toString("utf8"),
            });
          });
          if (stdin !== undefined) child.stdin.write(stdin);
          child.stdin.end();
        });
      },
    ),
    execInPodStreaming: vi.fn(
      async (
        _kc: unknown,
        namespace: string,
        podName: string,
        _container: string,
        command: string[],
        io: { stdin?: Readable; stdout?: Writable; timeoutMs?: number },
      ): Promise<{ exitCode: number; stderr: string }> => {
        const key = cluster.podKey(namespace, podName);
        const pod = cluster.pods.get(key);
        if (!pod || !pod.containerRunning) {
          throw new Error("Unexpected server response: 404");
        }
        pod.execCount += 1;
        return await new Promise((resolve, reject) => {
          const child = spawn(command[0]!, command.slice(1), {
            cwd: pod.emptyDir,
            stdio: ["pipe", "pipe", "pipe"],
          });
          pod.activeProcs.add(child);
          const stderrChunks: Buffer[] = [];
          child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
          if (io.stdout) {
            child.stdout.pipe(io.stdout);
          } else {
            child.stdout.resume();
          }
          if (io.stdin) {
            io.stdin.pipe(child.stdin);
          } else {
            child.stdin.end();
          }
          let stdoutDone = !io.stdout;
          let exited = false;
          let exitCode = 1;
          const finishIfReady = () => {
            if (!exited || !stdoutDone) return;
            pod.activeProcs.delete(child);
            resolve({ exitCode, stderr: Buffer.concat(stderrChunks).toString("utf8") });
          };
          if (io.stdout) {
            io.stdout.once("finish", () => {
              stdoutDone = true;
              finishIfReady();
            });
          }
          child.on("error", (err) => {
            pod.activeProcs.delete(child);
            reject(err);
          });
          child.on("close", (code) => {
            exited = true;
            exitCode = code ?? 1;
            finishIfReady();
          });
        });
      },
    ),
  };
});

import plugin from "../../src/plugin.js";
import { SANDBOX_LOST_MARKER } from "../../src/pod-identity.js";
import { SANDBOX_KEEPER_COMMAND, SANDBOX_PRESTOP_SCRIPT, SANDBOX_RELEASE_GRACE_SEC } from "../../src/sandbox-prestop.js";

const CONFIG = {
  inCluster: true, backend: "sandbox-cr", companySlug: "test-co",
  egressMode: "proxy",
  egressProxy: { url: "http://proxy:3128", enforcement: "observe" },
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Agent",
      GIT_AUTHOR_EMAIL: "agent@example.test",
      GIT_COMMITTER_NAME: "Test Agent",
      GIT_COMMITTER_EMAIL: "agent@example.test",
    },
  }).trim();
}

async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

describe("Kubernetes sandbox provider mid-run pod deletion recovery (APP-2709)", () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(path.join(tmpdir(), "k8s-pod-loss-"));
    chmodSync(rootDir, 0o755);
    cluster.reset(rootDir);
  });

  afterEach(() => {
    cluster.reset(rootDir);
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("exports unpushed git commits and files from a gracefully deleted pod, releases promptly, and continues on a new lease", async () => {
    // 1. Create a real host git repository (simulating the issue worktree).
    const hostRepo = path.join(rootDir, "host-workspace");
    mkdirSync(hostRepo, { recursive: true, mode: 0o755 });
    chmodSync(hostRepo, 0o755);
    git(hostRepo, "init", "-b", "main");
    execFileSync("sh", ["-c", 'printf "initial\\n" > README.md'], { cwd: hostRepo });
    git(hostRepo, "add", "README.md");
    git(hostRepo, "commit", "-m", "chore: initial commit");
    const baseSha = git(hostRepo, "rev-parse", "HEAD");

    // 2. Acquire Lease 1 and assert Sandbox CR carries the preStop hook + keeper + grace period.
    const lease1 = await plugin.definition.onEnvironmentAcquireLease!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      runId: "run-1",
      config: CONFIG,
    });
    expect(lease1.providerLeaseId).toMatch(/^pc-/);
    const ns = (lease1.metadata as { namespace: string }).namespace;
    const pod1Name = (lease1.metadata as { podName: string }).podName;
    const pod1Uid = (lease1.metadata as { podUid: string }).podUid;
    expect(pod1Uid).toMatch(/^pod-uid-/);

    const sb1 = cluster.sandboxes.get(cluster.podKey(ns, lease1.providerLeaseId!))!;
    const podTemplateSpec = (sb1.manifest.spec as { podTemplate: { spec: Record<string, unknown> } }).podTemplate.spec;
    expect(podTemplateSpec.terminationGracePeriodSeconds).toBe(300);
    const container0 = (podTemplateSpec.containers as Array<Record<string, unknown>>)[0]!;
    expect(container0.command).toEqual(["/usr/bin/tini", "--", "/bin/sh", "-c", SANDBOX_KEEPER_COMMAND]);
    expect((container0.lifecycle as { preStop: { exec: { command: string[] } } }).preStop.exec.command).toEqual([
      "/bin/sh",
      "-c",
      SANDBOX_PRESTOP_SCRIPT,
    ]);

    // 3. Realize workspace inside Pod 1's emptyDir and stage the host repo via native syncIn.
    const pod1 = cluster.pods.get(cluster.podKey(ns, pod1Name))!;
    const pod1Workspace = path.join(pod1.emptyDir, "paperclip-workspace");
    mkdirSync(pod1Workspace, { recursive: true, mode: 0o755 });
    chmodSync(pod1Workspace, 0o755);
    const realized1 = await plugin.definition.onEnvironmentRealizeWorkspace!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      config: CONFIG,
      lease: lease1,
      workspace: { cwd: hostRepo, remotePath: pod1Workspace },
    });
    expect(realized1.cwd).toBe(pod1Workspace);
    const lease1WithCwd = {
      ...lease1,
      metadata: { ...lease1.metadata, remoteCwd: pod1Workspace },
    };

    const hostBundle = path.join(rootDir, "in.bundle");
    git(hostRepo, "bundle", "create", hostBundle, "--all");
    await plugin.definition.onEnvironmentSyncIn!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      config: CONFIG,
      lease: lease1WithCwd,
      operations: [
        {
          operationId: "stage-in-run-1",
          files: [{ sourcePath: hostBundle, targetPath: path.join(pod1Workspace, ".in.bundle"), kind: "file" }],
        },
      ],
    });
    const cloneIn = await plugin.definition.onEnvironmentExecute!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      config: CONFIG,
      lease: lease1WithCwd,
      command: "sh",
      args: [
        "-c",
        `cd "${pod1Workspace}" && git clone .in.bundle repo && rm .in.bundle && git -C repo checkout main`,
      ],
      cwd: pod1Workspace,
      timeoutMs: 15_000,
    });
    expect(cloneIn.exitCode, cloneIn.stderr).toBe(0);

    // 4. Start an in-flight agent command in Pod 1 that commits unpushed work,
    //    writes an uncommitted file, signals ready, and keeps working.
    const readySentinel = path.join(pod1Workspace, ".agent-ready");
    const run1ExecPromise = plugin.definition.onEnvironmentExecute!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      config: CONFIG,
      lease: lease1WithCwd,
      command: "sh",
      args: [
        "-c",
        [
          `cd "${pod1Workspace}/repo"`,
          'git config user.name "Test Agent"',
          'git config user.email "agent@example.test"',
          'printf "slice-4-commit-content\\n" > feature.txt',
          "git add feature.txt",
          'git commit -m "feat: unpushed mid-run progress"',
          'printf "uncommitted-wip\\n" > wip.txt',
          `touch "${readySentinel}"`,
          "exec sleep 60",
        ].join(" && "),
      ],
      cwd: pod1Workspace,
      timeoutMs: 30_000,
    });

    await waitForFile(readySentinel);

    // 5. Delete Pod 1 mid-run (graceful preemption: deletionTimestamp + SIGTERM to run,
    //    container held running by preStop).
    cluster.gracefullyDeletePod(ns, pod1Name);

    const run1Result = await run1ExecPromise;
    expect(run1Result.exitCode).toBeNull();
    expect(run1Result.timedOut).toBe(false);
    expect(run1Result.stderr).toContain(SANDBOX_LOST_MARKER);
    expect(run1Result.stderr).toContain("is terminating");
    expect(run1Result.metadata).toMatchObject({
      sandboxLost: {
        reason: expect.stringContaining("is terminating"),
        workspaceExportable: true,
      },
    });

    // 6. Export the workspace from the still-held terminating pod back to the host.
    const exportBundle = await plugin.definition.onEnvironmentExecute!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      config: CONFIG,
      lease: lease1WithCwd,
      command: "sh",
      args: ["-c", `git -C "${pod1Workspace}/repo" bundle create "${pod1Workspace}/.out.bundle" --all`],
      cwd: pod1Workspace,
      timeoutMs: 15_000,
    });
    expect(exportBundle.exitCode).toBe(0);

    const hostExportedBundle = path.join(rootDir, "out.bundle");
    const hostExportedWip = path.join(hostRepo, "wip.txt");
    await plugin.definition.onEnvironmentSyncOut!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      config: CONFIG,
      lease: lease1WithCwd,
      operations: [
        {
          operationId: "export-run-1",
          files: [
            { sourcePath: path.join(pod1Workspace, ".out.bundle"), targetPath: hostExportedBundle, kind: "file" },
            { sourcePath: path.join(pod1Workspace, "repo", "wip.txt"), targetPath: hostExportedWip, kind: "file" },
          ],
        },
      ],
    });

    // Apply exported bundle onto host repo and verify unpushed commit + uncommitted file survived.
    git(hostRepo, "fetch", hostExportedBundle, "refs/heads/main");
    git(hostRepo, "reset", "--hard", "FETCH_HEAD");
    const recoveredSha = git(hostRepo, "rev-parse", "HEAD");
    expect(recoveredSha).not.toBe(baseSha);
    expect(git(hostRepo, "log", "-1", "--pretty=%s")).toBe("feat: unpushed mid-run progress");
    expect(readFileSync(path.join(hostRepo, "feature.txt"), "utf8")).toBe("slice-4-commit-content\n");
    expect(readFileSync(hostExportedWip, "utf8")).toBe("uncommitted-wip\n");

    // 7. Release Lease 1 — must cut the held pod's grace period to 1 s and destroy Pod 1's emptyDir.
    const pod1EmptyDir = pod1.emptyDir;
    await plugin.definition.onEnvironmentReleaseLease!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: lease1.providerLeaseId!,
      leaseMetadata: lease1.metadata,
    });
    expect(pod1.lastDeleteGracePeriodSeconds).toBe(SANDBOX_RELEASE_GRACE_SEC);
    expect(existsSync(pod1EmptyDir)).toBe(false);

    // 8. Resuming Lease 1 reports expired; acquiring Lease 2 gets a new lease and pod UID.
    const resumed = await plugin.definition.onEnvironmentResumeLease!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: lease1.providerLeaseId!,
      leaseMetadata: lease1.metadata,
    });
    expect(resumed.providerLeaseId).toBeNull();
    expect(resumed.metadata).toMatchObject({ expired: true });

    const lease2 = await plugin.definition.onEnvironmentAcquireLease!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      runId: "run-2",
      config: CONFIG,
    });
    expect(lease2.providerLeaseId).toMatch(/^pc-/);
    expect(lease2.providerLeaseId).not.toBe(lease1.providerLeaseId);
    const pod2Name = (lease2.metadata as { podName: string }).podName;
    const pod2Uid = (lease2.metadata as { podUid: string }).podUid;
    expect(pod2Uid).not.toBe(pod1Uid);

    // 9. Stage restored host workspace into Pod 2's fresh emptyDir and continue the run.
    const pod2 = cluster.pods.get(cluster.podKey(ns, pod2Name))!;
    const pod2Workspace = path.join(pod2.emptyDir, "paperclip-workspace");
    mkdirSync(pod2Workspace, { recursive: true, mode: 0o755 });
    chmodSync(pod2Workspace, 0o755);
    const lease2WithCwd = { ...lease2, metadata: { ...lease2.metadata, remoteCwd: pod2Workspace } };

    const hostBundle2 = path.join(rootDir, "in2.bundle");
    git(hostRepo, "bundle", "create", hostBundle2, "--all");
    await plugin.definition.onEnvironmentSyncIn!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      config: CONFIG,
      lease: lease2WithCwd,
      operations: [
        {
          operationId: "stage-in-run-2",
          files: [
            { sourcePath: hostBundle2, targetPath: path.join(pod2Workspace, ".in.bundle"), kind: "file" },
            { sourcePath: hostExportedWip, targetPath: path.join(pod2Workspace, "wip.txt"), kind: "file" },
          ],
        },
      ],
    });

    const continued = await plugin.definition.onEnvironmentExecute!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      config: CONFIG,
      lease: lease2WithCwd,
      command: "sh",
      args: [
        "-c",
        [
          `cd "${pod2Workspace}"`,
          "git clone .in.bundle repo && rm .in.bundle && git -C repo checkout main",
          'test "$(git -C repo rev-parse HEAD)" = "' + recoveredSha + '"',
          'test "$(cat repo/feature.txt)" = "slice-4-commit-content"',
          'test "$(cat wip.txt)" = "uncommitted-wip"',
          'cd repo && git config user.name "Test Agent" && git config user.email "agent@example.test"',
          'printf "continued-on-lease-2\\n" >> feature.txt && git add feature.txt && git commit -m "feat: continued after pod loss"',
          "git log --pretty=%s -2",
        ].join(" && "),
      ],
      cwd: pod2Workspace,
      timeoutMs: 15_000,
    });
    expect(continued.exitCode).toBe(0);
    expect(continued.stdout).toContain("feat: continued after pod loss");
    expect(continued.stdout).toContain("feat: unpushed mid-run progress");
  }, 30_000);

  it("refuses a controller-recreated same-name replacement pod for exec, sync, and resume, forcing a new lease", async () => {
    const lease1 = await plugin.definition.onEnvironmentAcquireLease!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      runId: "run-1",
      config: CONFIG,
    });
    const ns = (lease1.metadata as { namespace: string }).namespace;
    const pod1Name = (lease1.metadata as { podName: string }).podName;
    const pod1Uid = (lease1.metadata as { podUid: string }).podUid;

    // Warm the lease with one successful exec.
    const ok = await plugin.definition.onEnvironmentExecute!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      config: CONFIG,
      lease: lease1,
      command: "sh",
      args: ["-c", "echo alive"],
      cwd: "/workspace",
      timeoutMs: 10_000,
    });
    expect(ok.exitCode).toBe(0);

    // Controller deletes Pod 1 abruptly and recreates an empty pod under the SAME name.
    const replacement = cluster.replacePodWithSameName(ns, pod1Name);
    cluster.forceExecErrorByPod.set(cluster.podKey(ns, pod1Name), {
      stderr: 'Kubernetes exec failed without a command exit code (Failure: container not found ("agent")); evicted.\n',
    });

    const lost = await plugin.definition.onEnvironmentExecute!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      config: CONFIG,
      lease: lease1,
      command: "sh",
      args: ["-c", "echo should-not-succeed"],
      cwd: "/workspace",
      timeoutMs: 10_000,
    });
    expect(lost.exitCode).toBeNull();
    expect(lost.timedOut).toBe(false);
    expect(lost.stderr).toContain(SANDBOX_LOST_MARKER);
    expect(lost.stderr).toContain(`was replaced (uid ${pod1Uid} -> ${replacement.uid})`);
    expect(lost.metadata).toMatchObject({
      sandboxLost: { workspaceExportable: false },
    });

    // Subsequent exec and syncOut fail fast without touching the empty replacement pod.
    const execCountAfterLoss = replacement.execCount;
    const followUp = await plugin.definition.onEnvironmentExecute!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      config: CONFIG,
      lease: lease1,
      command: "sh",
      args: ["-c", "echo must-never-run"],
      cwd: "/workspace",
      timeoutMs: 10_000,
    });
    expect(followUp.exitCode).toBeNull();
    expect(followUp.stderr).toContain(SANDBOX_LOST_MARKER);
    expect(replacement.execCount).toBe(execCountAfterLoss);

    await expect(
      plugin.definition.onEnvironmentSyncOut!({
        driverKey: "kubernetes",
        companyId: "company-1",
        environmentId: "env-1",
        config: CONFIG,
        lease: { ...lease1, metadata: { ...lease1.metadata, remoteCwd: replacement.emptyDir } },
        operations: [
          {
            operationId: "sync-out-replaced",
            files: [
              { sourcePath: path.join(replacement.emptyDir, "a.txt"), targetPath: path.join(rootDir, "a.txt"), kind: "file" },
            ],
          },
        ],
      }),
    ).rejects.toThrow(SANDBOX_LOST_MARKER);
    expect(replacement.execCount).toBe(execCountAfterLoss);

    // Resume refuses the replaced pod even though the Sandbox CR is still Ready under the same name.
    const resumeAttempt = await plugin.definition.onEnvironmentResumeLease!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      config: CONFIG,
      providerLeaseId: lease1.providerLeaseId!,
      leaseMetadata: lease1.metadata,
    });
    expect(resumeAttempt.providerLeaseId).toBeNull();
    expect(resumeAttempt.metadata).toMatchObject({
      expired: true,
      reason: expect.stringContaining(`was replaced (uid ${pod1Uid} -> ${replacement.uid})`),
    });

    // Fresh acquire gets a brand-new lease and pod UID.
    const lease2 = await plugin.definition.onEnvironmentAcquireLease!({
      driverKey: "kubernetes",
      companyId: "company-1",
      environmentId: "env-1",
      runId: "run-2",
      config: CONFIG,
    });
    expect(lease2.providerLeaseId).not.toBe(lease1.providerLeaseId);
    expect((lease2.metadata as { podUid: string }).podUid).not.toBe(pod1Uid);
    expect((lease2.metadata as { podUid: string }).podUid).not.toBe(replacement.uid);
  }, 30_000);
});
