/**
 * APP-2709 (APP-2679 slice 4 / ADR-2587 D2 gate): End-to-end integration test
 * proving mid-run sandbox pod deletion recovers without manual intervention.
 *
 * Exercises the real production server + adapter-utils + plugin-sdk + Postgres
 * layers together:
 *  - Real embedded PostgreSQL database (`startRecoveryPostgres`)
 *  - Real `@paperclipai/plugin-sdk` JSON-RPC worker host (`startWorkerRpcHost`)
 *    implementing the Kubernetes `sandbox-cr` pod-UID / `preStop` contract
 *    backed by real per-pod ephemeral `emptyDir` directories and real OS
 *    child processes
 *  - Real `environmentRuntimeService` + `environmentRunOrchestrator`
 *  - Real `prepareAdapterExecutionTargetRuntime` + `restoreWorkspace`
 *    (`@paperclipai/adapter-utils`: real git-bundle & file staging + export)
 *  - Real `createHeartbeatRunCompletion` + `createHeartbeatRetries` +
 *    `createRunDispatch` (classification, `sandbox_lost_wait` retry lane,
 *    due-retry promotion, and lease replacement)
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentLeases,
  environments,
  heartbeatRuns,
  issues,
  plugins,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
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
import { createRunDispatch } from "../modules/run-dispatch/index.js";
import { evaluateAgentInvokabilityFromDb } from "../services/agent-invokability.js";
import { environmentRunOrchestrator } from "../services/environment-run-orchestrator.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createHeartbeatLifecycle, type HeartbeatLifecycleDependencies } from "../services/heartbeat/run-lifecycle.js";
import {
  createHeartbeatRunCompletion,
  type CompleteHeartbeatRunInput,
  type HeartbeatRunCompletionDependencies,
} from "../services/heartbeat/run-completion.js";
import { createHeartbeatRunPreparation } from "../services/heartbeat/run-preparation.js";
import { createHeartbeatRunState, getAdapterSessionCodec } from "../services/heartbeat/run-state.js";
import { buildEffectiveRunSessionConfigMetadata } from "../services/heartbeat/workspaces.js";
import { createHeartbeatRetries, type HeartbeatRetryDependencies } from "../services/heartbeat/retries.js";
import { SANDBOX_LOST_CODE, SANDBOX_LOST_MARKER, SANDBOX_LOST_RETRY } from "../services/sandbox-lost.js";
import * as usageReceipts from "../services/usage-receipts.js";
import { recoveryPostgresSupport as support, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));

const databaseSuite = support.supported ? describe : describe.skip;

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

async function waitForFile(filePath: string, timeoutMs = 10_000): Promise<void> {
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
function createSandboxClusterFixture(rootDir: string) {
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
        return { providerLeaseId: null, metadata: { expired: true, reason } };
      }
      if (expectedPodUid && pod.podUid !== expectedPodUid) {
        const reason = `Sandbox pod ${pod.podName} was replaced (uid ${expectedPodUid} -> ${pod.podUid})`;
        resumeAttempts.push({ providerLeaseId: params.providerLeaseId, expectedPodUid, outcome: `expired:${reason}` });
        return { providerLeaseId: null, metadata: { expired: true, reason } };
      }
      resumeAttempts.push({ providerLeaseId: params.providerLeaseId, expectedPodUid, outcome: "resumed" });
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

databaseSuite("Sandbox pod loss mid-run recovery integration (APP-2709)", () => {
  let db!: ReturnType<typeof createDb>;
  let stopDb: (() => Promise<void>) | undefined;
  let rootDir = "";
  let stopWorker: (() => void) | undefined;
  let cleanupCluster: (() => void) | undefined;

  beforeAll(async () => {
    vi.spyOn(usageReceipts, "indexPendingUsageReceipts").mockResolvedValue(new Map());
    vi.spyOn(usageReceipts, "recoverPendingRunUsageReceipts").mockResolvedValue([]);
    const started = await startRecoveryPostgres("sandbox-pod-loss-e2e");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    cleanupCluster?.();
    cleanupCluster = undefined;
    stopWorker?.();
    stopWorker = undefined;
    await db.delete(plugins);
    if (rootDir) {
      rmSync(rootDir, { recursive: true, force: true });
      rootDir = "";
    }
  });

  afterAll(async () => {
    await stopDb?.();
    vi.restoreAllMocks();
  });

  async function setupEnvironment(opts: { reuseLease: boolean; issuePrefix: string }) {
    rootDir = mkdtempSync(path.join(tmpdir(), "paperclip-pod-loss-e2e-"));
    chmodSync(rootDir, 0o755);

    const cluster = createSandboxClusterFixture(rootDir);
    cleanupCluster = cluster.cleanupAllProcesses;

    const companyId = randomUUID();
    const agentId = randomUUID();
    const environmentId = randomUUID();
    const localEnvironmentId = randomUUID();
    const pluginId = randomUUID();
    const issueId = randomUUID();
    const run1Id = randomUUID();
    const wake1Id = randomUUID();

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
      isRunning: () => true,
      getWorker: () => ({ supportedMethods }),
      call: (_id: string, method: string, params: unknown) => rpc.call(method, params),
    } as unknown as PluginWorkerManager;

    await db.insert(companies).values({ id: companyId, name: "Pod Loss E2E", issuePrefix: opts.issuePrefix });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Sandbox Engineer",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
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
    const [existingLocalEnv] = await db.select().from(environments).where(eq(environments.driver, "local"));
    const resolvedLocalEnvironmentId = existingLocalEnv?.id ?? localEnvironmentId;
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Prove pod deletion mid-run recovers",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(agentWakeupRequests).values({
      id: wake1Id,
      companyId,
      agentId,
      source: "assignment",
      status: "claimed",
      payload: { issueId },
    });
    await db.insert(heartbeatRuns).values({
      id: run1Id,
      companyId,
      agentId,
      wakeupRequestId: wake1Id,
      invocationSource: "assignment",
      scopeKind: "issue",
      issueId,
      status: "running",
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
    });
    await db.update(issues).set({ executionRunId: run1Id, checkoutRunId: run1Id }).where(eq(issues.id, issueId));

    const envRuntime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    const envOrchestrator = environmentRunOrchestrator(db, { environmentRuntime: envRuntime });

    const state = createHeartbeatRunState(db);
    const lifecycleDeps: HeartbeatLifecycleDependencies = {
      ...state,
      ...createHeartbeatRunPreparation(db),
      issuesSvc: { addComment: vi.fn(), listReviewAttention: vi.fn() },
      recovery: { escalateStrandedAssignedIssue: vi.fn() },
      companySkills: { completeTestRunForIssue: vi.fn() },
      budgets: { getInvocationBlock: vi.fn(async () => null) },
      treeControlSvc: { getActivePauseHoldGate: vi.fn(async () => null) },
      enqueueWakeup: vi.fn(),
      getCurrentUserRedactionOptions: vi.fn(async () => ({ enabled: false })),
      getAgentInvokability: (agent) => evaluateAgentInvokabilityFromDb(db, agent),
      emitTerminalAgentTaskRun: vi.fn(),
      budgetHooks: {},
    };
    const lifecycle = createHeartbeatLifecycle(db, lifecycleDeps);
    const runDispatch = createRunDispatch(db);
    const retryDeps: HeartbeatRetryDependencies = {
      hasCaseHandoffForRun: vi.fn(async () => false),
      getRun: state.getRun,
      getAgent: state.getAgent,
      resolveSessionBeforeForWakeup: state.resolveSessionBeforeForWakeup,
      resolveResponsibleUserIdForRunContext: vi.fn(async () => "board-user"),
      getAgentInvokability: (agent) => evaluateAgentInvokabilityFromDb(db, agent),
      appendRunEvent: vi.fn(async () => undefined),
      escalatePlanApprovalResumeFailureNeedsAttention: vi.fn(async () => null),
      recordPlanApprovalResumeFailureRetry: vi.fn(async () => null),
      setRunStatusIfRunning: lifecycle.setRunStatusIfRunning,
      setWakeupStatus: lifecycle.setWakeupStatus,
      releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
      finalizeAgentStatus: vi.fn(async () => undefined),
      getWorktreeExecutionCutoff: vi.fn(async () => null),
      applyRunDispatchPostCommitEffects: vi.fn(),
      runDispatch,
    };
    const retries = createHeartbeatRetries(db, retryDeps);

    const completionDeps: HeartbeatRunCompletionDependencies = {
      ...state,
      ...lifecycle,
      classifyAndPersistRunLiveness: vi.fn(async (run) => run),
      completeSkillTestRunForHeartbeatOutcome: vi.fn(async () => null),
      refreshContinuationSummaryForRun: vi.fn(async () => null),
      findRunIssueComment: vi.fn(async () => null),
      findLatestCompletedFinalAgentMessage: vi.fn(async () => null),
      finalizeIssueCommentPolicy: vi.fn<HeartbeatRunCompletionDependencies["finalizeIssueCommentPolicy"]>(async () => ({
        outcome: "not_applicable",
        queuedRun: null,
      })),
      handleIssueReviewPathDisposition: vi.fn(async () => undefined),
      handleRunLivenessContinuation: vi.fn(async () => undefined),
      handleSuccessfulRunHandoff: vi.fn(async () => undefined),
      updateRuntimeState: vi.fn(async () => undefined),
      scheduleBoundedRetryForRun: (run, agent, retryOpts) => retries.scheduleBoundedRetryForRun(run, agent, retryOpts),
      scheduleInteractionContinuationInfrastructureRetryIfEligible: vi.fn(async () => null),
      timerClaimWasFirstHeartbeat: vi.fn(() => undefined),
      releaseIssueExecutionAndPromote: vi.fn(async (run) => {
        if (run.issueId) {
          await db
            .update(issues)
            .set({ executionRunId: null })
            .where(eq(issues.id, run.issueId));
        }
      }),
      finalizeAgentStatus: vi.fn(async () => undefined),
      enqueueWakeup: vi.fn(),
      issuesSvc: { addComment: vi.fn() },
      recovery: {
        reconcileLegacyContinuation: vi.fn<
          HeartbeatRunCompletionDependencies["recovery"]["reconcileLegacyContinuation"]
        >(async () => "skipped"),
        reconcileResolvedDependencyWakeBackstop: vi.fn<
          HeartbeatRunCompletionDependencies["recovery"]["reconcileResolvedDependencyWakeBackstop"]
        >(),
      },
      getCurrentUserRedactionOptions: lifecycleDeps.getCurrentUserRedactionOptions,
      budgetHooks: {},
      runLogStore: { finalize: vi.fn(async () => ({ bytes: 128, sha256: "e2e-log-sha", compressed: true })) },
      traceStore: { finalize: vi.fn<HeartbeatRunCompletionDependencies["traceStore"]["finalize"]>(async () => null) },
      processRunCancellationSettlements: new Map(),
      failedProcessRunCancellations: new Map(),
    };
    const completion = createHeartbeatRunCompletion(db, completionDeps);

    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const [run1] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run1Id));

    return {
      rootDir,
      cluster,
      companyId,
      agentId,
      environmentId,
      localEnvironmentId: resolvedLocalEnvironmentId,
      pluginId,
      issueId,
      run1Id,
      agent: agent!,
      run1: run1!,
      envRuntime,
      envOrchestrator,
      retries,
      completion,
      state,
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

  function makeRealizedWorkspace(hostRepo: string) {
    return {
      baseCwd: hostRepo,
      cwd: hostRepo,
      source: "project_primary" as const,
      projectId: null,
      workspaceId: null,
      repoUrl: null,
      repoRef: null,
      strategy: "project_primary" as const,
      branchName: "main",
      worktreePath: null,
      warnings: [],
      created: false,
      branchCreatedByRuntime: false,
    };
  }

  async function buildCompletionInput(params: {
    run: typeof heartbeatRuns.$inferSelect;
    agent: typeof agents.$inferSelect;
    issueId: string;
    stdoutExcerpt: string;
    stderrExcerpt: string;
    adapterResult: CompleteHeartbeatRunInput["adapterResult"];
  }): Promise<CompleteHeartbeatRunInput> {
    const controller = new AbortController();
    return {
      run: params.run,
      agent: params.agent,
      issueId: params.issueId,
      issueRef: null,
      signal: controller.signal,
      output: {
        handle: { store: "local_file", logRef: `e2e-log-${params.run.id}` },
        outputProgressState: { pending: { bytes: params.stderrExcerpt.length } },
        flushOutputProgress: vi.fn(async () => {}),
        stdoutExcerpt: params.stdoutExcerpt,
        stderrExcerpt: params.stderrExcerpt,
      },
      session: {
        runtimeForAdapter: { sessionId: null, sessionDisplayId: null },
        previousSessionParams: null,
        taskKey: params.issueId,
        configuredModel: "test-model",
        sessionConfigMetadata: await buildEffectiveRunSessionConfigMetadata({
          adapterType: params.agent.adapterType,
          effectiveAdapterConfig: {},
          agentRuntimeConfig: {},
          issueOverrides: null,
          workspaceConfig: null,
          environment: null,
          environmentEnv: null,
          projectEnv: null,
          routineEnv: null,
          runtimeSkills: [],
        }),
      },
      readFailureReportSecrets: () => [],
      adapterResult: params.adapterResult,
      sessionCodec: getAdapterSessionCodec(params.agent.adapterType),
      taskSessionForRun: null,
      sessionCompaction: { rotate: false, reason: null },
      configFreshnessResultMetadata: { version: 1 },
      runLedgerScope: {},
      currentUserRedactionOptions: { enabled: false },
      providerTraceCapture: false,
      onProviderTraceFinalized: vi.fn(),
      issueContext: null,
      onLog: vi.fn(async () => {}),
    };
  }

  function requireSandboxTarget(target: AdapterExecutionTarget | null) {
    if (!target || target.kind !== "remote" || target.transport !== "sandbox" || !target.runner) {
      throw new Error(`Expected remote sandbox execution target with runner, got ${target?.kind ?? "null"}`);
    }
    return target;
  }

  it("deletes the sandbox pod mid-run, preserves unpushed workspace work, re-queues on sandbox_lost_wait, acquires a new lease, and finishes the continued run", async () => {
    const f = await setupEnvironment({ reuseLease: false, issuePrefix: "PLR1" });
    const { hostRepo, baseSha } = makeHostGitRepo(f.rootDir);

    // ── Run 1: acquire Lease 1, stage real host git repo into Pod 1's emptyDir ──
    const acquired1 = await f.envOrchestrator.acquireForRun({
      companyId: f.companyId,
      selectedEnvironmentId: f.environmentId,
      localEnvironmentId: f.localEnvironmentId,
      adapterType: "codex_local",
      issueId: f.issueId,
      heartbeatRunId: f.run1Id,
      agentId: f.agentId,
      persistedExecutionWorkspace: null,
      executionWorkspaceSettings: null,
    });
    const lease1ProviderId = acquired1.lease.providerLeaseId!;
    const pod1Uid = (acquired1.lease.metadata as { podUid?: string }).podUid!;
    expect(lease1ProviderId).toMatch(/^pc-e2e-lease-/);
    expect(pod1Uid).toMatch(/^pod-uid-/);

    const realized1 = await f.envOrchestrator.realizeForRun({
      companyId: f.companyId,
      environment: acquired1.environment,
      lease: acquired1.lease,
      adapterType: "codex_local",
      issueId: f.issueId,
      heartbeatRunId: f.run1Id,
      executionWorkspace: makeRealizedWorkspace(hostRepo),
      effectiveExecutionWorkspaceMode: null,
      persistedExecutionWorkspace: null,
    });
    const target1 = requireSandboxTarget(realized1.executionTarget);
    const prepared1 = await prepareAdapterExecutionTargetRuntime({
      target: target1,
      runId: f.run1Id,
      adapterKey: "codex_local",
      workspaceLocalDir: hostRepo,
      workspaceRemoteDir: target1.remoteCwd,
      syncWorkspace: true,
    });
    const runner1 = target1.runner!;
    const pod1WorkspaceDir = prepared1.workspaceRemoteDir!;
    const readySentinel = path.join(pod1WorkspaceDir, ".mid-run-ready");

    // ── Start Run 1's in-flight agent process inside Pod 1 ──
    let run1StreamedStderr = "";
    const run1ExecPromise = runner1.execute({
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
      onLog: async (stream, chunk) => {
        if (stream === "stderr") run1StreamedStderr += chunk;
      },
    });

    await waitForFile(readySentinel);

    // ── Delete Pod 1 mid-run (graceful preemption: preStop stops run, holds container) ──
    f.cluster.gracefullyDeletePod(lease1ProviderId);

    const run1Proc = await run1ExecPromise;
    expect(run1Proc.exitCode).toBeNull();
    expect(run1Proc.timedOut).toBe(false);
    expect(run1Proc.errorCode).toBe(SANDBOX_LOST_CODE);
    expect(run1StreamedStderr).toContain(SANDBOX_LOST_MARKER);
    expect(run1StreamedStderr).toContain("is terminating");

    // ── Run 1 teardown: real restoreWorkspace exports unpushed commit & file from held Pod 1 ──
    await prepared1.restoreWorkspace();

    // Verify host workspace immediately has BOTH the unpushed git commit and uncommitted file.
    const recoveredSha = git(hostRepo, "rev-parse", "HEAD");
    expect(recoveredSha).not.toBe(baseSha);
    expect(git(hostRepo, "log", "-1", "--pretty=%s")).toBe("feat: unpushed progress before pod preemption");
    expect(readFileSync(path.join(hostRepo, "app.txt"), "utf8")).toBe("base-line\nmid-run-unpushed-commit\n");
    expect(readFileSync(path.join(hostRepo, "notes", "wip.txt"), "utf8")).toBe("uncommitted-scratch-note\n");

    // ── Release Lease 1 (ends held pod & wipes Pod 1's emptyDir) ──
    const pod1EmptyDir = f.cluster.podsByLeaseId.get(lease1ProviderId)!.emptyDir;
    const release1 = await f.envOrchestrator.releaseForRun({
      heartbeatRunId: f.run1Id,
      companyId: f.companyId,
      agentId: f.agentId,
      status: "released",
    });
    expect(release1.errors).toEqual([]);
    expect(existsSync(pod1EmptyDir)).toBe(false);

    const [persistedLease1] = await db
      .select()
      .from(environmentLeases)
      .where(eq(environmentLeases.id, acquired1.lease.id));
    expect(persistedLease1).toMatchObject({ status: "released", cleanupStatus: "success" });

    // ── Settle Run 1 through real runCompletion + real retries + real Postgres ──
    await f.completion.completeRun(
      await buildCompletionInput({
        run: f.run1,
        agent: f.agent,
        issueId: f.issueId,
        stdoutExcerpt: run1Proc.stdout,
        stderrExcerpt: run1StreamedStderr,
        adapterResult: {
          exitCode: run1Proc.exitCode,
          signal: run1Proc.signal,
          timedOut: run1Proc.timedOut,
          errorCode: run1Proc.errorCode,
        },
      }),
    );

    // Assert Run 1 settled as `sandbox_lost` (NOT `adapter_failed`) and scheduled Run 2 on `sandbox_lost_wait`.
    const [settledRun1] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.run1Id));
    expect(settledRun1).toMatchObject({ status: "failed", errorCode: SANDBOX_LOST_CODE });

    const [scheduledRun2] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, f.run1Id));
    expect(scheduledRun2).toBeDefined();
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

    // ── Promote Run 2 when the capacity-waiting retry timer becomes due ──
    const dueAt = new Date(scheduledRun2!.scheduledRetryAt!.getTime() + 1_000);
    const promoted = await f.retries.promoteDueScheduledRetries(dueAt);
    expect(promoted.promoted).toBe(1);
    expect(promoted.runIds).toContain(scheduledRun2!.id);

    const [queuedRun2] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, scheduledRun2!.id));
    expect(queuedRun2!.status).toBe("queued");

    // Transition Run 2 to running (simulating queue admission).
    const [run2] = await db
      .update(heartbeatRuns)
      .set({ status: "running", startedAt: dueAt })
      .where(eq(heartbeatRuns.id, scheduledRun2!.id))
      .returning();
    await db.update(issues).set({ executionRunId: run2!.id, checkoutRunId: run2!.id }).where(eq(issues.id, f.issueId));

    // ── Run 2 acquires a BRAND-NEW lease + pod UID + fresh emptyDir ──
    const acquired2 = await f.envOrchestrator.acquireForRun({
      companyId: f.companyId,
      selectedEnvironmentId: f.environmentId,
      localEnvironmentId: f.localEnvironmentId,
      adapterType: "codex_local",
      issueId: f.issueId,
      heartbeatRunId: run2!.id,
      agentId: f.agentId,
      persistedExecutionWorkspace: null,
      executionWorkspaceSettings: null,
    });
    expect(acquired2.lease.id).not.toBe(acquired1.lease.id);
    expect(acquired2.lease.providerLeaseId).not.toBe(lease1ProviderId);
    const pod2Uid = (acquired2.lease.metadata as { podUid?: string }).podUid!;
    expect(pod2Uid).not.toBe(pod1Uid);

    const realized2 = await f.envOrchestrator.realizeForRun({
      companyId: f.companyId,
      environment: acquired2.environment,
      lease: acquired2.lease,
      adapterType: "codex_local",
      issueId: f.issueId,
      heartbeatRunId: run2!.id,
      executionWorkspace: makeRealizedWorkspace(hostRepo),
      effectiveExecutionWorkspaceMode: null,
      persistedExecutionWorkspace: null,
    });
    const target2 = requireSandboxTarget(realized2.executionTarget);
    const prepared2 = await prepareAdapterExecutionTargetRuntime({
      target: target2,
      runId: run2!.id,
      adapterKey: "codex_local",
      workspaceLocalDir: hostRepo,
      workspaceRemoteDir: target2.remoteCwd,
      syncWorkspace: true,
    });
    const runner2 = target2.runner!;
    const pod2WorkspaceDir = prepared2.workspaceRemoteDir!;

    // ── Run 2 verifies Run 1's unpushed commit + uncommitted file exist in Pod 2, then finishes ──
    const run2Proc = await runner2.execute({
      command: "sh",
      args: [
        "-c",
        [
          `test "$(git rev-parse HEAD)" = "${recoveredSha}"`,
          'grep -qx "mid-run-unpushed-commit" app.txt',
          'test "$(cat notes/wip.txt)" = "uncommitted-scratch-note"',
          'git config user.name "Integration Agent"',
          'git config user.email "agent@example.test"',
          'printf "continued-on-new-lease\\n" >> app.txt',
          "git add app.txt",
          'git commit -m "feat: completed on new sandbox lease"',
        ].join(" && "),
      ],
      cwd: pod2WorkspaceDir,
      env: {},
      timeoutMs: 15_000,
    });
    expect(run2Proc.exitCode, run2Proc.stderr).toBe(0);

    await prepared2.restoreWorkspace();
    await f.envOrchestrator.releaseForRun({
      heartbeatRunId: run2!.id,
      companyId: f.companyId,
      agentId: f.agentId,
      status: "released",
    });

    await f.completion.completeRun(
      await buildCompletionInput({
        run: run2!,
        agent: f.agent,
        issueId: f.issueId,
        stdoutExcerpt: run2Proc.stdout,
        stderrExcerpt: run2Proc.stderr,
        adapterResult: { exitCode: 0, signal: null, timedOut: false },
      }),
    );

    const [settledRun2] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run2!.id));
    expect(settledRun2).toMatchObject({ status: "succeeded" });

    // Final host git history contains baseline -> Run 1's unpushed commit -> Run 2's completion commit.
    const subjects = git(hostRepo, "log", "--pretty=%s", "-3").split("\n");
    expect(subjects).toEqual([
      "feat: completed on new sandbox lease",
      "feat: unpushed progress before pod preemption",
      "chore: initial baseline",
    ]);
    expect(readFileSync(path.join(hostRepo, "app.txt"), "utf8")).toBe(
      "base-line\nmid-run-unpushed-commit\ncontinued-on-new-lease\n",
    );
    expect(readFileSync(path.join(hostRepo, "notes", "wip.txt"), "utf8")).toBe("uncommitted-scratch-note\n");
  }, 60_000);

  it("refuses a controller-replaced same-name pod on reusable-lease retry, preserves the failure budget, and provisions a fresh lease", async () => {
    const f = await setupEnvironment({ reuseLease: true, issuePrefix: "PLR2" });
    const { hostRepo } = makeHostGitRepo(f.rootDir);

    // Exhaust the 2 transient failure retries beforehand to prove sandbox_lost_wait
    // uses its own capacity-waiting lane without spending the failure budget.
    const [run1WithSpentTransient] = await db
      .update(heartbeatRuns)
      .set({
        contextSnapshot: {
          issueId: f.issueId,
          wakeReason: "issue_assigned",
          executionRetryAccounting: { version: 1, failureRetries: 2, maxTurnContinuations: 0 },
        },
      })
      .where(eq(heartbeatRuns.id, f.run1Id))
      .returning();

    const acquired1 = await f.envOrchestrator.acquireForRun({
      companyId: f.companyId,
      selectedEnvironmentId: f.environmentId,
      localEnvironmentId: f.localEnvironmentId,
      adapterType: "codex_local",
      issueId: f.issueId,
      heartbeatRunId: f.run1Id,
      agentId: f.agentId,
      persistedExecutionWorkspace: null,
      executionWorkspaceSettings: null,
    });
    const lease1ProviderId = acquired1.lease.providerLeaseId!;
    const pod1Uid = (acquired1.lease.metadata as { podUid?: string }).podUid!;

    const realized1 = await f.envOrchestrator.realizeForRun({
      companyId: f.companyId,
      environment: acquired1.environment,
      lease: acquired1.lease,
      adapterType: "codex_local",
      issueId: f.issueId,
      heartbeatRunId: f.run1Id,
      executionWorkspace: makeRealizedWorkspace(hostRepo),
      effectiveExecutionWorkspaceMode: null,
      persistedExecutionWorkspace: null,
    });
    const target1 = requireSandboxTarget(realized1.executionTarget);
    const runner1 = target1.runner!;

    // Controller abruptly replaces Pod 1 under the SAME name with an empty replacement pod.
    const replacementUid = f.cluster.abruptlyReplacePodWithSameName(lease1ProviderId);

    let run1Stderr = "";
    const lostProc = await runner1.execute({
      command: "sh",
      args: ["-c", "echo should-not-run-in-replacement"],
      cwd: target1.remoteCwd,
      env: {},
      timeoutMs: 10_000,
      onLog: async (stream, chunk) => {
        if (stream === "stderr") run1Stderr += chunk;
      },
    });
    expect(lostProc.exitCode).toBeNull();
    expect(lostProc.errorCode).toBe(SANDBOX_LOST_CODE);
    expect(run1Stderr).toContain(SANDBOX_LOST_MARKER);
    expect(run1Stderr).toContain(`was replaced (uid ${pod1Uid} -> ${replacementUid})`);
    expect(f.cluster.podsByLeaseId.get(lease1ProviderId)!.execCalls).toBe(0);

    // On a reusable-lease environment, releasing Lease 1 marks it released in DB
    // without calling provider release (leaving the Sandbox CR alive with the replaced pod).
    await f.envOrchestrator.releaseForRun({
      heartbeatRunId: f.run1Id,
      companyId: f.companyId,
      agentId: f.agentId,
      status: "released",
    });

    await f.completion.completeRun(
      await buildCompletionInput({
        run: run1WithSpentTransient!,
        agent: f.agent,
        issueId: f.issueId,
        stdoutExcerpt: lostProc.stdout,
        stderrExcerpt: run1Stderr,
        adapterResult: {
          exitCode: lostProc.exitCode,
          signal: lostProc.signal,
          timedOut: lostProc.timedOut,
          errorCode: lostProc.errorCode,
        },
      }),
    );

    const [scheduledRun2] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, f.run1Id));
    expect(scheduledRun2).toMatchObject({
      status: "scheduled_retry",
      scheduledRetryReason: SANDBOX_LOST_RETRY.retryReason,
      scheduledRetryAttempt: 1,
    });
    // Transient failure budget was NOT charged by sandbox_lost_wait.
    expect(scheduledRun2!.contextSnapshot).toMatchObject({
      wakeReason: SANDBOX_LOST_RETRY.wakeReason,
      executionRetryAccounting: { failureRetries: 2 },
    });

    const dueAt = new Date(scheduledRun2!.scheduledRetryAt!.getTime() + 1_000);
    expect((await f.retries.promoteDueScheduledRetries(dueAt)).promoted).toBe(1);
    const [run2] = await db
      .update(heartbeatRuns)
      .set({ status: "running", startedAt: dueAt })
      .where(eq(heartbeatRuns.id, scheduledRun2!.id))
      .returning();

    // Run 2 tries to resume reusable Lease 1 -> provider refuses the replaced UID ->
    // server expires Lease 1 and automatically acquires a fresh Lease 2 on a new pod.
    const acquired2 = await f.envOrchestrator.acquireForRun({
      companyId: f.companyId,
      selectedEnvironmentId: f.environmentId,
      localEnvironmentId: f.localEnvironmentId,
      adapterType: "codex_local",
      issueId: f.issueId,
      heartbeatRunId: run2!.id,
      agentId: f.agentId,
      persistedExecutionWorkspace: null,
      executionWorkspaceSettings: null,
    });
    expect(f.cluster.resumeAttempts).toContainEqual(
      expect.objectContaining({
        providerLeaseId: lease1ProviderId,
        expectedPodUid: pod1Uid,
        outcome: expect.stringContaining(`was replaced (uid ${pod1Uid} -> ${replacementUid})`),
      }),
    );
    expect(f.cluster.destroyedLeaseIds).toContain(lease1ProviderId);
    expect(acquired2.lease.id).not.toBe(acquired1.lease.id);
    expect(acquired2.lease.providerLeaseId).not.toBe(lease1ProviderId);
    const pod2Uid = (acquired2.lease.metadata as { podUid?: string }).podUid!;
    expect(pod2Uid).not.toBe(pod1Uid);
    expect(pod2Uid).not.toBe(replacementUid);
  }, 60_000);
});
