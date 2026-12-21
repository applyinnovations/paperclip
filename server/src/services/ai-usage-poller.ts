/**
 * Periodic background poller for documented public API AI provider connections
 * (e.g. OpenRouter `/api/v1/key`) (APP-6360).
 *
 * Consumer OAuth / undocumented endpoints (`openai`, `anthropic`, `google`,
 * `xai`) are never background-polled. Their usage is populated via passive
 * Paperclip Runner telemetry (and manual on-demand checks for OpenAI).
 */
import type { Db } from "@paperclipai/db";
import { supportsBackgroundAiUsagePolling, type AiAuthMethod, type AiConnectionUsage, type AiProvider } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { usageErrorDiagnostics } from "./ai-connection-usage.js";
import { aiConnectionService, warnUsageCheckFailure } from "./ai-connections.js";
import { startActiveSubscriptionUsage } from "./active-subscription-usage.js";
import { startUsageCheckpoint } from "./ai-usage-checkpoint.js";
import { aiUsageStore, type AiUsageStore } from "./ai-usage-store.js";

export const DEFAULT_AI_USAGE_POLL_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_AI_USAGE_POLL_INITIAL_DELAY_MS = 15 * 1000; // 15 seconds

export interface AiUsagePollerConfig {
  intervalMs: number;
  initialDelayMs: number;
}

export function aiUsagePollerConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AiUsagePollerConfig | null {
  if (env.NODE_ENV === "test" || Boolean(env.VITEST)) return null;

  const rawInterval = env.PAPERCLIP_AI_USAGE_POLL_INTERVAL_MS?.trim();
  let intervalMs = DEFAULT_AI_USAGE_POLL_INTERVAL_MS;
  if (rawInterval !== undefined && rawInterval !== "") {
    if (rawInterval === "0" || rawInterval.toLowerCase() === "false") return null;
    const parsed = Number(rawInterval);
    if (Number.isFinite(parsed) && parsed > 0) {
      intervalMs = Math.floor(parsed);
    }
  }

  const rawInitial = env.PAPERCLIP_AI_USAGE_POLL_INITIAL_DELAY_MS?.trim();
  let initialDelayMs = DEFAULT_AI_USAGE_POLL_INITIAL_DELAY_MS;
  if (rawInitial !== undefined && rawInitial !== "") {
    const parsed = Number(rawInitial);
    if (Number.isFinite(parsed) && parsed >= 0) {
      initialDelayMs = Math.floor(parsed);
    }
  }

  return { intervalMs, initialDelayMs };
}

export interface AiUsagePollTarget {
  companyId: string;
  companySlug: string;
  connectionId: string;
  grantId: string;
  provider: AiProvider;
  method: AiAuthMethod;
  enabled?: boolean;
  status?: string;
  healthStatus?: string;
}

export interface AiUsagePollerOptions<T extends AiUsagePollTarget = AiUsagePollTarget> {
  loadTargets: () => Promise<readonly T[]>;
  /** Return usage for poller warnings, or void when the probe handles its own observations. */
  probeTarget: (target: T) => Promise<AiConnectionUsage | void>;
  store?: AiUsageStore;
  intervalMs?: number;
  initialDelayMs?: number;
  onError?: (err: unknown, target?: T) => void;
  now?: () => number;
}

export interface AiUsagePoller {
  start(): void;
  stop(): Promise<void>;
  /** Runs one poll tick if none is already in flight. Returns false if skipped due to re-entrancy or stop. */
  pollOnce(): Promise<boolean>;
  readonly isRunning: boolean;
}

function isTargetPollable(target: AiUsagePollTarget): boolean {
  if (target.enabled === false) return false;
  if (target.status !== undefined && target.status !== "active") return false;
  if (target.healthStatus !== undefined && target.healthStatus !== "ok") return false;
  return supportsBackgroundAiUsagePolling(target.provider, target.method);
}

