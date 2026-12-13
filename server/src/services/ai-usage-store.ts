import { createHash } from "node:crypto";
import type {
  AiConnectionUsage,
  AiConnectionUsageLastGood,
  AiProvider,
  AiUnifiedAccountUsageSummary,
  AiUnifiedUsageWindowRecord,
  AiUsageObservationSource,
  AiUsageWindowForecast,
  AiUsageWindowStatus,
  ProviderRateLimitSnapshot,
} from "@paperclipai/shared";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DEFAULT_HISTORY_WINDOW_MS = 24 * HOUR_MS;
const DEFAULT_MAX_SAMPLES_PER_WINDOW = 288;
const DEFAULT_MAX_ACCOUNTS = 500;
const DEFAULT_STALE_AFTER_MS = 30 * MINUTE_MS;
const MIN_BURN_RATE_SPAN_MS = MINUTE_MS;
const RESET_DROP_THRESHOLD_PERCENT = 15;

interface WindowSample {
  at: number;
  usedPercent: number;
  resetAt: number | null;
}

interface StoredWindow {
  windowId: string;
  windowLabel: string;
  usedPercent: number | null;
  resetAt: string | null;
  resetAtMs: number | null;
  observedAt: string;
  observedAtMs: number;
  source: AiUsageObservationSource;
  unavailableReason: string | null;
  samples: WindowSample[];
}

interface StoredAccount {
  provider: AiProvider;
  accountId: string;
  companySlug: string;
  lastObservedAt: string | null;
  lastObservedAtMs: number | null;
  lastCheckAt: string | null;
  lastCheckFailed: boolean;
  checkFailureCount: number;
  unavailableReason: string | null;
  windows: Map<string, StoredWindow>;
}

const round1 = (value: number): number => Math.round(value * 10) / 10;
const round3 = (value: number): number => Math.round(value * 1000) / 1000;

/**
 * Guarantees `accountId` is always an opaque identifier and never leaks an
 * email address into API responses or Prometheus labels.
 */
export function sanitizeOpaqueAccountId(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "unknown";
  if (trimmed.includes("@")) {
    const digest = createHash("sha256").update(trimmed.toLowerCase()).digest("hex").slice(0, 16);
    return `acct_${digest}`;
  }
  const cleaned = trimmed.replace(/[^a-zA-Z0-9_.:-]/g, "_").slice(0, 128);
  return cleaned || "unknown";
}

