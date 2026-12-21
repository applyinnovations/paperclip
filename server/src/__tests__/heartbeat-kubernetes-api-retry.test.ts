import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runAdapterExecutionTargetShellCommand } from "@paperclipai/adapter-utils/execution-target";
import {
  agents,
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
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { remoteExecutionHasStopped } from "../services/remote-execution-termination.ts";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.ts";

// Only the external Kubernetes provider (the plugin worker) and the agent CLI
// are stubbed. The agent turn runs its command through the real sandbox
// runner, so an API outage reaches the heartbeat the way it does in production.
const adapterExecute = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({ type: "claude_local", execute: adapterExecute, supportsLocalAgentJwt: false }),
  findActiveServerAdapter: () => ({ type: "claude_local", execute: adapterExecute, supportsLocalAgentJwt: false }),
  runningProcesses: new Map(),
}));

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping Kubernetes API retry heartbeat tests: ${support.reason ?? "unsupported environment"}`);
}

/** How the provider answers a lease release or destroy. */
type TerminationMode =
  /** The API server is down: every call fails at the connection level. */
  | "api_down"
  /** The delete was accepted, but the pod is still terminating at the deadline: no receipt. */
  | "still_terminating"
  /** The sandbox is confirmed gone. */
  | "confirmed";

const SESSION = "saved-claude-session";

suite("heartbeat retry after the Kubernetes API became unavailable mid-exec", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService> | null = null;
  const tempRoots: string[] = [];

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("heartbeat-kubernetes-api-retry");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterEach(async () => {
    vi.useRealTimers();
    if (heartbeat) await drainHeartbeatRunsToQuiescence(db, heartbeat);
    heartbeat = null;
    adapterExecute.mockReset();
    for (const root of tempRoots.splice(0)) await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  /**
   * A task on a Kubernetes sandbox whose agent already saved a conversation in
   * an earlier turn, then started a new turn that is about to lose the API.
   */
  async function interruptedTask(input: { releaseWhenInterrupted: TerminationMode }) {
    const companyId = randomUUID(), projectId = randomUUID(), workspaceId = randomUUID(), environmentId = randomUUID();
    const pluginId = randomUUID(), pluginKey = `test.k8s.${pluginId}`, agentId = randomUUID(), issueId = randomUUID();
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-k8s-api-retry-")); tempRoots.push(root);
    const podRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-k8s-api-retry-pod-")); tempRoots.push(podRoot);

    const provider = { apiAvailable: true, termination: "confirmed" as TerminationMode };
    let leaseCounter = 0;
    const timeline: string[] = [];
    const refused = () => Object.assign(new Error("connect ECONNREFUSED 10.96.0.1:443"), { code: "ECONNREFUSED" });
    const call = vi.fn(async (_pluginId: string, method: string, payload: Record<string, unknown>) => {
      if (method === "environmentAcquireLease") {
        if (!provider.apiAvailable) throw refused();
        leaseCounter += 1;
        timeline.push(`acquire:sandbox-${leaseCounter}`);
        return { providerLeaseId: `sandbox-${leaseCounter}`, metadata: { remoteCwd: podRoot } };
      }
      if (method === "environmentReleaseLease" || method === "environmentDestroyLease") {
        const providerLeaseId = String(payload.providerLeaseId);
        const mode: TerminationMode = provider.apiAvailable ? provider.termination : "api_down";
        timeline.push(`${method === "environmentReleaseLease" ? "release" : "destroy"}:${providerLeaseId}:${mode}`);
        if (mode === "api_down") throw refused();
        if (mode === "still_terminating") return undefined;
        return { providerLeaseId, state: "destroyed" };
      }
      if (method === "environmentRealizeWorkspace") return { cwd: podRoot };
      if (method === "environmentExecute") {
        if (!provider.apiAvailable) {
          // The Kubernetes provider's result for an exec that could not reach
          // the API server (plugin.ts `kubernetesApiUnavailableResult`).
          timeline.push(`exec:refused`);
          return { exitCode: null, timedOut: true, stdout: "", stderr: "connect ECONNREFUSED 10.96.0.1:443",
            errorCode: "kubernetes_api_unavailable", metadata: { kubernetesApiUnavailable: { errno: "ECONNREFUSED" } } };
        }
        // The pod: run the command in a local directory standing in for it.
        const result = spawnSync(String(payload.command), (payload.args as string[] | undefined) ?? [], {
          cwd: typeof payload.cwd === "string" ? payload.cwd : podRoot,
          env: { ...process.env, ...(payload.env as Record<string, string> | undefined) },
          input: typeof payload.stdin === "string" ? payload.stdin : undefined, encoding: "utf8", timeout: 30_000,
        });
        return { exitCode: result.status ?? 1, timedOut: false, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
      }
      throw new Error(`Unexpected provider call: ${method}`);
    });
    const supportedMethods = ["environmentAcquireLease", "environmentReleaseLease", "environmentDestroyLease",
      "environmentExecute", "environmentRealizeWorkspace"];
    const workerManager = { isRunning: (id: string) => id === pluginId, getWorker: () => ({ supportedMethods }), call } as unknown as PluginWorkerManager;

    await db.insert(authUsers).values({ id: `owner-${companyId}`, name: "Owner", email: `${companyId}@example.test`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Kubernetes API retry",
      issuePrefix: `K${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, defaultResponsibleUserId: `owner-${companyId}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: `owner-${companyId}`,
      status: "active", membershipRole: "owner" });
    await db.insert(projects).values({ id: projectId, companyId, name: "Sandbox project", status: "active" });
    await db.insert(projectWorkspaces).values({ id: workspaceId, companyId, projectId, name: "Primary", cwd: root, isPrimary: true });
    await db.insert(plugins).values({ id: pluginId, pluginKey, packageName: "@test/k8s", version: "1.0.0", apiVersion: 1,
      categories: ["automation"], status: "ready", installOrder: 1, manifestJson: { id: pluginKey, apiVersion: 1, version: "1.0.0",
        displayName: "Kubernetes", description: "Kubernetes sandbox provider fixture", author: "Paperclip", categories: ["automation"],
        capabilities: ["environment.drivers.register"], entrypoints: { worker: "dist/worker.js" },
        environmentDrivers: [{ driverKey: "kubernetes", kind: "sandbox_provider", displayName: "Kubernetes", configSchema: { type: "object" } }] } } as any);
    await db.insert(environments).values({ id: environmentId, name: `Kubernetes ${environmentId}`, driver: "sandbox", status: "active",
      config: { provider: "kubernetes", image: "fake:test", reuseLease: false } });
    await db.insert(agents).values({ id: agentId, companyId, name: "Engineer", role: "engineer", status: "idle",
      adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, defaultEnvironmentId: environmentId, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, projectId, projectWorkspaceId: workspaceId, title: "Long task",
      status: "in_progress", responsibleUserId: `owner-${companyId}`, assigneeAgentId: agentId });

    // An agent turn: one CLI command in the sandbox through the real runner.
    // A finished turn closes the issue so no follow-up wake is queued.
    type TurnInput = { runId: string; executionTarget?: unknown; runtime?: { sessionId?: string | null } };
    const turn = async (input: TurnInput) => {
      timeline.push(`dispatch:${input.runId}`);
      const result = await runAdapterExecutionTargetShellCommand(input.runId, input.executionTarget as never,
        "true", { cwd: podRoot, env: {}, timeoutSec: 30 });
      if (result.exitCode !== 0) throw new Error(`agent CLI exited ${String(result.exitCode)}`);
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
      return { exitCode: 0, signal: null, timedOut: false, sessionParams: { sessionId: SESSION },
        sessionDisplayId: SESSION, provider: "anthropic", model: "test-model" };
    };
    adapterExecute.mockImplementation(turn);

    heartbeat = heartbeatService(db, { pluginWorkerManager: workerManager });
    const hb = heartbeat;

    // An earlier turn saves the conversation the interrupted turn continues.
    const earlier = await hb.wakeup(agentId, { source: "assignment", triggerDetail: "manual", contextSnapshot: { issueId } });
    await vi.waitFor(async () => expect((await hb.getRun(earlier!.id))?.status).toBe("succeeded"), { timeout: 15_000 });
    await drainHeartbeatRunsToQuiescence(db, hb);
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId));
    const dispatchedBefore = adapterExecute.mock.calls.length;

    // The in-flight turn: the API server goes down while its CLI runs. The
    // executor's own release then gets the answer this scenario names.
    adapterExecute.mockImplementationOnce(async (turnInput: TurnInput) => {
      provider.apiAvailable = false;
      try {
        return await turn(turnInput);
      } finally {
        provider.apiAvailable = input.releaseWhenInterrupted !== "api_down";
        if (input.releaseWhenInterrupted !== "api_down") provider.termination = input.releaseWhenInterrupted;
      }
    });
    const original = await hb.wakeup(agentId, { source: "on_demand", triggerDetail: "manual", contextSnapshot: { issueId } });
    await vi.waitFor(async () => expect((await hb.getRun(original!.id))?.status).toBe("failed"), { timeout: 15_000 });
    await hb.drainActiveRunExecutions();

    const leaseOf = async (runId: string) => (await db.select().from(environmentLeases).where(and(
      eq(environmentLeases.companyId, companyId), eq(environmentLeases.heartbeatRunId, runId),
    )))[0];
    const originalLease = (await leaseOf(original!.id))!;
    return {
      hb, companyId, issueId, provider, timeline, original: (await hb.getRun(original!.id))!, originalLease,
      sandbox: originalLease.providerLeaseId!, leaseOf,
      dispatched: () => adapterExecute.mock.calls.slice(dispatchedBefore).map(([call]) => call.runId as string),
      dispatchInput: (runId: string) => adapterExecute.mock.calls.find(([call]) => call.runId === runId)![0] as TurnInput,
      turn,
      stopped: (runId: string) => remoteExecutionHasStopped(db, companyId, runId),
      dueNow: async (runId: string) => {
        await db.update(heartbeatRuns).set({ scheduledRetryAt: new Date(Date.now() - 1000) }).where(eq(heartbeatRuns.id, runId));
        await hb.promoteDueScheduledRetries();
        await hb.resumeQueuedRuns();
      },
      successorOf: async (runId: string) => {
        let successor: typeof heartbeatRuns.$inferSelect | undefined;
        await vi.waitFor(async () => {
          [successor] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
          expect(successor?.status).toBe("scheduled_retry");
        }, { timeout: 10_000 });
        return successor!;
      },
      /** The next dispatch records whether the original sandbox was confirmed stopped at that moment. */
      recordStoppedAtNextDispatch: () => {
        const observed = { stopped: null as boolean | null };
        adapterExecute.mockImplementationOnce(async (turnInput: TurnInput) => {
          observed.stopped = await remoteExecutionHasStopped(db, companyId, original!.id);
          return turn(turnInput);
        });
        return observed;
      },
    };
  }

  function expectSuccessorContinuesSavedSession(
    task: Awaited<ReturnType<typeof interruptedTask>>, successorId: string, successorLease: { executionWorkspaceId: string | null },
  ) {
    expect(task.dispatchInput(successorId).runtime).toMatchObject({ sessionId: SESSION });
    expect(successorLease.executionWorkspaceId).toBe(task.originalLease.executionWorkspaceId);
    expect(task.originalLease.executionWorkspaceId).toEqual(expect.any(String));
  }

  it("holds the retry while the interrupted sandbox's release is refused and dispatches only after cleanup records its termination", async () => {
    const task = await interruptedTask({ releaseWhenInterrupted: "api_down" });
    expect(task.original).toMatchObject({ status: "failed", errorCode: "kubernetes_api_unavailable", sessionIdBefore: SESSION });
    expect(task.timeline).toContain("exec:refused");
    expect(task.timeline).toContain(`release:${task.sandbox}:api_down`);
    // The refused release leaves the sandbox for the cleanup reaper.
    expect(task.originalLease).toMatchObject({ status: "pending_cleanup", cleanupStatus: "failed" });
    expect(await task.stopped(task.original.id)).toBe(false);

    const retry = await task.successorOf(task.original.id);
    expect(retry).toMatchObject({ scheduledRetryAttempt: 1, scheduledRetryReason: "transient_failure", sessionIdBefore: SESSION });
    const expectHeld = async () => {
      await task.dueNow(retry.id);
      await task.hb.drainActiveRunExecutions();
      expect(await task.hb.getRun(retry.id)).toMatchObject({ status: "scheduled_retry", scheduledRetryAttempt: 1,
        resultJson: expect.objectContaining({ executionWait: expect.objectContaining({ runId: task.original.id }) }) });
      expect(task.dispatched()).toEqual([task.original.id]);
      expect(await task.leaseOf(retry.id)).toBeUndefined();
    };
    // Due while the API is down: held without dispatch or a spent attempt.
    await expectHeld();
    await task.hb.sweepPendingCleanupLeases({ backoffMs: 0 });
    expect(task.timeline.filter(entry => entry === `destroy:${task.sandbox}:api_down`)).toHaveLength(1);
    expect(await task.stopped(task.original.id)).toBe(false);
    await expectHeld();

    // The API returns. The reaper's next attempt (after its 30s cooldown)
    // records the provider termination; only then does the retry dispatch.
    task.provider.apiAvailable = true;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 31_000);
    await task.hb.sweepPendingCleanupLeases({ backoffMs: 0 });
    vi.useRealTimers();
    expect(await task.stopped(task.original.id)).toBe(true);
    const observed = task.recordStoppedAtNextDispatch();
    await task.dueNow(retry.id);
    await vi.waitFor(async () => expect((await task.hb.getRun(retry.id))?.status).toBe("succeeded"), { timeout: 15_000 });
    await task.hb.drainActiveRunExecutions();

    expect(task.dispatched()).toEqual([task.original.id, retry.id]);
    expect(observed.stopped).toBe(true);
    const terminated = task.timeline.indexOf(`destroy:${task.sandbox}:confirmed`);
    expect(terminated).toBeGreaterThan(-1);
    expect(terminated).toBeLessThan(task.timeline.indexOf(`dispatch:${retry.id}`));
    const successorLease = (await task.leaseOf(retry.id))!;
    expect(task.timeline.indexOf(`acquire:${successorLease.providerLeaseId}`)).toBeGreaterThan(terminated);
    expect(await task.hb.getRun(retry.id)).toMatchObject({ sessionIdBefore: SESSION });
    expectSuccessorContinuesSavedSession(task, retry.id, successorLease);
  }, 90_000);

  it("fails a retry in the guard while the released sandbox is unconfirmed, and the next retry re-confirms the original before dispatch", async () => {
    // The release reached the API, but the pod was still terminating at the
    // provider's deadline: the lease is settled without a receipt, so the
    // cleanup gate no longer holds the retry.
    const task = await interruptedTask({ releaseWhenInterrupted: "still_terminating" });
    expect(task.original).toMatchObject({ status: "failed", errorCode: "kubernetes_api_unavailable", sessionIdBefore: SESSION });
    expect(task.originalLease).toMatchObject({ status: "failed", cleanupStatus: "success" });
    expect(task.originalLease.metadata).not.toHaveProperty("remoteExecutionTermination");
    expect(await task.stopped(task.original.id)).toBe(false);

    // First retry, with the API down again: the guard cannot confirm the
    // original sandbox stopped, so it fails before any provider work.
    const firstRetry = await task.successorOf(task.original.id);
    expect(firstRetry).toMatchObject({ scheduledRetryAttempt: 1, sessionIdBefore: SESSION });
    task.provider.apiAvailable = false;
    await task.dueNow(firstRetry.id);
    await vi.waitFor(async () => expect((await task.hb.getRun(firstRetry.id))?.status).toBe("failed"), { timeout: 15_000 });
    await task.hb.drainActiveRunExecutions();
    expect(await task.hb.getRun(firstRetry.id)).toMatchObject({ errorCode: "kubernetes_api_unavailable",
      error: expect.stringContaining(task.original.id) });
    expect(task.timeline).toContain(`destroy:${task.sandbox}:api_down`);
    expect(task.dispatched()).toEqual([task.original.id]);
    expect(await task.leaseOf(firstRetry.id)).toBeUndefined();
    expect(await task.stopped(task.original.id)).toBe(false);

    // Second retry after the API returns: the guard walks past the retry that
    // failed in the guard to the original run, confirms its sandbox gone, and
    // records the receipt before dispatch.
    const secondRetry = await task.successorOf(firstRetry.id);
    expect(secondRetry).toMatchObject({ scheduledRetryAttempt: 2, scheduledRetryReason: "transient_failure", sessionIdBefore: SESSION });
    task.provider.apiAvailable = true;
    task.provider.termination = "confirmed";
    const observed = task.recordStoppedAtNextDispatch();
    await task.dueNow(secondRetry.id);
    await vi.waitFor(async () => expect((await task.hb.getRun(secondRetry.id))?.status).toBe("succeeded"), { timeout: 15_000 });
    await task.hb.drainActiveRunExecutions();

    expect(task.dispatched()).toEqual([task.original.id, secondRetry.id]);
    expect(observed.stopped).toBe(true);
    const terminated = task.timeline.indexOf(`destroy:${task.sandbox}:confirmed`);
    expect(terminated).toBeGreaterThan(-1);
    expect(terminated).toBeLessThan(task.timeline.indexOf(`dispatch:${secondRetry.id}`));
    const successorLease = (await task.leaseOf(secondRetry.id))!;
    expect(task.timeline.indexOf(`acquire:${successorLease.providerLeaseId}`)).toBeGreaterThan(terminated);
    expect(await task.hb.getRun(secondRetry.id)).toMatchObject({ sessionIdBefore: SESSION });
    expectSuccessorContinuesSavedSession(task, secondRetry.id, successorLease);
  }, 90_000);
});