export function createAiUsagePoller<T extends AiUsagePollTarget = AiUsagePollTarget>(
  options: AiUsagePollerOptions<T>,
): AiUsagePoller {
  const intervalMs = options.intervalMs ?? DEFAULT_AI_USAGE_POLL_INTERVAL_MS;
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_AI_USAGE_POLL_INITIAL_DELAY_MS;
  const store = options.store ?? aiUsageStore;
  const now = options.now ?? Date.now;
  const onError = options.onError ?? ((err: unknown, target?: T) => {
    logger.warn(
      {
        ...usageErrorDiagnostics(err),
        ...(target ? {
          provider: target.provider,
          method: target.method,
          checkKind: "background",
          status: "error",
          errorCode: "provider_unavailable",
          connectionId: target.connectionId,
          grantId: target.grantId,
          companySlug: target.companySlug,
        } : {}),
      },
      target ? "background AI usage poll failed for connection" : "background AI usage poll failed to list connections",
    );
  });

  let started = false;
  let stopped = false;
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<boolean> | null = null;

  async function runTick(): Promise<boolean> {
    let targets: readonly T[];
    try {
      targets = await options.loadTargets();
    } catch (err) {
      onError(err);
      return true;
    }

    for (const target of targets) {
      if (stopped) break;
      if (!isTargetPollable(target)) continue;
      try {
        const usage = await options.probeTarget(target);
        if (usage) warnUsageCheckFailure(target, target.companySlug, "background", usage);
      } catch (err) {
        onError(err, target);
        try {
          store.recordCheckObservation({
            provider: target.provider,
            accountId: target.connectionId,
            companySlug: target.companySlug,
            usage: {
              status: "error",
              errorCode: "provider_unavailable",
              checkedAt: new Date(now()).toISOString(),
              limits: [],
            },
          });
        } catch {
          // Recording failure must never crash the poller loop.
        }
      }
    }
    return true;
  }

  function pollOnce(): Promise<boolean> {
    if (stopped || inFlight) return Promise.resolve(false);
    const current = runTick().finally(() => {
      if (inFlight === current) inFlight = null;
    });
    inFlight = current;
    return current;
  }

  function start(): void {
    if (started || stopped) return;
    started = true;
    const schedulePeriodic = () => {
      if (stopped) return;
      intervalTimer = setInterval(() => {
        void pollOnce();
      }, intervalMs);
      intervalTimer.unref?.();
    };
    initialTimer = setTimeout(() => {
      initialTimer = null;
      if (stopped) return;
      void pollOnce();
      schedulePeriodic();
    }, initialDelayMs);
    initialTimer.unref?.();
  }

  async function stop(): Promise<void> {
    stopped = true;
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
    if (inFlight) {
      await inFlight.catch(() => undefined);
    }
  }

  return {
    start,
    stop,
    pollOnce,
    get isRunning() {
      return inFlight !== null;
    },
  };
}

/** Restore before admission. The optional directory is private to a single
 * server and survives replacement. Inventory lookup never probes a provider. */
export async function startConfiguredAiUsagePoller(
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
) {
  const config = aiUsagePollerConfigFromEnv(env);
  const directory = env.PAPERCLIP_AI_USAGE_STATE_DIR?.trim();
  if (!config && !directory) return null;
  const service = aiConnectionService(db);
  let flush: (() => Promise<void>) | undefined;

  async function loadTargets() {
    const targets = await service.listUsageTargets();
    const inventory = targets.map(({ companySlug, connectionId, metadata, lastActivitySeconds }) => ({
      companySlug, accountId: connectionId, provider: metadata.provider, lastActivitySeconds,
    }));
    if (directory && !flush) flush = await startUsageCheckpoint(directory, aiUsageStore, inventory);
    else aiUsageStore.syncConnections(inventory);
    return targets.filter(t => supportsBackgroundAiUsagePolling(t.metadata.provider, t.metadata.method))
      .map(target => ({ ...target, provider: target.metadata.provider, method: target.metadata.method }));
  }

  if (directory) {
    try { await loadTargets(); }
    catch (err) { logger.warn(usageErrorDiagnostics(err), "AI usage inventory unavailable at startup"); }
  }
  const poller = config ? createAiUsagePoller({
    intervalMs: config.intervalMs,
    initialDelayMs: config.initialDelayMs,
    loadTargets,
    // The service logs inside observe(). Its return value can be a cached failure.
    probeTarget: async target => { await service.probeBackgroundUsageTarget(target); },
  }) : null;
  // A separate opt-in listener only reacts to managed clients. It never
  // changes public-API polling eligibility or acquires a credential.
  const active = config && env.PAPERCLIP_ACTIVE_QUOTA_SCOPES
    ? startActiveSubscriptionUsage(env.PAPERCLIP_ACTIVE_QUOTA_SCOPES, service.refreshActiveQuota)
    : null;
  poller?.start();
  if (config) logger.info(config, "background AI usage poller started");
  return { async stop() {
    await Promise.all([active?.stop(), poller?.stop()]);
    await flush?.();
  } };
}
