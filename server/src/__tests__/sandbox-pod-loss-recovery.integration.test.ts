/**
 * APP-2709 (APP-2679 slice 4 / ADR-2587 D2 gate): End-to-end integration test
 * proving mid-run sandbox pod deletion recovers through the production
 * heartbeat execution and retry-dispatch path without manual intervention.
 *
 * Exercises the real production server + adapter-utils + plugin-sdk + Postgres
 * layers together:
 *  - Real embedded PostgreSQL database (`startEmbeddedPostgresTestDatabase`)
 *  - Real `@paperclipai/plugin-sdk` JSON-RPC worker host (`startWorkerRpcHost`)
 *    implementing the Kubernetes `sandbox-cr` pod-UID / `preStop` contract
 *    backed by real per-pod ephemeral `emptyDir` directories and real OS
 *    child processes
 *  - Real `heartbeatService` (`wakeup` -> `executeRun` -> `prepareHeartbeatWorkspace`
 *    -> `acquireForRun` / `realizeForRun` -> `executeHeartbeatRuntime` ->
 *    `runCompletion` -> `releaseEnvironmentLeasesForRun`)
 *  - Real `createDeliveryWorkCoordinator` + `heartbeat.registerRunDispatchWork`
 *    (automatic scheduled-retry promotion -> `resumeQueuedRunsAfterDrain` ->
 *    `startNextQueuedRunForAgent` -> `executeRun`)
 *  - Real `prepareAdapterExecutionTargetRuntime` + `restoreWorkspace`
 *    (`@paperclipai/adapter-utils`: real git-bundle & file staging + export)
 *
 * Only the external agent CLI adapter entry point (`../adapters/index.js`) is
 * stubbed so the test can run deterministic shell commands through the real
 * sandbox runner and `prepareAdapterExecutionTargetRuntime` / `restoreWorkspace`.
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentLeases,
  environments,
  heartbeatRuns,
  issues,
  plugins,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  prepareAdapterExecutionTargetRuntime,
  type AdapterExecutionTarget,
} from "@paperclipai/adapter-utils/execution-target";
import { definePlugin } from "../../../packages/plugins/sdk/src/define-plugin.js";
import { startWorkerRpcHost } from "../../../packages/plugins/sdk/src/worker-rpc-host.js";
import {
  createRequest,
  isJsonRpcResponse,
  isJsonRpcSuccessResponse,
  JsonRpcCallError,
  parseMessage,
  serializeMessage,
} from "../../../packages/plugins/sdk/src/protocol.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { heartbeatService } from "../services/heartbeat.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { notifyScheduledRetryDispatch } from "../services/run-dispatch-notifications.js";
import { SANDBOX_LOST_CODE, SANDBOX_LOST_MARKER, SANDBOX_LOST_RETRY } from "../services/sandbox-lost.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import {
  closeTestDatabase,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const adapterExecute = vi.hoisted(() =>
  vi.fn<(ctx: AdapterExecutionContext) => Promise<AdapterExecutionResult>>(),
);

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({
    type: "codex_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  findActiveServerAdapter: () => ({
    type: "codex_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  runningProcesses: new Map(),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const databaseSuite = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping sandbox pod loss recovery integration tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

type PodState = {
  leaseId: string;
  podName: string;
  podUid: string;
  emptyDir: string;
  workspaceDir: string;
  deletionTimestamp: string | null;
  containerRunning: boolean;
  released: boolean;
  activeProcs: Set<ChildProcess>;
  execCalls: number;
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Integration Agent",
      GIT_AUTHOR_EMAIL: "agent@example.test",
      GIT_COMMITTER_NAME: "Integration Agent",
      GIT_COMMITTER_EMAIL: "agent@example.test",
    },
  }).trim();
}

async function waitForFile(filePath: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

/** Real SDK JSON-RPC worker host over in-process PassThrough streams. */
function workerHarness(plugin: ReturnType<typeof definePlugin>, manifest: PaperclipPluginManifestV1) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const host = startWorkerRpcHost({ plugin, stdin, stdout });
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let nextId = 0;
  let buffer = "";
  stdout.on("data", (chunk) => {
    buffer += String(chunk);
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const message = parseMessage(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (!isJsonRpcResponse(message)) continue;
      const waiter = pending.get(Number(message.id));
      pending.delete(Number(message.id));
      if (isJsonRpcSuccessResponse(message)) waiter?.resolve(message.result);
      else waiter?.reject(new JsonRpcCallError(message.error));
    }
  });
  const call = (method: string, params: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      stdin.write(serializeMessage(createRequest(method as never, params as never, id)));
    });
  return {
    call,
    stop: () => host.stop(),
    initialize: () =>
      call("initialize", {
        manifest,
        config: {},
        instanceInfo: { instanceId: "pod-loss-e2e", hostVersion: "1.0.0" },
        apiVersion: 1,
      }) as Promise<{ supportedMethods: string[] }>,
  };
}

/**
 * Stateful sandbox-cr provider fixture wired through the real plugin SDK RPC
 * contract. Each lease gets its own ephemeral `emptyDir` on disk and runs real
 * child processes inside it. Deleting a pod mid-run models kubelet preemption +
 * the `preStop` hook (SIGTERM to run process while holding container for export),
 * or abrupt controller same-name replacement (new pod UID + empty `emptyDir`).
 */
