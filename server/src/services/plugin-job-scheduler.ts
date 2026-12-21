import { and, eq, inArray, sql } from "drizzle-orm";
import { pluginJobs, pluginJobRuns, type Db } from "@paperclipai/db";
import { pluginJobStore, type PluginJobStore } from "./plugin-job-store.js";
import type { PluginWorkerManager } from "./plugin-worker-manager.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { registerDeadlineWork } from "./deadline-work.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { parseCron, nextCronTick, validateCron } from "./cron.js";
import { trackIdleWork } from "./task-admission.js";
import { logger } from "../middleware/logger.js";
import {
  SINGLETON_LEADER_SCOPES,
  type SingletonLeaderScope,
  type WithSingletonLeadershipOptions,
} from "./singleton-leader-lease.js";
import type { PaperclipProcessRole } from "./plugin-worker-topology.js";
import {
  currentControllerBootId,
  currentControllerProcessStamp,
} from "./controller-process-identity.js";
import {
  CONTROLLER_LEASE_FENCE_GRACE_MS,
  CONTROLLER_LEASE_TTL_MS,
  proveControllerInstance,
} from "./controller-instance-lease.js";

const PLUGIN_JOB_OWNER_LOG_PREFIX = "[controller:";
const PLUGIN_JOB_OWNER_LOG_SUFFIX = "]";

function formatPluginJobOwnerTag(bootId: string): string {
  return `${PLUGIN_JOB_OWNER_LOG_PREFIX}${bootId}${PLUGIN_JOB_OWNER_LOG_SUFFIX}`;
}

function extractPluginJobOwnerBootId(logs: unknown): string | null {
  if (!Array.isArray(logs)) return null;
  for (const entry of logs) {
    if (
      typeof entry === "string"
      && entry.startsWith(PLUGIN_JOB_OWNER_LOG_PREFIX)
      && entry.endsWith(PLUGIN_JOB_OWNER_LOG_SUFFIX)
    ) {
      const bootId = entry.slice(PLUGIN_JOB_OWNER_LOG_PREFIX.length, -PLUGIN_JOB_OWNER_LOG_SUFFIX.length).trim();
      if (bootId.length > 0) return bootId;
    }
  }
  return null;
}

function postgresErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof record.code === "string") return record.code;
  if (typeof record.cause?.code === "string") return record.cause.code;
  return undefined;
}
import { withDeadline, PluginJobSchedulerDeadlineError, setActivePluginJobScheduler } from "./plugin-job-scheduler-deadlines.js";
export { PluginJobSchedulerDeadlineError, activePluginJobSchedulerDiagnostics } from "./plugin-job-scheduler-deadlines.js";

type Job = typeof pluginJobs.$inferSelect;
type Trigger = "schedule" | "manual" | "retry";
type Coordinator = ReturnType<typeof createDeliveryWorkCoordinator>;

export interface PluginJobSchedulerLeaderGuard {
  withSingletonLeadership<T>(
    scope: SingletonLeaderScope,
    fn: () => Promise<T>,
    options?: WithSingletonLeadershipOptions,
  ): Promise<
    | { acquired: true; value: T }
    | { acquired: false; reason?: string }
  >;
}

export interface PluginJobDispatchGuard {
  processRole?: PaperclipProcessRole;
  leaderGuard?: PluginJobSchedulerLeaderGuard;
  leaderScope?: SingletonLeaderScope;
}

