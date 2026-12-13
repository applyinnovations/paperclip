/**
 * Periodic background poller for documented public API AI provider connections
 * (e.g. OpenRouter `/api/v1/key`) (APP-6360).
 *
 * Consumer OAuth / undocumented endpoints (`openai`, `anthropic`, `google`,
 * `xai`) are never background-polled. Their usage is populated via passive
 * Paperclip Runner telemetry (and manual on-demand checks for OpenAI).
 */
import type { Db } from "@paperclipai/db";
import { supportsBackgroundAiUsagePolling, type AiAuthMethod, type AiProvider } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { aiConnectionService } from "./ai-connections.js";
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
  probeTarget: (target: T) => Promise<unknown>;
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
        err,
        ...(target ? {
          provider: target.provider,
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
        await options.probeTarget(target);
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

/**
 * Starts the periodic background AI usage poller when enabled by environment.
 * Returns null in test environments or when disabled via `PAPERCLIP_AI_USAGE_POLL_INTERVAL_MS=0`.
 */
export function startConfiguredAiUsagePoller(
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
): AiUsagePoller | null {
  const config = aiUsagePollerConfigFromEnv(env);
  if (!config) return null;
  const service = aiConnectionService(db);
  const poller = createAiUsagePoller({
    intervalMs: config.intervalMs,
    initialDelayMs: config.initialDelayMs,
    loadTargets: async () => {
      const targets = await service.listPollableUsageTargets();
      return targets.map((target) => ({
        ...target,
        provider: target.metadata.provider,
        method: target.metadata.method,
      }));
    },
    probeTarget: async (target) => {
      await service.probeBackgroundUsageTarget(target);
    },
  });
  poller.start();
  logger.info(
    { intervalMs: config.intervalMs, initialDelayMs: config.initialDelayMs },
    "background AI usage poller started",
  );
  return poller;
}