function createSandboxClusterFixture(rootDir: string, timeline: string[]) {
  let seq = 0;
  const podsByLeaseId = new Map<string, PodState>();
  const lostLeases = new Map<string, string>();
  const forceExecFailureByLease = new Map<string, string>();
  const resumeAttempts: Array<{ providerLeaseId: string; expectedPodUid: string | null; outcome: string }> = [];
  const destroyedLeaseIds: string[] = [];

  function makeEmptyDir(podUid: string): { emptyDir: string; workspaceDir: string } {
    const emptyDir = path.join(rootDir, "pods", podUid);
    const workspaceDir = path.join(emptyDir, "paperclip-workspace");
    mkdirSync(workspaceDir, { recursive: true, mode: 0o755 });
    chmodSync(emptyDir, 0o755);
    chmodSync(workspaceDir, 0o755);
    return { emptyDir, workspaceDir };
  }

  function cleanupAllProcesses() {
    for (const pod of podsByLeaseId.values()) {
      for (const child of pod.activeProcs) {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      pod.activeProcs.clear();
    }
  }

  function gracefullyDeletePod(providerLeaseId: string) {
    const pod = podsByLeaseId.get(providerLeaseId);
    if (!pod) throw new Error(`Pod for lease ${providerLeaseId} not found`);
    timeline.push(`pod_deleted:${providerLeaseId}`);
    pod.deletionTimestamp = new Date().toISOString();
    pod.containerRunning = true;
    for (const child of [...pod.activeProcs]) {
      try {
        if (child.pid) process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
    }
  }

  function abruptlyReplacePodWithSameName(providerLeaseId: string): string {
    const oldPod = podsByLeaseId.get(providerLeaseId);
    if (!oldPod) throw new Error(`Pod for lease ${providerLeaseId} not found`);
    for (const child of [...oldPod.activeProcs]) {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    rmSync(oldPod.emptyDir, { recursive: true, force: true });
    const replacementUid = `pod-uid-replaced-${++seq}`;
    const dirs = makeEmptyDir(replacementUid);
    podsByLeaseId.set(providerLeaseId, {
      leaseId: providerLeaseId,
      podName: oldPod.podName,
      podUid: replacementUid,
      emptyDir: dirs.emptyDir,
      workspaceDir: dirs.workspaceDir,
      deletionTimestamp: null,
      containerRunning: true,
      released: false,
      activeProcs: new Set(),
      execCalls: 0,
    });
    forceExecFailureByLease.set(
      providerLeaseId,
      'Kubernetes exec failed without a command exit code (Failure: container not found ("agent")); evicted.\n',
    );
    timeline.push(`pod_replaced:${providerLeaseId}:${replacementUid}`);
    return replacementUid;
  }

  const plugin = definePlugin({
    async setup() {},
    async onEnvironmentAcquireLease() {
      const n = ++seq;
      const leaseId = `pc-e2e-lease-${n}`;
      const podUid = `pod-uid-${n}`;
      const dirs = makeEmptyDir(podUid);
      podsByLeaseId.set(leaseId, {
        leaseId,
        podName: leaseId,
        podUid,
        emptyDir: dirs.emptyDir,
        workspaceDir: dirs.workspaceDir,
        deletionTimestamp: null,
        containerRunning: true,
        released: false,
        activeProcs: new Set(),
        execCalls: 0,
      });
      timeline.push(`acquire:${leaseId}`);
      return {
        providerLeaseId: leaseId,
        metadata: {
          provider: "kubernetes",
          backend: "sandbox-cr",
          namespace: "paperclip-e2e",
          podName: leaseId,
          podUid,
          remoteCwd: dirs.workspaceDir,
          nativeFileSyncUnsupported: true,
        },
      };
    },
    async onEnvironmentRealizeWorkspace(params) {
      const pod = params.lease.providerLeaseId ? podsByLeaseId.get(params.lease.providerLeaseId) : null;
      const cwd = pod?.workspaceDir ?? params.workspace.remotePath ?? "/workspace";
      mkdirSync(cwd, { recursive: true, mode: 0o755 });
      return {
        cwd,
        metadata: {
          provider: "kubernetes",
          remoteCwd: cwd,
        },
      };
    },
    async onEnvironmentResumeLease(params) {
      const expectedPodUid =
        typeof params.leaseMetadata?.podUid === "string" ? params.leaseMetadata.podUid : null;
      const pod = podsByLeaseId.get(params.providerLeaseId);
      if (!pod || pod.released || pod.deletionTimestamp || !pod.containerRunning) {
        const reason = !pod || pod.released
          ? `Sandbox pod ${params.providerLeaseId} no longer exists`
          : `Sandbox pod ${pod.podName} is terminating`;
        resumeAttempts.push({ providerLeaseId: params.providerLeaseId, expectedPodUid, outcome: `expired:${reason}` });
        timeline.push(`resume_expired:${params.providerLeaseId}`);
        return { providerLeaseId: null, metadata: { expired: true, reason } };
      }
      if (expectedPodUid && pod.podUid !== expectedPodUid) {
        const reason = `Sandbox pod ${pod.podName} was replaced (uid ${expectedPodUid} -> ${pod.podUid})`;
        resumeAttempts.push({ providerLeaseId: params.providerLeaseId, expectedPodUid, outcome: `expired:${reason}` });
        timeline.push(`resume_refused:${params.providerLeaseId}`);
        return { providerLeaseId: null, metadata: { expired: true, reason } };
      }
      resumeAttempts.push({ providerLeaseId: params.providerLeaseId, expectedPodUid, outcome: "resumed" });
      timeline.push(`resume_ok:${params.providerLeaseId}`);
      return {
        providerLeaseId: params.providerLeaseId,
        metadata: {
          ...params.leaseMetadata,
          podName: pod.podName,
          podUid: pod.podUid,
          remoteCwd: pod.workspaceDir,
          resumedLease: true,
        },
      };
    },
    async onEnvironmentExecute(params) {
      const leaseId = params.lease.providerLeaseId!;
      const expectedPodUid =
        typeof params.lease.metadata?.podUid === "string" ? params.lease.metadata.podUid : null;
      const knownLost = lostLeases.get(leaseId);
      if (knownLost) {
        return {
          exitCode: null,
          timedOut: false,
          stdout: "",
          stderr: `${SANDBOX_LOST_MARKER} The sandbox pod was lost mid-run: ${knownLost}.\n`,
          metadata: {
            provider: "kubernetes",
            sandboxLost: { reason: knownLost, workspaceExportable: false },
          },
        };
      }
      const pod = podsByLeaseId.get(leaseId);
      if (!pod || pod.released || !pod.containerRunning) {
        const reason = `Sandbox pod ${leaseId} no longer exists`;
        lostLeases.set(leaseId, reason);
        return {
          exitCode: null,
          timedOut: false,
          stdout: "",
          stderr: `${SANDBOX_LOST_MARKER} The sandbox pod was lost mid-run: ${reason}.\n`,
          metadata: {
            provider: "kubernetes",
            sandboxLost: { reason, workspaceExportable: false },
          },
        };
      }
      const forcedFailure = forceExecFailureByLease.get(leaseId);
      if (forcedFailure) {
        forceExecFailureByLease.delete(leaseId);
        if (expectedPodUid && pod.podUid !== expectedPodUid) {
          const reason = `Sandbox pod ${pod.podName} was replaced (uid ${expectedPodUid} -> ${pod.podUid})`;
          lostLeases.set(leaseId, reason);
          return {
            exitCode: null,
            timedOut: false,
            stdout: "",
            stderr: `${forcedFailure}${SANDBOX_LOST_MARKER} The sandbox pod was lost mid-run: ${reason}.\n`,
            metadata: {
              provider: "kubernetes",
              sandboxLost: { reason, workspaceExportable: false },
            },
          };
        }
      }
      if (expectedPodUid && pod.podUid !== expectedPodUid) {
        const reason = `Sandbox pod ${pod.podName} was replaced (uid ${expectedPodUid} -> ${pod.podUid})`;
        lostLeases.set(leaseId, reason);
        return {
          exitCode: null,
          timedOut: false,
          stdout: "",
          stderr: `${SANDBOX_LOST_MARKER} The sandbox pod was lost mid-run: ${reason}.\n`,
          metadata: {
            provider: "kubernetes",
            sandboxLost: { reason, workspaceExportable: false },
          },
        };
      }

      pod.execCalls += 1;
      const command = params.command;
      const args = Array.isArray(params.args) ? params.args : [];
      const execCwd = params.cwd && existsSync(params.cwd) ? params.cwd : pod.workspaceDir;
      const timeoutMs = typeof params.timeoutMs === "number" && params.timeoutMs > 0 ? params.timeoutMs : 30_000;

      const execResult = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(command, args, {
          cwd: execCwd,
          env: { ...process.env, ...(params.env ?? {}) },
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
        if (typeof params.stdin === "string") child.stdin.write(params.stdin);
        child.stdin.end();
      });

      // Mirror plugin-kubernetes: a signal exit on a terminating pod with the
      // container still held by preStop reports sandbox_lost with
      // workspaceExportable: true and does NOT mark the lease permanently lost.
      if (execResult.exitCode > 128 && execResult.exitCode < 160 && pod.deletionTimestamp && pod.containerRunning) {
        const reason = `Sandbox pod ${pod.podName} is terminating`;
        return {
          exitCode: null,
          timedOut: false,
          stdout: execResult.stdout,
          stderr:
            `${execResult.stderr}${SANDBOX_LOST_MARKER} The sandbox pod was lost mid-run: ${reason}. ` +
            "The run was stopped; the workspace is exported from the pod before it exits and the retry on a new lease starts from it.\n",
          metadata: {
            provider: "kubernetes",
            sandboxLost: { reason, workspaceExportable: true },
          },
        };
      }

      return {
        exitCode: execResult.exitCode,
        timedOut: false,
        stdout: execResult.stdout,
        stderr: execResult.stderr,
        metadata: { provider: "kubernetes", podName: pod.podName },
      };
    },
    async onEnvironmentReleaseLease(params) {
      const leaseId = params.providerLeaseId;
      if (!leaseId) return;
      lostLeases.delete(leaseId);
      const pod = podsByLeaseId.get(leaseId);
      if (!pod) return;
      // On a reusable-lease environment, releasing returns the lease to the
      // pool without tearing down the Sandbox CR; `onEnvironmentDestroyLease`
      // tears down stale/replaced leases.
      if ((params.config as { reuseLease?: boolean } | undefined)?.reuseLease === true) {
        timeline.push(`release:${leaseId}:stopped`);
        return { providerLeaseId: leaseId, state: "stopped" };
      }
      pod.released = true;
      pod.containerRunning = false;
      for (const child of [...pod.activeProcs]) {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      pod.activeProcs.clear();
      // Destroy the pod's ephemeral emptyDir volume on release.
      rmSync(pod.emptyDir, { recursive: true, force: true });
      timeline.push(`release:${leaseId}:destroyed`);
      return { providerLeaseId: leaseId, state: "destroyed" };
    },
    async onEnvironmentDestroyLease(params) {
      const leaseId = params.providerLeaseId;
      if (!leaseId) return;
      destroyedLeaseIds.push(leaseId);
      lostLeases.delete(leaseId);
      const pod = podsByLeaseId.get(leaseId);
      if (!pod) return;
      pod.released = true;
      pod.containerRunning = false;
      for (const child of [...pod.activeProcs]) {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      pod.activeProcs.clear();
      rmSync(pod.emptyDir, { recursive: true, force: true });
      timeline.push(`destroy:${leaseId}`);
      return { providerLeaseId: leaseId, state: "destroyed" };
    },
  });

  return {
    plugin,
    podsByLeaseId,
    resumeAttempts,
    destroyedLeaseIds,
    gracefullyDeletePod,
    abruptlyReplacePodWithSameName,
    cleanupAllProcesses,
  };
}

function makeHostGitRepo(baseDir: string): { hostRepo: string; baseSha: string } {
  const hostRepo = path.join(baseDir, "host-workspace");
  mkdirSync(hostRepo, { recursive: true, mode: 0o755 });
  chmodSync(hostRepo, 0o755);
  git(hostRepo, "init", "-b", "main");
  execFileSync("sh", ["-c", 'printf "base-line\\n" > app.txt'], { cwd: hostRepo });
  git(hostRepo, "add", "app.txt");
  git(hostRepo, "commit", "-m", "chore: initial baseline");
  return { hostRepo, baseSha: git(hostRepo, "rev-parse", "HEAD") };
}

function requireSandboxTarget(target: AdapterExecutionTarget | null | undefined) {
  if (!target || target.kind !== "remote" || target.transport !== "sandbox" || !target.runner) {
    throw new Error(`Expected remote sandbox execution target with runner, got ${target?.kind ?? "null"}`);
  }
  return target;
}

databaseSuite("Sandbox pod loss mid-run recovery integration (APP-2709)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  let rootDir = "";
  let stopWorker: (() => void) | undefined;
  let cleanupCluster: (() => void) | undefined;
  let activeHeartbeat: ReturnType<typeof heartbeatService> | null = null;
  let activeDispatchWork: ReturnType<ReturnType<typeof heartbeatService>["registerRunDispatchWork"]> | null = null;
  let activeCoordinator: ReturnType<typeof createDeliveryWorkCoordinator> | null = null;
  let coordinatorErrors: unknown[] = [];

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("sandbox-pod-loss-e2e");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    try {
      cleanupCluster?.();
      if (activeHeartbeat) {
        await drainHeartbeatRunsToQuiescence(db, activeHeartbeat);
      }
    } finally {
      if (activeDispatchWork) {
        await activeDispatchWork.stop().catch(() => undefined);
        activeDispatchWork = null;
      }
      if (activeCoordinator) {
        await activeCoordinator.stop().catch(() => undefined);
        activeCoordinator = null;
      }
      activeHeartbeat = null;
      cleanupCluster?.();
      cleanupCluster = undefined;
      stopWorker?.();
      stopWorker = undefined;
      adapterExecute.mockReset();
      await db.delete(plugins);
      if (rootDir) {
        rmSync(rootDir, { recursive: true, force: true });
        rootDir = "";
      }
    }
  }, 45_000);

  afterAll(async () => {
    await closeTestDatabase(db, database);
  });

  async function setupEnvironment(opts: { reuseLease: boolean; issuePrefix: string }) {
    rootDir = mkdtempSync(path.join(tmpdir(), "paperclip-pod-loss-e2e-"));
    chmodSync(rootDir, 0o755);
    const { hostRepo, baseSha } = makeHostGitRepo(rootDir);

    const timeline: string[] = [];
    const cluster = createSandboxClusterFixture(rootDir, timeline);
    cleanupCluster = cluster.cleanupAllProcesses;

    const companyId = randomUUID();
    const ownerId = `owner-${companyId}`;
    const projectId = randomUUID();
    const workspaceId = randomUUID();
    const agentId = randomUUID();
    const environmentId = randomUUID();
    const pluginId = randomUUID();
    const issueId = randomUUID();

    const manifest: PaperclipPluginManifestV1 = {
      id: `test.k8s-sandbox.${pluginId.slice(0, 8)}`,
      apiVersion: 1,
      version: "0.1.0",
      displayName: "Kubernetes Sandbox (test)",
      description: "Stateful sandbox-cr fixture over real plugin-sdk RPC",
      author: "Paperclip",
      categories: ["automation"],
      capabilities: ["environment.drivers.register"],
      entrypoints: { worker: "dist/worker.js" },
      environmentDrivers: [
        {
          driverKey: "kubernetes",
          kind: "sandbox_provider",
          displayName: "Kubernetes",
          sandboxCapabilities: { reusableLeases: true },
          configSchema: { type: "object" },
        },
      ],
    };

    const rpc = workerHarness(cluster.plugin, manifest);
    stopWorker = rpc.stop;
    const { supportedMethods } = await rpc.initialize();
    const workers = {
      isRunning: (id: string) => id === pluginId,
      getWorker: () => ({ supportedMethods }),
      call: (_id: string, method: string, params: unknown) => rpc.call(method, params),
    } as unknown as PluginWorkerManager;

    const now = new Date();
    await db.insert(authUsers).values({
      id: ownerId,
      name: "Responsible Owner",
      email: `${ownerId}@example.test`,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Pod Loss E2E",
      issuePrefix: opts.issuePrefix,
      defaultResponsibleUserId: ownerId,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: ownerId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Sandbox Recovery Project",
      status: "active",
    });
    await db.insert(projectWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: hostRepo,
      isPrimary: true,
    });
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: manifest.id,
      packageName: "@paperclipai/plugin-kubernetes",
      version: manifest.version,
      apiVersion: 1,
      categories: ["automation"],
      manifestJson: manifest,
      status: "ready",
      installOrder: 1,
    });
    await db.insert(environments).values({
      id: environmentId,
      name: `Kubernetes Sandbox ${environmentId.slice(0, 6)}`,
      driver: "sandbox",
      status: "active",
      config: {
        provider: "kubernetes",
        backend: "sandbox-cr",
        inCluster: true,
        reuseLease: opts.reuseLease,
      },
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Sandbox Engineer",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      defaultEnvironmentId: environmentId,
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId: workspaceId,
      title: "Prove pod deletion mid-run recovers",
      status: "in_progress",
      responsibleUserId: ownerId,
      assigneeAgentId: agentId,
    });

    coordinatorErrors = [];
    const heartbeat = heartbeatService(db, { pluginWorkerManager: workers });
    activeHeartbeat = heartbeat;
    const coordinator = createDeliveryWorkCoordinator({
      owner: db,
      canRun: () => true,
      onError: (err) => {
        coordinatorErrors.push(err);
      },
    });
    activeCoordinator = coordinator;
    const dispatchWork = heartbeat.registerRunDispatchWork(coordinator, () => true);
    activeDispatchWork = dispatchWork;
    await dispatchWork.ready;

    const leaseOf = async (runId: string) =>
      (
        await db
          .select()
          .from(environmentLeases)
          .where(and(eq(environmentLeases.companyId, companyId), eq(environmentLeases.heartbeatRunId, runId)))
      )[0];

    const triggerDueRetry = async (retryRunId: string) => {
      await db.transaction(async (tx) => {
        await tx
          .update(heartbeatRuns)
          .set({ scheduledRetryAt: new Date(Date.now() - 1_000) })
          .where(eq(heartbeatRuns.id, retryRunId));
        await notifyScheduledRetryDispatch(tx, { companyId, runId: retryRunId });
      });
    };

    return {
      rootDir,
      hostRepo,
      baseSha,
      timeline,
      cluster,
      companyId,
      projectId,
      agentId,
      environmentId,
      pluginId,
      issueId,
      heartbeat,
      leaseOf,
      triggerDueRetry,
    };
  }

  it("drives mid-run pod deletion, workspace export before lease release, automatic retry promotion & startup, new lease, and continuation through heartbeatService", async () => {
    const f = await setupEnvironment({ reuseLease: false, issuePrefix: "PLR1" });
    const dispatchedRunIds: string[] = [];
    let lease1ProviderId = "";
    let pod1Uid = "";
    let pod1EmptyDir = "";
    let readySentinel = "";
    let run1StartedResolve!: () => void;
    const run1Started = new Promise<void>((resolve) => {
      run1StartedResolve = resolve;
    });
    let expectedRecoveredSha = "";

    // Run 1: stage real host repo into Pod 1, commit unpushed work + uncommitted
    // file, wait while pod is deleted mid-run, and export workspace in finally
    // BEFORE heartbeatService releases the lease.
    adapterExecute.mockImplementationOnce(async (ctx) => {
      dispatchedRunIds.push(ctx.runId);
      const target = requireSandboxTarget(ctx.executionTarget);
      const leaseRow = await f.leaseOf(ctx.runId);
      expect(leaseRow).toBeDefined();
      lease1ProviderId = leaseRow!.providerLeaseId!;
      pod1Uid = (leaseRow!.metadata as { podUid?: string }).podUid!;
      pod1EmptyDir = f.cluster.podsByLeaseId.get(lease1ProviderId)!.emptyDir;
      f.timeline.push(`dispatch:${ctx.runId}:${lease1ProviderId}`);

      const prepared = await prepareAdapterExecutionTargetRuntime({
        target,
        runId: ctx.runId,
        adapterKey: "codex_local",
        workspaceLocalDir: f.hostRepo,
        workspaceRemoteDir: target.remoteCwd,
        syncWorkspace: true,
      });
      const pod1WorkspaceDir = prepared.workspaceRemoteDir!;
      readySentinel = path.join(pod1WorkspaceDir, ".mid-run-ready");
      run1StartedResolve();

      try {
        const proc = await target.runner!.execute({
          command: "sh",
          args: [
            "-c",
            [
              'git config user.name "Integration Agent"',
              'git config user.email "agent@example.test"',
              'printf "mid-run-unpushed-commit\\n" >> app.txt',
              "git add app.txt",
              'git commit -m "feat: unpushed progress before pod preemption"',
              'mkdir -p notes && printf "uncommitted-scratch-note\\n" > notes/wip.txt',
              `touch "${readySentinel}"`,
              "exec sleep 60",
            ].join(" && "),
          ],
          cwd: pod1WorkspaceDir,
          env: {},
          timeoutMs: 30_000,
          onLog: ctx.onLog,
        });
        return {
          exitCode: proc.exitCode,
          signal: proc.signal,
          timedOut: proc.timedOut,
          errorCode: proc.errorCode,
        };
      } finally {
        // Must succeed while heartbeatService still holds Lease 1 (preStop held
        // container). A regression that released the pod before workspace export
        // would wipe pod1EmptyDir and fail this call.
        await prepared.restoreWorkspace();
        f.timeline.push(`workspace_export:${lease1ProviderId}`);
      }
    });

    // Run 2 (promoted and started automatically by registerRunDispatchWork):
    // stages the recovered host repo into Pod 2's fresh emptyDir, asserts both
    // the unpushed commit and uncommitted file survived pod loss, adds a
    // continuation commit, exports it, and completes cleanly.
    adapterExecute.mockImplementationOnce(async (ctx) => {
      dispatchedRunIds.push(ctx.runId);
      const target = requireSandboxTarget(ctx.executionTarget);
      const leaseRow = await f.leaseOf(ctx.runId);
      expect(leaseRow).toBeDefined();
      const lease2ProviderId = leaseRow!.providerLeaseId!;
      f.timeline.push(`dispatch:${ctx.runId}:${lease2ProviderId}`);

      const prepared = await prepareAdapterExecutionTargetRuntime({
        target,
        runId: ctx.runId,
        adapterKey: "codex_local",
        workspaceLocalDir: f.hostRepo,
        workspaceRemoteDir: target.remoteCwd,
        syncWorkspace: true,
      });
      try {
        const proc = await target.runner!.execute({
          command: "sh",
          args: [
            "-c",
            [
              `test "$(git rev-parse HEAD)" = "${expectedRecoveredSha}"`,
              'grep -qx "mid-run-unpushed-commit" app.txt',
              'test "$(cat notes/wip.txt)" = "uncommitted-scratch-note"',
              'git config user.name "Integration Agent"',
              'git config user.email "agent@example.test"',
              'printf "continued-on-new-lease\\n" >> app.txt',
              "git add app.txt",
              'git commit -m "feat: completed on new sandbox lease"',
            ].join(" && "),
          ],
          cwd: prepared.workspaceRemoteDir!,
          env: {},
          timeoutMs: 15_000,
          onLog: ctx.onLog,
        });
        expect(proc.exitCode, proc.stderr).toBe(0);
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issueId));
        return {
          exitCode: proc.exitCode,
          signal: proc.signal,
          timedOut: proc.timedOut,
        };
      } finally {
        await prepared.restoreWorkspace();
        f.timeline.push(`workspace_export:${lease2ProviderId}`);
      }
    });

    // ── Start Run 1 through the production heartbeat entry point ──
    const run1 = await f.heartbeat.wakeup(f.agentId, {
      source: "assignment",
      triggerDetail: "manual",
      contextSnapshot: { issueId: f.issueId, projectId: f.projectId },
    });
    expect(run1).not.toBeNull();

    // Wait until Run 1's process inside Pod 1 has committed + written scratch file,
    // then delete Pod 1 mid-run (graceful preemption: preStop stops run, holds container).
    await run1Started;
    await waitForFile(readySentinel);
    f.cluster.gracefullyDeletePod(lease1ProviderId);

    // Wait for heartbeatService to finish Run 1 (export -> completeRun -> release lease).
    await vi.waitFor(
      async () => {
        const settled = await f.heartbeat.getRun(run1!.id);
        expect(settled?.status).toBe("failed");
      },
      { timeout: 60_000 },
    );
    await f.heartbeat.drainActiveRunExecutions();

    // Assert Run 1 settled as `sandbox_lost` (NOT `adapter_failed`) and heartbeat
    // exported the workspace BEFORE releasing Lease 1 (which wiped Pod 1's emptyDir).
    const settledRun1 = (await f.heartbeat.getRun(run1!.id))!;
    expect(settledRun1).toMatchObject({ status: "failed", errorCode: SANDBOX_LOST_CODE });

    const persistedLease1 = (await f.leaseOf(run1!.id))!;
    expect(persistedLease1).toMatchObject({ status: "failed", cleanupStatus: "success" });
    expect(existsSync(pod1EmptyDir)).toBe(false);

    const export1Idx = f.timeline.indexOf(`workspace_export:${lease1ProviderId}`);
    const release1Idx = f.timeline.indexOf(`release:${lease1ProviderId}:destroyed`);
    expect(export1Idx).toBeGreaterThan(-1);
    expect(release1Idx).toBeGreaterThan(export1Idx);

    // Verify host workspace immediately has BOTH the unpushed git commit and uncommitted file.
    expectedRecoveredSha = git(f.hostRepo, "rev-parse", "HEAD");
    expect(expectedRecoveredSha).not.toBe(f.baseSha);
    expect(git(f.hostRepo, "log", "-1", "--pretty=%s")).toBe("feat: unpushed progress before pod preemption");
    expect(readFileSync(path.join(f.hostRepo, "app.txt"), "utf8")).toBe("base-line\nmid-run-unpushed-commit\n");
    expect(readFileSync(path.join(f.hostRepo, "notes", "wip.txt"), "utf8")).toBe("uncommitted-scratch-note\n");

    // Assert heartbeat scheduled Run 2 on `sandbox_lost_wait`.
    let scheduledRun2: typeof heartbeatRuns.$inferSelect | undefined;
    await vi.waitFor(async () => {
      [scheduledRun2] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run1!.id));
      expect(scheduledRun2?.status).toBe("scheduled_retry");
    }, { timeout: 15_000 });
    expect(scheduledRun2).toMatchObject({
      status: "scheduled_retry",
      scheduledRetryReason: SANDBOX_LOST_RETRY.retryReason,
      scheduledRetryAttempt: 1,
      issueId: f.issueId,
    });
    expect(scheduledRun2!.contextSnapshot).toMatchObject({
      wakeReason: SANDBOX_LOST_RETRY.wakeReason,
    });
    expect(scheduledRun2!.wakeupRequestId).toBeTruthy();
    const [retryWake] = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, scheduledRun2!.wakeupRequestId!));
    expect(retryWake).toBeDefined();

    // ── Make the capacity-waiting retry due and let registerRunDispatchWork promote & start Run 2 ──
    await f.triggerDueRetry(scheduledRun2!.id);

    await vi.waitFor(
      async () => {
        const settled2 = await f.heartbeat.getRun(scheduledRun2!.id);
        expect(settled2?.status).toBe("succeeded");
      },
      { timeout: 60_000 },
    );
    await drainHeartbeatRunsToQuiescence(db, f.heartbeat);

    // Assert production dispatch ran Run 1 -> Run 2 automatically on a brand-new lease & pod UID.
    expect(dispatchedRunIds).toEqual([run1!.id, scheduledRun2!.id]);
    const persistedLease2 = (await f.leaseOf(scheduledRun2!.id))!;
    expect(persistedLease2).toMatchObject({ status: "released", cleanupStatus: "success" });
    expect(persistedLease2.id).not.toBe(persistedLease1.id);
    expect(persistedLease2.providerLeaseId).not.toBe(lease1ProviderId);
    const pod2Uid = (persistedLease2.metadata as { podUid?: string }).podUid!;
    expect(pod2Uid).not.toBe(pod1Uid);

    // Assert strict end-to-end phase ordering across both runs.
    const acquire1Idx = f.timeline.indexOf(`acquire:${lease1ProviderId}`);
    const delete1Idx = f.timeline.indexOf(`pod_deleted:${lease1ProviderId}`);
    const acquire2Idx = f.timeline.indexOf(`acquire:${persistedLease2.providerLeaseId}`);
    const export2Idx = f.timeline.indexOf(`workspace_export:${persistedLease2.providerLeaseId}`);
    const release2Idx = f.timeline.indexOf(`release:${persistedLease2.providerLeaseId}:destroyed`);
    expect(acquire1Idx).toBeGreaterThan(-1);
    expect(delete1Idx).toBeGreaterThan(acquire1Idx);
    expect(export1Idx).toBeGreaterThan(delete1Idx);
    expect(release1Idx).toBeGreaterThan(export1Idx);
    expect(acquire2Idx).toBeGreaterThan(release1Idx);
    expect(export2Idx).toBeGreaterThan(acquire2Idx);
    expect(release2Idx).toBeGreaterThan(export2Idx);

    // Final host git history contains baseline -> Run 1's unpushed commit -> Run 2's completion commit.
    const subjects = git(f.hostRepo, "log", "--pretty=%s", "-3").split("\n");
    expect(subjects).toEqual([
      "feat: completed on new sandbox lease",
      "feat: unpushed progress before pod preemption",
      "chore: initial baseline",
    ]);
    expect(readFileSync(path.join(f.hostRepo, "app.txt"), "utf8")).toBe(
      "base-line\nmid-run-unpushed-commit\ncontinued-on-new-lease\n",
    );
    expect(readFileSync(path.join(f.hostRepo, "notes", "wip.txt"), "utf8")).toBe("uncommitted-scratch-note\n");
    expect(coordinatorErrors).toEqual([]);
  }, 150_000);

  it("refuses controller-replaced same-name pods on reusable-lease resume and mid-run exec, preserves the failure budget, and completes the automatic retry on a fresh lease", async () => {
    const f = await setupEnvironment({ reuseLease: true, issuePrefix: "PLR2" });
    const dispatchedRunIds: string[] = [];
    let lease2ProviderId = "";
    let pod2Uid = "";
    let replacementUid2 = "";

    // Turn 0: succeeds on reusable Lease 1 so Lease 1 is returned to the reusable pool (`status: "released"`).
    adapterExecute.mockImplementationOnce(async (ctx) => {
      dispatchedRunIds.push(ctx.runId);
      const target = requireSandboxTarget(ctx.executionTarget);
      const proc = await target.runner!.execute({
        command: "sh",
        args: ["-c", "echo warm-seed-turn"],
        cwd: target.remoteCwd,
        env: {},
        timeoutMs: 10_000,
        onLog: ctx.onLog,
      });
      expect(proc.exitCode).toBe(0);
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issueId));
      return { exitCode: 0, signal: null, timedOut: false };
    });

    const run0 = await f.heartbeat.wakeup(f.agentId, {
      source: "assignment",
      triggerDetail: "manual",
      contextSnapshot: { issueId: f.issueId, projectId: f.projectId },
    });
    expect(run0).not.toBeNull();
    await vi.waitFor(async () => expect((await f.heartbeat.getRun(run0!.id))?.status).toBe("succeeded"), {
      timeout: 30_000,
    });
    await drainHeartbeatRunsToQuiescence(db, f.heartbeat);

    const lease1 = (await f.leaseOf(run0!.id))!;
    const lease1ProviderId = lease1.providerLeaseId!;
    const pod1Uid = (lease1.metadata as { podUid?: string }).podUid!;
    expect(lease1).toMatchObject({ status: "released", cleanupStatus: "success", leasePolicy: "reuse_by_environment" });

    // Between turns, the controller abruptly replaces Pod 1 under the SAME name with an empty replacement pod.
    const replacementUid1 = f.cluster.abruptlyReplacePodWithSameName(lease1ProviderId);
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issueId));

    // Turn 1: heartbeatService attempts to resume reusable Lease 1 -> provider refuses the replaced UID ->
    // server destroys Lease 1 and provisions fresh Lease 2. Then mid-run on Lease 2, the controller abruptly
    // replaces Pod 2 under the same name -> runner refuses exec (`execCalls === 0`) and returns `sandbox_lost`.
    adapterExecute.mockImplementationOnce(async (ctx) => {
      dispatchedRunIds.push(ctx.runId);
      const target = requireSandboxTarget(ctx.executionTarget);
      const leaseRow = (await f.leaseOf(ctx.runId))!;
      lease2ProviderId = leaseRow.providerLeaseId!;
      pod2Uid = (leaseRow.metadata as { podUid?: string }).podUid!;

      replacementUid2 = f.cluster.abruptlyReplacePodWithSameName(lease2ProviderId);

      const proc = await target.runner!.execute({
        command: "sh",
        args: ["-c", "echo should-not-run-in-replacement"],
        cwd: target.remoteCwd,
        env: {},
        timeoutMs: 10_000,
        onLog: ctx.onLog,
      });
      expect(proc.exitCode).toBeNull();
      expect(proc.errorCode).toBe(SANDBOX_LOST_CODE);
      expect(f.cluster.podsByLeaseId.get(lease2ProviderId)!.execCalls).toBe(0);
      return {
        exitCode: proc.exitCode,
        signal: proc.signal,
        timedOut: proc.timedOut,
        errorCode: proc.errorCode,
      };
    });

    // Turn 2 (promoted & started automatically by registerRunDispatchWork): runs on fresh Lease 3 and succeeds.
    adapterExecute.mockImplementationOnce(async (ctx) => {
      dispatchedRunIds.push(ctx.runId);
      const target = requireSandboxTarget(ctx.executionTarget);
      const proc = await target.runner!.execute({
        command: "sh",
        args: ["-c", "echo recovered-on-lease-3"],
        cwd: target.remoteCwd,
        env: {},
        timeoutMs: 10_000,
        onLog: ctx.onLog,
      });
      expect(proc.exitCode).toBe(0);
      expect(proc.stdout.trim()).toBe("recovered-on-lease-3");
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issueId));
      return { exitCode: 0, signal: null, timedOut: false };
    });

    // Exhaust the 2 transient failure retries beforehand to prove sandbox_lost_wait
    // uses its own capacity-waiting lane without spending the failure budget.
    const run1 = await f.heartbeat.wakeup(f.agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      contextSnapshot: {
        issueId: f.issueId,
        projectId: f.projectId,
        executionRetryAccounting: { version: 1, failureRetries: 2, maxTurnContinuations: 0 },
      },
    });
    expect(run1).not.toBeNull();

    await vi.waitFor(async () => expect((await f.heartbeat.getRun(run1!.id))?.status).toBe("failed"), {
      timeout: 30_000,
    });
    await f.heartbeat.drainActiveRunExecutions();

    // Assert Lease 1's replaced pod was refused on resume and destroyed before Lease 2 was acquired.
    expect(f.cluster.resumeAttempts).toContainEqual(
      expect.objectContaining({
        providerLeaseId: lease1ProviderId,
        expectedPodUid: pod1Uid,
        outcome: expect.stringContaining(`was replaced (uid ${pod1Uid} -> ${replacementUid1})`),
      }),
    );
    expect(f.cluster.destroyedLeaseIds).toContain(lease1ProviderId);
    expect(lease2ProviderId).not.toBe(lease1ProviderId);
    expect(pod2Uid).not.toBe(pod1Uid);
    expect(pod2Uid).not.toBe(replacementUid1);

    // Assert Turn 1 settled as `sandbox_lost` and scheduled Turn 2 on `sandbox_lost_wait`
    // without charging transient `failureRetries`.
    expect(await f.heartbeat.getRun(run1!.id)).toMatchObject({ status: "failed", errorCode: SANDBOX_LOST_CODE });
    let scheduledRun2: typeof heartbeatRuns.$inferSelect | undefined;
    await vi.waitFor(async () => {
      [scheduledRun2] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run1!.id));
      expect(scheduledRun2?.status).toBe("scheduled_retry");
    }, { timeout: 15_000 });
    expect(scheduledRun2).toMatchObject({
      status: "scheduled_retry",
      scheduledRetryReason: SANDBOX_LOST_RETRY.retryReason,
      scheduledRetryAttempt: 1,
    });
    expect(scheduledRun2!.contextSnapshot).toMatchObject({
      wakeReason: SANDBOX_LOST_RETRY.wakeReason,
      executionRetryAccounting: { failureRetries: 2 },
    });

    // Trigger automatic promotion + queued-run startup through registerRunDispatchWork.
    await f.triggerDueRetry(scheduledRun2!.id);

    await vi.waitFor(async () => expect((await f.heartbeat.getRun(scheduledRun2!.id))?.status).toBe("succeeded"), {
      timeout: 45_000,
    });
    await drainHeartbeatRunsToQuiescence(db, f.heartbeat);

    expect(dispatchedRunIds).toEqual([run0!.id, run1!.id, scheduledRun2!.id]);
    const lease3 = (await f.leaseOf(scheduledRun2!.id))!;
    expect(lease3.id).not.toBe(lease1.id);
    expect(lease3.providerLeaseId).not.toBe(lease1ProviderId);
    expect(lease3.providerLeaseId).not.toBe(lease2ProviderId);
    const pod3Uid = (lease3.metadata as { podUid?: string }).podUid!;
    expect(pod3Uid).not.toBe(pod1Uid);
    expect(pod3Uid).not.toBe(replacementUid1);
    expect(pod3Uid).not.toBe(pod2Uid);
    expect(pod3Uid).not.toBe(replacementUid2);
    expect(coordinatorErrors).toEqual([]);
  }, 150_000);
});