export interface PluginJobSchedulerOptions {
  isBackgroundWorkEnabled?: () => boolean;
  db: Db;
  jobStore: PluginJobStore;
  workerManager: PluginWorkerManager;
  tickIntervalMs?: number;
  jobTimeoutMs?: number;
  settlementTimeoutMs?: number;
  /**
   * Age after which an unresolved (`pending`/`queued`/`running`) `plugin_job_runs`
   * row not owned by this scheduler instance is treated as orphaned (e.g. left
   * behind by a crashed or restarted server process) and marked `failed`.
   * Defaults to `jobTimeoutMs + settlementTimeoutMs + 60_000`.
   */
  staleRunTimeoutMs?: number;
  maxConcurrentJobs?: number;
  /** Optional singleton leader guard gating new scheduled job dispatches. */
  leaderGuard?: PluginJobSchedulerLeaderGuard;
  /** Singleton leader scope name (defaults to `"plugin_scheduled_jobs"`). */
  leaderScope?: SingletonLeaderScope;
  /** Optional process role (`"all" | "web" | "worker"`). `"web"` skips new scheduled dispatches. */
  processRole?: PaperclipProcessRole;
  /**
   * Longest one scheduler tick may take before it is abandoned. A tick that
   * never settles (for example a database call on a connection that stopped
   * answering) would otherwise hold the plugin-schedules delivery queue, so no
   * plugin job ever runs again until the process restarts. Default: 2 minutes.
   */
  tickTimeoutMs?: number;
}
export interface TriggerJobResult { runId: string; jobId: string }
export interface SchedulerJobDiagnostics {
  jobId: string;
  pluginId: string;
  jobKey: string;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastSucceededAt: string | null;
}
export interface SchedulerDiagnostics {
  running: boolean;
  activeJobCount: number;
  activeJobIds: string[];
  tickCount: number;
  lastTickAt: string | null;
  lastTickCompletedAt: string | null;
  tickFailureCount: number;
  tickTimeoutCount: number;
  /** Jobs this process has started since it booted. */
  jobs: SchedulerJobDiagnostics[];
}
export interface PluginJobScheduler {
  start(coordinator: Coordinator): Promise<void>;
  stop(): Promise<void>;
  registerPlugin(pluginId: string): Promise<void>;
  unregisterPlugin(pluginId: string): Promise<void>;
  triggerJob(jobId: string, trigger?: "manual" | "retry"): Promise<TriggerJobResult>;
  tick(signal?: AbortSignal): Promise<void>;
  diagnostics(): SchedulerDiagnostics;
  /**
   * Configures singleton leadership / process-role gating for new scheduled
   * job dispatches without blocking retries of this process's own in-memory
   * `pendingSettlements`.
   */
  setDispatchGuard?(guard: PluginJobDispatchGuard | null): void;
}

function nextCron(schedule: string, now: Date): Date | null {
  return schedule && !validateCron(schedule) ? nextCronTick(parseCron(schedule), now) : null;
}