/** Normalizes company metadata into a stable, low-cardinality Prometheus slug. */
export function normalizeCompanySlug(
  input: string | { issuePrefix?: string | null; name?: string | null; id?: string | null } | null | undefined,
): string {
  const raw = typeof input === "string"
    ? input
    : input?.issuePrefix?.trim() || input?.name?.trim() || input?.id?.trim() || "";
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "unknown";
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function accountKey(provider: AiProvider, accountId: string, companySlug: string): string {
  return `${provider}\0${accountId}\0${companySlug}`;
}

function burnRateOverLookback(samples: readonly WindowSample[], lookbackMs: number): number | null {
  if (samples.length < 2) return null;
  const latest = samples[samples.length - 1]!;
  const cutoff = latest.at - lookbackMs;
  let earliest: WindowSample | null = null;
  for (const sample of samples) {
    if (sample.at >= cutoff) {
      earliest = sample;
      break;
    }
  }
  if (!earliest) return null;
  const deltaMs = latest.at - earliest.at;
  if (deltaMs < MIN_BURN_RATE_SPAN_MS) return null;
  const deltaHours = deltaMs / HOUR_MS;
  const deltaPercent = latest.usedPercent - earliest.usedPercent;
  return round3(Math.max(0, deltaPercent / deltaHours));
}

export function computeWindowForecast(input: {
  samples: readonly WindowSample[];
  usedPercent: number | null;
  resetAtMs: number | null;
  observedAtMs: number;
}): AiUsageWindowForecast {
  const { samples, usedPercent, resetAtMs, observedAtMs } = input;
  const burnRatePercentPerHour1h = burnRateOverLookback(samples, HOUR_MS);
  const burnRatePercentPerHour6h = burnRateOverLookback(samples, 6 * HOUR_MS);
  const effectiveRate = burnRatePercentPerHour1h ?? burnRatePercentPerHour6h;

  let projectedUsedPercentAtReset: number | null = null;
  if (usedPercent != null && resetAtMs != null && resetAtMs > observedAtMs && effectiveRate != null) {
    const hoursRemaining = (resetAtMs - observedAtMs) / HOUR_MS;
    projectedUsedPercentAtReset = round1(Math.max(0, usedPercent + effectiveRate * hoursRemaining));
  }

  let projectedRunoutAt: string | null = null;
  if (usedPercent != null) {
    if (usedPercent >= 100) {
      projectedRunoutAt = new Date(observedAtMs).toISOString();
    } else if (effectiveRate != null && effectiveRate > 0) {
      const hoursToFull = (100 - usedPercent) / effectiveRate;
      const runoutMs = observedAtMs + hoursToFull * HOUR_MS;
      if (Number.isFinite(runoutMs) && (resetAtMs == null || runoutMs <= resetAtMs)) {
        projectedRunoutAt = new Date(Math.round(runoutMs)).toISOString();
      }
    }
  }

  let headroomPercent: number | null = null;
  if (projectedUsedPercentAtReset != null) {
    headroomPercent = Math.max(0, round1(100 - projectedUsedPercentAtReset));
  } else if (usedPercent != null) {
    headroomPercent = Math.max(0, round1(100 - usedPercent));
  }

  return {
    burnRatePercentPerHour1h,
    burnRatePercentPerHour6h,
    projectedUsedPercentAtReset,
    projectedRunoutAt,
    headroomPercent,
  };
}

export interface AiUsageStoreOptions {
  maxAccounts?: number;
  maxSamplesPerWindow?: number;
  historyWindowMs?: number;
  staleAfterMs?: number;
  now?: () => number;
}

export interface CheckObservationInput {
  provider: AiProvider;
  accountId: string;
  companySlug: string;
  usage: Pick<AiConnectionUsage, "status" | "checkedAt" | "limits" | "errorCode">;
}

export interface RunObservationInput {
  provider: AiProvider;
  accountId: string;
  companySlug: string;
  snapshot: ProviderRateLimitSnapshot;
}

export function createAiUsageStore(options: AiUsageStoreOptions = {}) {
  const maxAccounts = options.maxAccounts ?? DEFAULT_MAX_ACCOUNTS;
  const maxSamplesPerWindow = options.maxSamplesPerWindow ?? DEFAULT_MAX_SAMPLES_PER_WINDOW;
  const historyWindowMs = options.historyWindowMs ?? DEFAULT_HISTORY_WINDOW_MS;
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const now = options.now ?? Date.now;
  const accounts = new Map<string, StoredAccount>();

  function getOrCreateAccount(provider: AiProvider, rawAccountId: string, rawCompanySlug: string): StoredAccount {
    const accountId = sanitizeOpaqueAccountId(rawAccountId);
    const companySlug = normalizeCompanySlug(rawCompanySlug);
    const key = accountKey(provider, accountId, companySlug);
    let account = accounts.get(key);
    if (account) {
      // Refresh LRU order.
      accounts.delete(key);
      accounts.set(key, account);
      return account;
    }
    account = {
      provider,
      accountId,
      companySlug,
      lastObservedAt: null,
      lastObservedAtMs: null,
      lastCheckAt: null,
      lastCheckFailed: false,
      checkFailureCount: 0,
      unavailableReason: null,
      windows: new Map(),
    };
    accounts.set(key, account);
    while (accounts.size > maxAccounts) {
      accounts.delete(accounts.keys().next().value!);
    }
    return account;
  }

  function appendSample(window: StoredWindow, sample: WindowSample): void {
    const previous = window.samples[window.samples.length - 1];
    if (previous) {
      const resetAdvanced = previous.resetAt != null && sample.resetAt != null && sample.resetAt > previous.resetAt + MINUTE_MS;
      const crossedReset = previous.resetAt != null && sample.at >= previous.resetAt && sample.usedPercent < previous.usedPercent;
      const sharpDrop = previous.usedPercent - sample.usedPercent >= RESET_DROP_THRESHOLD_PERCENT;
      if (resetAdvanced || crossedReset || sharpDrop) {
        window.samples = [];
      } else if (sample.at < previous.at) {
        return;
      } else if (sample.at === previous.at) {
        window.samples[window.samples.length - 1] = sample;
        return;
      }
    }
    window.samples.push(sample);
    const cutoff = sample.at - historyWindowMs;
    let dropCount = 0;
    while (dropCount < window.samples.length && window.samples[dropCount]!.at < cutoff) {
      dropCount++;
    }
    if (dropCount > 0) window.samples.splice(0, dropCount);
    if (window.samples.length > maxSamplesPerWindow) {
      window.samples.splice(0, window.samples.length - maxSamplesPerWindow);
    }
  }

  function upsertWindow(
    account: StoredAccount,
    incoming: {
      windowId: string;
      windowLabel: string;
      usedPercent: number | null;
      resetAt: string | null;
      observedAt: string;
      observedAtMs: number;
      source: AiUsageObservationSource;
      unavailableReason: string | null;
    },
  ): void {
    const existing = account.windows.get(incoming.windowId);
    const resetAtMs = parseTimestampMs(incoming.resetAt);

    if (existing) {
      // Newest observation wins across check and run feeds.
      if (incoming.observedAtMs < existing.observedAtMs) return;
      if (incoming.observedAtMs === existing.observedAtMs && incoming.usedPercent == null && existing.usedPercent != null) {
        return;
      }
      existing.windowLabel = incoming.windowLabel || existing.windowLabel;
      existing.usedPercent = incoming.usedPercent;
      existing.resetAt = incoming.resetAt ?? existing.resetAt;
      existing.resetAtMs = resetAtMs ?? existing.resetAtMs;
      existing.observedAt = incoming.observedAt;
      existing.observedAtMs = incoming.observedAtMs;
      existing.source = incoming.source;
      existing.unavailableReason = incoming.unavailableReason;
      if (incoming.usedPercent != null) {
        appendSample(existing, { at: incoming.observedAtMs, usedPercent: incoming.usedPercent, resetAt: existing.resetAtMs });
      }
      return;
    }

    const created: StoredWindow = {
      windowId: incoming.windowId,
      windowLabel: incoming.windowLabel,
      usedPercent: incoming.usedPercent,
      resetAt: incoming.resetAt,
      resetAtMs,
      observedAt: incoming.observedAt,
      observedAtMs: incoming.observedAtMs,
      source: incoming.source,
      unavailableReason: incoming.unavailableReason,
      samples: [],
    };
    if (incoming.usedPercent != null) {
      appendSample(created, { at: incoming.observedAtMs, usedPercent: incoming.usedPercent, resetAt: resetAtMs });
    }
    account.windows.set(incoming.windowId, created);
  }

  function buildWindowRecord(account: StoredAccount, window: StoredWindow, at: number): AiUnifiedUsageWindowRecord {
    let status: AiUsageWindowStatus;
    let unavailableReason = window.unavailableReason;
    if (window.usedPercent == null) {
      status = "unavailable";
      unavailableReason = unavailableReason ?? "missing_used_percent";
    } else if ((window.resetAtMs != null && window.resetAtMs <= at) || at - window.observedAtMs > staleAfterMs) {
      status = "stale";
      unavailableReason = null;
    } else {
      status = "ok";
      unavailableReason = null;
    }
    const forecast = computeWindowForecast({
      samples: window.samples,
      usedPercent: window.usedPercent,
      resetAtMs: window.resetAtMs,
      observedAtMs: window.observedAtMs,
    });
    return {
      provider: account.provider,
      accountId: account.accountId,
      companySlug: account.companySlug,
      windowId: window.windowId,
      windowLabel: window.windowLabel,
      usedPercent: window.usedPercent,
      resetAt: window.resetAt,
      observedAt: window.observedAt,
      source: window.source,
      status,
      unavailableReason,
      forecast,
    };
  }

  function buildAccountSummary(account: StoredAccount, at: number): AiUnifiedAccountUsageSummary {
    const windows = [...account.windows.values()].map((window) => buildWindowRecord(account, window, at));
    let status: AiUsageWindowStatus = "unavailable";
    if (windows.some((window) => window.status === "ok")) status = "ok";
    else if (windows.some((window) => window.status === "stale")) status = "stale";
    return {
      provider: account.provider,
      accountId: account.accountId,
      companySlug: account.companySlug,
      status,
      unavailableReason: status === "ok" ? null : account.unavailableReason ?? (windows.length === 0 ? "no_observations" : "stale_observation"),
      lastObservedAt: account.lastObservedAt,
      lastCheckAt: account.lastCheckAt,
      lastCheckFailed: account.lastCheckFailed,
      checkFailureCount: account.checkFailureCount,
      windows,
    };
  }

  return {
    recordCheckObservation(input: CheckObservationInput): AiUnifiedAccountUsageSummary | null {
      if (input.usage.status === "unsupported") return null;
      const account = getOrCreateAccount(input.provider, input.accountId, input.companySlug);
      const checkedAtMs = parseTimestampMs(input.usage.checkedAt) ?? now();
      const checkedAtIso = new Date(checkedAtMs).toISOString();
      account.lastCheckAt = checkedAtIso;

      if (input.usage.status === "ok") {
        account.lastCheckFailed = false;
        account.unavailableReason = null;
        if (account.lastObservedAtMs == null || checkedAtMs >= account.lastObservedAtMs) {
          account.lastObservedAtMs = checkedAtMs;
          account.lastObservedAt = checkedAtIso;
        }
        for (const limit of input.usage.limits) {
          upsertWindow(account, {
            windowId: limit.id,
            windowLabel: limit.label,
            usedPercent: limit.usedPercent,
            resetAt: limit.resetsAt,
            observedAt: checkedAtIso,
            observedAtMs: checkedAtMs,
            source: "check",
            unavailableReason: limit.usedPercent == null ? "missing_used_percent" : null,
          });
        }
      } else {
        account.checkFailureCount += 1;
        account.lastCheckFailed = true;
        account.unavailableReason = input.usage.errorCode ?? "check_failed";
      }

      return buildAccountSummary(account, now());
    },

    recordRunObservation(input: RunObservationInput): AiUnifiedAccountUsageSummary {
      const account = getOrCreateAccount(input.provider, input.accountId, input.companySlug);
      const observedAtMs = parseTimestampMs(input.snapshot.observedAt) ?? now();
      const observedAtIso = new Date(observedAtMs).toISOString();

      if (account.lastObservedAtMs == null || observedAtMs >= account.lastObservedAtMs) {
        account.lastObservedAtMs = observedAtMs;
        account.lastObservedAt = observedAtIso;
      }

      for (const window of input.snapshot.windows) {
        upsertWindow(account, {
          windowId: window.id,
          windowLabel: window.label,
          usedPercent: window.usedPercent,
          resetAt: window.resetsAt,
          observedAt: observedAtIso,
          observedAtMs,
          source: "run",
          unavailableReason: window.usedPercent == null ? "missing_used_percent" : null,
        });
      }

      return buildAccountSummary(account, now());
    },

    getAccount(provider: AiProvider, rawAccountId: string, rawCompanySlug: string): AiUnifiedAccountUsageSummary | null {
      const key = accountKey(provider, sanitizeOpaqueAccountId(rawAccountId), normalizeCompanySlug(rawCompanySlug));
      const account = accounts.get(key);
      return account ? buildAccountSummary(account, now()) : null;
    },

    listAccounts(filter?: { companySlug?: string; provider?: AiProvider }): AiUnifiedAccountUsageSummary[] {
      const at = now();
      const targetCompany = filter?.companySlug ? normalizeCompanySlug(filter.companySlug) : null;
      const result: AiUnifiedAccountUsageSummary[] = [];
      for (const account of accounts.values()) {
        if (targetCompany && account.companySlug !== targetCompany) continue;
        if (filter?.provider && account.provider !== filter.provider) continue;
        result.push(buildAccountSummary(account, at));
      }
      return result;
    },

    clear(): void {
      accounts.clear();
    },

    get size(): number {
      return accounts.size;
    },
  };
}

export type AiUsageStore = ReturnType<typeof createAiUsageStore>;

/**
 * Adapts run-observed windows from the unified store into `AiConnectionUsageLastGood`
 * so a failed on-demand check (e.g. Anthropic `setup-token` 403) still surfaces
 * fresh run-observed windows through the existing `AiConnectionUsage` API shape.
 */
export function unifiedAccountToLastGood(summary: AiUnifiedAccountUsageSummary | null): AiConnectionUsageLastGood | undefined {
  if (!summary || !summary.lastObservedAt) return undefined;
  const usable = summary.windows.filter((window) => window.usedPercent != null);
  if (usable.length === 0) return undefined;
  return {
    stale: true,
    checkedAt: summary.lastObservedAt,
    source: usable.some((w) => w.source === "run") ? "runner_rate_limits" : "usage_check",
    planType: null,
    limits: usable.map((window) => ({
      id: window.windowId,
      label: window.windowLabel,
      scope: null,
      windowDurationSeconds: null,
      resetsAt: window.resetAt,
      usedPercent: window.usedPercent,
      remainingPercent: window.usedPercent == null ? null : Math.max(0, 100 - window.usedPercent),
      used: null,
      limit: null,
      remaining: null,
      unit: "percent",
      limitReached: window.usedPercent == null ? null : window.usedPercent >= 100,
      allowed: null,
    })),
    overage: null,
  };
}

/**
 * Adapts passive run-observed windows from the unified store into a full
 * `AiConnectionUsage` response for passive-only providers (Google, Anthropic).
 * Returns null when no usable run-observed windows exist yet (caller returns
 * `status: "unavailable", errorCode: "passive_telemetry_only"` — never 0%).
 */
export function unifiedAccountToPassiveUsage(
  identity: Pick<AiConnectionUsage, "connectionId" | "grantId" | "provider" | "method">,
  summary: AiUnifiedAccountUsageSummary | null,
): AiConnectionUsage | null {
  if (!summary || !summary.lastObservedAt) return null;
  const usable = summary.windows.filter((window) => window.usedPercent != null);
  if (usable.length === 0) return null;
  return {
    ...identity,
    status: "ok",
    checkedAt: summary.lastObservedAt,
    source: "runner_rate_limits",
    planType: null,
    limits: usable.map((window) => ({
      id: window.windowId,
      label: window.windowLabel,
      scope: null,
      windowDurationSeconds: null,
      resetsAt: window.resetAt,
      usedPercent: window.usedPercent,
      remainingPercent: window.usedPercent == null ? null : Math.max(0, 100 - window.usedPercent),
      used: null,
      limit: null,
      remaining: null,
      unit: "percent",
      limitReached: window.usedPercent == null ? null : window.usedPercent >= 100,
      allowed: null,
    })),
    overage: null,
  };
}

/** Process-wide unified AI usage store shared by usage checks, run reports, and `/metrics`. */
export const aiUsageStore = createAiUsageStore();