export function createPluginJobScheduler(options: PluginJobSchedulerOptions): PluginJobScheduler {
  const { db, jobStore, workerManager, tickIntervalMs = 30_000,
    jobTimeoutMs = 5 * 60_000, settlementTimeoutMs = 30_000, maxConcurrentJobs = 10,
    tickTimeoutMs = 2 * 60_000 } = options;
  const staleRunTimeoutMs = options.staleRunTimeoutMs ?? (jobTimeoutMs + settlementTimeoutMs + 60_000);
  // statement_timeout bounds server-side work only. A connection that stops
  // answering leaves the client waiting forever, so every wait that holds a
  // job reservation also has a client-side deadline.
  const databaseWaitMs = settlementTimeoutMs + 15_000;
  const log = logger.child({ service: "plugin-job-scheduler" });
  let dispatchGuard: PluginJobDispatchGuard | null =
    options.leaderGuard || options.processRole
      ? {
          leaderGuard: options.leaderGuard,
          leaderScope: options.leaderScope,
          processRole: options.processRole,
        }
      : null;
  const activeJobs = new Set<string>();
  const pendingSettlements = new Map<string, { persist: () => Promise<void>; running?: Promise<void> }>();
  const inFlight = new Set<Promise<unknown>>();
  const subscriptions = new Map<string, () => void>();
  const unregistered = new Set<string>();
  let worker: ReturnType<typeof registerDeadlineWork> | undefined;
  let staleTimer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let next: number | null = null;
  let tickCount = 0;
  let lastTickAt: Date | null = null;
  let lastTickCompletedAt: Date | null = null;
  let tickFailureCount = 0;
  let tickTimeoutCount = 0;
  let ticking: Promise<void> | undefined;
  // Each tick owns one generation. Only the current, unaborted generation may
  // publish `next`, move the stale-run timer, reap or dispatch, so a timed-out
  // refresh whose reads resolve late cannot overwrite a newer tick's state.
  let tickGeneration = 0;
  const jobHistory = new Map<string, { pluginId: string; jobKey: string; lastStartedAt: Date | null;
    lastFinishedAt: Date | null; lastSucceededAt: Date | null }>();
  const canRun = () => running && options.isBackgroundWorkEnabled?.() !== false;

  function clearStaleTimer() {
    if (staleTimer !== undefined) {
      clearTimeout(staleTimer);
      staleTimer = undefined;
    }
  }

  const MAX_INT32_MS = 2_147_483_647;

  function scheduleStaleWake(atMs: number | null, nowMs: number) {
    clearStaleTimer();
    if (atMs === null || !canRun()) return;
    const delayMs = Math.min(MAX_INT32_MS, Math.max(1, atMs - nowMs));
    staleTimer = setTimeout(() => {
      staleTimer = undefined;
      if (canRun()) worker?.wake();
    }, delayMs);
    staleTimer.unref?.();
  }

  function track<T>(promise: Promise<T>): Promise<T> {
    const tracked = trackIdleWork(promise);
    inFlight.add(tracked);
    void tracked.then(() => inFlight.delete(tracked), () => inFlight.delete(tracked));
    return tracked;
  }

  async function settle(jobId: string) {
    const entry = pendingSettlements.get(jobId);
    if (!entry) return;
    if (!entry.running) {
      const attempt: Promise<void> = entry.persist().finally(() => {
        if (entry.running === attempt) entry.running = undefined;
      });
      entry.running = attempt;
    }
    const attempt = entry.running;
    try {
      await withDeadline(attempt, databaseWaitMs, "plugin job completion write");
    } catch (err) {
      // Release a hung write so the next refresh retries it in a new
      // transaction instead of joining the one that will never finish.
      if (err instanceof PluginJobSchedulerDeadlineError && entry.running === attempt) entry.running = undefined;
      throw err;
    }
    if (pendingSettlements.get(jobId) === entry) pendingSettlements.delete(jobId);
  }

  async function execute(job: Job, runId: string, trigger: Trigger) {
    const startedAt = Date.now();
    const history = jobHistory.get(job.id) ?? { pluginId: job.pluginId, jobKey: job.jobKey,
      lastStartedAt: null, lastFinishedAt: null, lastSucceededAt: null };
    jobHistory.set(job.id, history);
    history.lastStartedAt = new Date(startedAt);
    let error: string | undefined;
    try {
      await withDeadline(jobStore.markRunning(runId), databaseWaitMs, "plugin job start write");
      // The RPC has its own timeout; this deadline only guards the host side.
      await withDeadline(workerManager.call(job.pluginId, "runJob", {
        job: { jobKey: job.jobKey, runId, trigger,
          scheduledAt: (trigger === "schedule" ? job.nextRunAt! : new Date()).toISOString() },
      }, jobTimeoutMs), jobTimeoutMs + databaseWaitMs, `plugin job "${job.jobKey}"`);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      log.error({ jobId: job.id, pluginId: job.pluginId, jobKey: job.jobKey, runId, err }, "plugin job failed");
    }
    const finishedAt = new Date();
    history.lastFinishedAt = finishedAt;
    if (error === undefined) history.lastSucceededAt = finishedAt;
    pendingSettlements.set(job.id, { persist: () => db.transaction(async tx => {
      await tx.execute(sql`select set_config('statement_timeout', ${String(settlementTimeoutMs)}, true)`);
      const store = pluginJobStore(tx);
      await store.completeRun(runId, {
        status: error === undefined ? "succeeded" : "failed", error,
        durationMs: finishedAt.getTime() - startedAt,
      });
      if (trigger === "schedule") {
        const [current] = await tx.select().from(pluginJobs).where(eq(pluginJobs.id, job.id)).for("update");
        if (current && current.schedule === job.schedule && current.nextRunAt?.getTime() === job.nextRunAt?.getTime()) {
          await store.updateRunTimestamps(job.id, finishedAt, nextCron(current.schedule, finishedAt));
        }
      }
    }) });
    try { await settle(job.id); }
    finally { activeJobs.delete(job.id); worker?.wake(); }
  }

  async function dispatch(job: Job, trigger: Trigger, signal?: AbortSignal): Promise<TriggerJobResult | null> {
    // Reserve synchronously at the one dispatch boundary. A refresh may have
    // yielded since filtering its snapshot; it cannot borrow a manual run's slot.
    if (activeJobs.has(job.id) || pendingSettlements.has(job.id)) {
      if (trigger !== "schedule") throw new Error(`Job "${job.jobKey}" is already running`);
      return null;
    }
    if (trigger === "schedule" && activeJobs.size >= maxConcurrentJobs) return null;
    activeJobs.add(job.id);
    try {
      const run = await withDeadline(db.transaction(async tx => {
        const [current] = await tx.select().from(pluginJobs).where(eq(pluginJobs.id, job.id)).for("update");
        if (!current || current.status !== "active" || signal?.aborted || !canRun() || unregistered.has(job.pluginId)
          || !workerManager.isRunning(job.pluginId)) return null;
        if (trigger === "schedule" && (current.schedule !== job.schedule
          || current.nextRunAt?.getTime() !== job.nextRunAt?.getTime())) return null;
        const [outstanding] = await tx.select({ id: pluginJobRuns.id }).from(pluginJobRuns).where(and(
          eq(pluginJobRuns.jobId, job.id), inArray(pluginJobRuns.status, ["pending", "queued", "running"]),
        )).limit(1);
        if (outstanding) return null;
        const ownerStamp = currentControllerProcessStamp();
        return pluginJobStore(tx).createRun({
          jobId: job.id,
          pluginId: job.pluginId,
          trigger,
          logs: [formatPluginJobOwnerTag(ownerStamp.bootId)],
        });
      // If this write hangs, release the reservation. A run row it commits
      // later has no executor and is reaped as stale.
      }), databaseWaitMs, "plugin job dispatch");
      if (!run) {
        activeJobs.delete(job.id);
        worker?.wake();
        if (trigger !== "schedule") throw new Error(`Job "${job.jobKey}" is no longer available`);
        return null;
      }
      const completion = track(execute(job, run.id, trigger));
      void completion.catch(err => { log.error({ err, jobId: job.id }, "plugin job settlement deferred"); worker?.wake(); });
      return { runId: run.id, jobId: job.id };
    } catch (err) { activeJobs.delete(job.id); throw err; }
  }

  async function recoverStrandedRuns(
    blocked: Set<string>,
    owns: () => boolean = () => true,
  ): Promise<{ failoverRecheckAt: number | null; staleAt: number | null }> {
    const foreignOutstandingJobIds = [...blocked].filter(
      jobId => !activeJobs.has(jobId) && !pendingSettlements.has(jobId),
    );
    if (foreignOutstandingJobIds.length === 0) return { failoverRecheckAt: null, staleAt: null };

    const localBootId = currentControllerBootId();
    const failoverDelayMs = Math.min(
      tickIntervalMs,
      Math.max(1_000, CONTROLLER_LEASE_TTL_MS + CONTROLLER_LEASE_FENCE_GRACE_MS),
    );
    const unprovenOwnerTimeoutMs = Math.max(
      CONTROLLER_LEASE_TTL_MS + CONTROLLER_LEASE_FENCE_GRACE_MS,
      jobTimeoutMs + settlementTimeoutMs,
    );
    const staleRows = await db.select({
      id: pluginJobRuns.id,
      jobId: pluginJobRuns.jobId,
      logs: pluginJobRuns.logs,
      startedAt: pluginJobRuns.startedAt,
      createdAt: pluginJobRuns.createdAt,
      ageMs: sql<number>`extract(epoch from (now() - greatest(coalesce(${pluginJobRuns.startedAt}, ${pluginJobRuns.createdAt}), ${pluginJobRuns.createdAt}))) * 1000`,
    }).from(pluginJobRuns).where(and(
      inArray(pluginJobRuns.jobId, foreignOutstandingJobIds),
      inArray(pluginJobRuns.status, ["pending", "queued", "running"]),
    ));

    if (!owns()) return { failoverRecheckAt: null, staleAt: null };
    let failoverRecheckAt: number | null = null;
    // Untagged runs (written before owner tagging) and this process's own orphans
    // are aged on the app clock; the earliest staleness arms a one-shot wake.
    let staleAt: number | null = null;
    const nowMs = Date.now();
    const stillLiveJobIds = new Set<string>();
    let abortedRecovery = false;
    for (const run of staleRows) {
      if (!canRun() || !owns()) {
        abortedRecovery = true;
        break;
      }
      if (activeJobs.has(run.jobId) || pendingSettlements.has(run.jobId)) {
        stillLiveJobIds.add(run.jobId);
        continue;
      }
      const ownerBootId = extractPluginJobOwnerBootId(run.logs);
      const touchedAt = run.startedAt && run.startedAt > run.createdAt
        ? run.startedAt
        : run.createdAt;
      const ageMs = Number(run.ageMs);
      let ownerDead = false;
      let recheckAt: number | null = null;
      if (ownerBootId && ownerBootId !== localBootId) {
        let proof: Awaited<ReturnType<typeof proveControllerInstance>> | "error";
        try {
          proof = await proveControllerInstance(db, ownerBootId, touchedAt);
        } catch (err) {
          log.warn(
            { err, jobId: run.jobId, runId: run.id, ownerBootId },
            "failed to prove plugin job owner controller instance",
          );
          proof = "error";
        }
        if (proof === "stopped" || proof === "fenced") {
          ownerDead = true;
        } else if (proof === null || proof === "expired") {
          // An unrecorded or unfenced ("expired") owner is not proven dead
          // (for example when leases are disabled or a peer could not fence it).
          // Wait for the full execution + settlement window before reaping.
          ownerDead = Number.isFinite(ageMs) && ageMs >= unprovenOwnerTimeoutMs;
          if (!ownerDead) {
            const observedAgeMs = Number.isFinite(ageMs) ? Math.max(0, ageMs) : 0;
            const remainingMs = Math.max(1_000, Math.ceil(unprovenOwnerTimeoutMs - observedAgeMs));
            recheckAt = Date.now() + (proof === "expired" ? Math.min(failoverDelayMs, remainingMs) : remainingMs);
          }
        } else {
          recheckAt = Date.now() + failoverDelayMs;
        }
      } else {
        const runStaleAt = touchedAt.getTime() + staleRunTimeoutMs;
        ownerDead = runStaleAt <= nowMs;
        if (!ownerDead) staleAt = staleAt === null ? runStaleAt : Math.min(staleAt, runStaleAt);
      }
      if (!ownerDead) {
        stillLiveJobIds.add(run.jobId);
        if (recheckAt !== null) {
          failoverRecheckAt = failoverRecheckAt === null ? recheckAt : Math.min(failoverRecheckAt, recheckAt);
        }
        continue;
      }
      let outcome: "recovered" | "already_settled" | "local_active" | "lock_contended";
      try {
        outcome = await db.transaction(async tx => {
          await tx.execute(sql`select set_config('statement_timeout', ${String(settlementTimeoutMs)}, true)`);
          const [current] = await tx
            .select()
            .from(pluginJobRuns)
            .where(eq(pluginJobRuns.id, run.id))
            .for("update", { noWait: true });
          if (!current || !["pending", "queued", "running"].includes(current.status)) {
            return "already_settled" as const;
          }
          if (activeJobs.has(current.jobId) || pendingSettlements.has(current.jobId)) {
            return "local_active" as const;
          }
          await pluginJobStore(tx).completeRun(current.id, {
            status: "failed",
            error: "Plugin job owner terminated before completion",
            durationMs: current.startedAt ? Math.max(0, Date.now() - current.startedAt.getTime()) : null,
          });
          return "recovered" as const;
        });
      } catch (err) {
        const code = postgresErrorCode(err);
        if (code === "55P03" || code === "57014") {
          log.warn(
            { err, jobId: run.jobId, runId: run.id, ownerBootId, code },
            "deferred stranded plugin job run recovery due to lock contention or timeout",
          );
          outcome = "lock_contended";
        } else {
          throw err;
        }
      }
      if (outcome === "local_active") {
        stillLiveJobIds.add(run.jobId);
      } else if (outcome === "lock_contended") {
        stillLiveJobIds.add(run.jobId);
        const retryAt = Date.now() + failoverDelayMs;
        failoverRecheckAt = failoverRecheckAt === null ? retryAt : Math.min(failoverRecheckAt, retryAt);
      } else if (outcome === "recovered") {
        log.warn(
          { jobId: run.jobId, runId: run.id, ownerBootId },
          "recovered stranded plugin job run from dead controller",
        );
      }
    }
    if (!abortedRecovery) {
      for (const jobId of foreignOutstandingJobIds) {
        if (!stillLiveJobIds.has(jobId)) {
          blocked.delete(jobId);
        }
      }
    }
    return { failoverRecheckAt, staleAt };
  }

  async function refresh(generation: number, signal: AbortSignal) {
    const owns = () => generation === tickGeneration && !signal.aborted;
    // Always retry local in-memory completion settlements first, even if this
    // process has lost singleton leadership or switched roles: the new leader
    // does not hold this process's in-memory settlement closures, so blocking
    // settlements here would leave finished runs stuck in 'running'.
    const settlements = await Promise.allSettled([...pendingSettlements.keys()].map(settle));
    const settlementFailure = settlements.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (!owns()) return;

    if (dispatchGuard?.processRole === "web") {
      next = null;
      clearStaleTimer();
      if (settlementFailure) throw settlementFailure.reason;
      return;
    }

    const scanAndDispatch = async (): Promise<PromiseRejectedResult | undefined> => {
      const jobs = await db.select().from(pluginJobs).where(eq(pluginJobs.status, "active"));
      if (!owns()) return undefined;
      const runnable = jobs.filter(job => !unregistered.has(job.pluginId) && workerManager.isRunning(job.pluginId)
        && !activeJobs.has(job.id) && !pendingSettlements.has(job.id) && job.schedule && !validateCron(job.schedule));
      const outstanding = runnable.length === 0 ? [] : await db.select({ jobId: pluginJobRuns.jobId })
        .from(pluginJobRuns).where(and(inArray(pluginJobRuns.jobId, runnable.map(job => job.id)),
          inArray(pluginJobRuns.status, ["pending", "queued", "running"])));
      if (!owns()) return undefined;
      const blocked = new Set(outstanding.map(run => run.jobId));
      const now = new Date();
      // Recover stranded in-flight runs whose owning controller was stopped or
      // fenced before settlement. Only queries when foreign outstanding rows
      // exist for jobs not currently active in this process (zero cost when idle).
      const { failoverRecheckAt, staleAt } = await recoverStrandedRuns(blocked, owns);
      if (!owns()) return undefined;
      scheduleStaleWake(staleAt, Date.now());
      const dispatches: Promise<unknown>[] = [];
      // `next` is computed locally and published once, by the owning tick only.
      let nextAt: number | null = failoverRecheckAt;
      for (const job of runnable) {
        if (!canRun() || !owns()) break;
        if (blocked.has(job.id) || activeJobs.has(job.id) || pendingSettlements.has(job.id)) continue;
        if (!job.nextRunAt) {
          const deadline = nextCron(job.schedule, now);
          if (!deadline) continue;
          await db.transaction(async tx => {
            const [current] = await tx.select().from(pluginJobs).where(eq(pluginJobs.id, job.id)).for("update");
            if (current && current.nextRunAt === null && current.schedule === job.schedule && current.status === "active") {
              await pluginJobStore(tx).updateRunTimestamps(job.id, current.lastRunAt ?? new Date(0), deadline);
            }
          });
          if (!owns()) break;
          job.nextRunAt = deadline;
        }
        const at = job.nextRunAt.getTime();
        if (at <= now.getTime() && activeJobs.size < maxConcurrentJobs) {
          dispatches.push(dispatch(job, "schedule", signal));
        } else if (activeJobs.size < maxConcurrentJobs) {
          nextAt = nextAt === null ? at : Math.min(nextAt, at);
        }
      }
      if (owns()) next = nextAt;
      const results = await Promise.allSettled(dispatches);
      return results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
    };

    let dispatchFailure: PromiseRejectedResult | undefined;
    const leaderGuard = dispatchGuard?.leaderGuard;
    if (leaderGuard) {
      const leaderScope = dispatchGuard?.leaderScope ?? SINGLETON_LEADER_SCOPES.pluginScheduledJobs;
      const guarded = await leaderGuard.withSingletonLeadership(
        leaderScope,
        scanAndDispatch,
        { requireElectedLeader: true },
      );
      if (!guarded.acquired) {
        // Temporary lock contention on an elected leader retains a retry
        // deadline so future scheduled ticks are never lost; genuine non-leader
        // states (`peer_is_leader`, `boot_stopped`, `boot_fenced`,
        // `role_ineligible`, `disarmed`) clear `next` so followers stay quiet.
        if (owns()) {
          next = guarded.reason === "lock_contended" ? Date.now() + tickIntervalMs : null;
          if (guarded.reason !== "lock_contended") clearStaleTimer();
        }
      } else {
        dispatchFailure = guarded.value;
      }
    } else {
      dispatchFailure = await scanAndDispatch();
    }

    if (settlementFailure) throw settlementFailure.reason;
    if (dispatchFailure) throw dispatchFailure.reason;
  }

  function tick(signal?: AbortSignal): Promise<void> {
    if (!canRun()) return Promise.resolve();
    if (ticking) return ticking;
    tickCount++; lastTickAt = new Date();
    const generation = ++tickGeneration;
    // An abandoned refresh must stop dispatching once a newer tick may run.
    const attempt = new AbortController();
    const refreshSignal = signal ? AbortSignal.any([signal, attempt.signal]) : attempt.signal;
    const current: Promise<void> = withDeadline(refresh(generation, refreshSignal), tickTimeoutMs, "plugin job scheduler tick",
      () => attempt.abort(new Error("Plugin job scheduler tick timed out")))
      .then(() => { lastTickCompletedAt = new Date(); }, err => {
        tickFailureCount++;
        if (err instanceof PluginJobSchedulerDeadlineError) {
          tickTimeoutCount++;
          log.error({ err, tickTimeoutMs }, "plugin job scheduler tick timed out; abandoning it");
        }
        throw err;
      })
      .finally(() => { if (ticking === current) ticking = undefined; });
    ticking = current;
    return current;
  }

  const scheduler: PluginJobScheduler = {
    async start(coordinator) {
      if (worker) { await worker.ready; return; }
      running = true;
      setActivePluginJobScheduler(scheduler);
      worker = registerDeadlineWork(coordinator, DELIVERY_QUEUES.pluginSchedules, {
        run: tick, next: async () => next, canRun, retryMs: tickIntervalMs,
        notificationCoalesceMs: tickIntervalMs,
      });
      await worker.ready;
    },
    async stop() {
      running = false;
      setActivePluginJobScheduler(null, scheduler);
      clearStaleTimer();
      for (const unsubscribe of subscriptions.values()) unsubscribe();
      subscriptions.clear();
      await Promise.allSettled([ticking]);
      while (inFlight.size) await Promise.allSettled([...inFlight]);
      const results = await track(Promise.allSettled([...pendingSettlements.keys()].map(settle)));
      const failures = results.filter(result => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), "Plugin job completion persistence failed during shutdown");
    },
    async registerPlugin(pluginId) {
      unregistered.delete(pluginId);
      subscriptions.get(pluginId)?.();
      const handle = workerManager.getWorker(pluginId);
      if (handle) {
        const wake = () => worker?.wake();
        handle.on("status", wake);
        subscriptions.set(pluginId, () => handle.off("status", wake));
      }
      worker?.wake();
    },
    async unregisterPlugin(pluginId) {
      unregistered.add(pluginId);
      subscriptions.get(pluginId)?.(); subscriptions.delete(pluginId);
      worker?.wake();
      const runs = await db.select().from(pluginJobRuns).where(and(
        eq(pluginJobRuns.pluginId, pluginId), inArray(pluginJobRuns.status, ["pending", "queued", "running"]),
      ));
      for (const run of runs) {
        if (activeJobs.has(run.jobId) || pendingSettlements.has(run.jobId)) continue;
        await db.transaction(async tx => {
          const [current] = await tx.select().from(pluginJobRuns).where(eq(pluginJobRuns.id, run.id)).for("update");
          // A completion may have committed after the discovery read. Never
          // overwrite its result, or the result still retained for persistence.
          if (!current || !["running", "queued", "pending"].includes(current.status)
            || activeJobs.has(current.jobId) || pendingSettlements.has(current.jobId)) return;
          await pluginJobStore(tx).completeRun(current.id, { status: "cancelled", error: "Plugin unregistered",
            durationMs: current.startedAt ? Date.now() - current.startedAt.getTime() : null });
        });
      }
    },
    triggerJob(jobId, trigger = "manual") {
      return track((async () => {
        if (dispatchGuard?.processRole === "web") {
          throw new Error("Plugin job scheduler is disabled on web_metadata_only process role");
        }
        if (!canRun()) throw new Error("Plugin job scheduler is not accepting work");
        const job = await jobStore.getJobById(jobId);
        if (!job) throw new Error(`Job not found: ${jobId}`);
        if (job.status !== "active") throw new Error(`Job "${job.jobKey}" is not active (status: ${job.status})`);
        if (activeJobs.has(jobId) || pendingSettlements.has(jobId)) throw new Error(`Job "${job.jobKey}" is already running`);
        // Recover a stranded run (dead owner, or an orphan past staleRunTimeoutMs)
        // so an operator's manual trigger can unstick the job.
        const blocked = new Set([jobId]);
        await recoverStrandedRuns(blocked);
        if (blocked.has(jobId)) throw new Error(`Job "${job.jobKey}" already has a running execution`);
        if (unregistered.has(job.pluginId) || !workerManager.isRunning(job.pluginId)) throw new Error(`Worker for plugin "${job.pluginId}" is not running`);
        const result = await dispatch(job, trigger);
        if (!result) throw new Error(`Job "${job.jobKey}" is no longer available`);
        return result;
      })());
    },
    tick,
    setDispatchGuard(guard) {
      dispatchGuard = guard;
    },
    diagnostics: () => ({ running, activeJobCount: activeJobs.size, activeJobIds: [...activeJobs], tickCount,
      lastTickAt: lastTickAt?.toISOString() ?? null,
      lastTickCompletedAt: lastTickCompletedAt?.toISOString() ?? null,
      tickFailureCount, tickTimeoutCount,
      jobs: [...jobHistory].map(([jobId, h]) => ({ jobId, pluginId: h.pluginId, jobKey: h.jobKey,
        lastStartedAt: h.lastStartedAt?.toISOString() ?? null,
        lastFinishedAt: h.lastFinishedAt?.toISOString() ?? null,
        lastSucceededAt: h.lastSucceededAt?.toISOString() ?? null })) }),
  };
  return scheduler;
}
