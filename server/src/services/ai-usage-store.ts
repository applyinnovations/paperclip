import { createHash } from "node:crypto";
import type { UsageCheckpoint } from "./ai-usage-checkpoint.js";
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
  admission?: AiUnifiedUsageWindowRecord["admission"];
  remainingAmount?: number | null;
  disabled?: boolean;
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
  lastActivitySeconds?: number | null;
  plan?: { type: string | null; observedAt: string; changedAt?: string };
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

// Provider strings can contain arbitrary identifiers. Only keep known Codex
// tiers in the account checkpoint, API and metric labels.
const codexPlans = new Set(["free", "go", "plus", "pro", "promax", "pro_lite", "team", "business", "enterprise", "edu"]);

function recordPlan(account: StoredAccount, value: string | null | undefined, observedAt: string, nowMs: number) {
  if (account.provider !== "openai" || typeof value !== "string") return;
  const at = Date.parse(observedAt);
  const prior = account.plan;
  if (!Number.isFinite(at) || at > nowMs || (prior && at < Date.parse(prior.observedAt))) return;
  // An explicit unknown tier revokes the old label. Keep the timestamp so
  // replaying an earlier observation cannot restore it.
  const normalized = value.toLowerCase();
  const type = codexPlans.has(normalized) ? normalized : null;
  // Do not project a rate across a change in the plan's denominator.
  const changedAt = prior && prior.type !== type ? observedAt : prior?.changedAt;
  account.plan = { type, observedAt, changedAt };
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
  if (usedPercent != null && effectiveRate != null && resetAtMs != null && resetAtMs > observedAtMs) {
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
  usage: Pick<AiConnectionUsage, "status" | "checkedAt" | "limits" | "errorCode"> & Partial<Pick<AiConnectionUsage, "planType">>;
}

export interface RunObservationInput {
  provider: AiProvider;
  accountId: string;
  companySlug: string;
  snapshot: ProviderRateLimitSnapshot;
}

export type UsageConnection = Pick<StoredAccount, "provider" | "accountId" | "companySlug" | "lastActivitySeconds">;

// WHAM names the same two Codex buckets primary_window / secondary_window.
// Keep the runner IDs, including the scope on distinct metered features.
function canonicalWindowId(provider: AiProvider, id: string): string {
  if (provider !== "openai") return id;
  if (id === "codex.primary_window") return "codex.primary";
  if (id === "codex.secondary_window") return "codex.secondary";
  return id;
}

export function createAiUsageStore(options: AiUsageStoreOptions = {}) {
  const maxAccounts = options.maxAccounts ?? DEFAULT_MAX_ACCOUNTS;
  const maxSamplesPerWindow = options.maxSamplesPerWindow ?? DEFAULT_MAX_SAMPLES_PER_WINDOW;
  const historyWindowMs = options.historyWindowMs ?? DEFAULT_HISTORY_WINDOW_MS;
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const now = options.now ?? Date.now;
  const accounts = new Map<string, StoredAccount>();
  let changed: (() => void) | undefined;
  let inventory = new Set<string>();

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
      const resetChanged = previous.resetAt !== sample.resetAt;
      const crossedReset = previous.resetAt != null && sample.at >= previous.resetAt;
      const sharpDrop = previous.usedPercent - sample.usedPercent >= RESET_DROP_THRESHOLD_PERCENT;
      if (resetChanged || crossedReset || sharpDrop) {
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
      admission?: AiUnifiedUsageWindowRecord["admission"];
      remainingAmount?: number | null;
      disabled?: boolean;
      usedPercent: number | null;
      resetAt: string | null;
      observedAt: string;
      observedAtMs: number;
      source: AiUsageObservationSource;
      unavailableReason: string | null;
    },
  ): void {
    incoming.windowId = canonicalWindowId(account.provider, incoming.windowId);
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
      existing.admission = incoming.admission;
      existing.remainingAmount = incoming.remainingAmount;
      existing.disabled = incoming.disabled;
      if (incoming.usedPercent == null) existing.samples = [];
      // Complete reports can omit a previously known deadline. Never carry it
      // across a reset or into a different provider period.
      existing.resetAt = incoming.resetAt;
      existing.resetAtMs = resetAtMs;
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
      admission: incoming.admission,
      remainingAmount: incoming.remainingAmount,
      disabled: incoming.disabled,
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
    if ((window.resetAtMs != null && window.resetAtMs <= at) || at - window.observedAtMs > staleAfterMs) {
      status = "stale";
      unavailableReason = null;
    } else if (window.disabled) {
      status = "unavailable";
      unavailableReason = "window_disabled";
    } else if (window.usedPercent == null && window.remainingAmount == null) {
      status = "unavailable";
      unavailableReason = unavailableReason ?? "missing_used_percent";

    } else {
      status = "ok";
      unavailableReason = null;
    }
    const changedAt = parseTimestampMs(account.plan?.changedAt);
    const samples = status === "ok" && window.resetAtMs != null ? window.samples : [];
    const forecast = computeWindowForecast({
      samples: changedAt != null && samples.length && samples[0]!.at < changedAt
        ? samples.filter((sample) => sample.at >= changedAt) : samples,
      usedPercent: status === "ok" ? window.usedPercent : null,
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
      admission: window.admission,
      remainingAmount: window.remainingAmount,
      disabled: window.disabled,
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
    const measuredAt = parseTimestampMs(account.plan?.observedAt);
    const plan = account.plan?.type && measuredAt != null && measuredAt <= at && at - measuredAt <= staleAfterMs
      ? account.plan : null;
    let status: AiUsageWindowStatus = "unavailable";
    if (windows.some((window) => window.status === "ok")) status = "ok";
    else if (windows.some((window) => window.status === "stale")) status = "stale";
    return {
      provider: account.provider,
      accountId: account.accountId,
      companySlug: account.companySlug,
      planType: plan?.type ?? null,
      planObservedAt: plan?.observedAt ?? null,
      status,
      unavailableReason: account.unavailableReason ?? (status === "ok" ? null
        : status === "stale" ? "stale_observation" : windows.length ? "missing_used_percent" : "no_observations"),
      lastObservedAt: account.lastObservedAt,
      lastCheckAt: account.lastCheckAt,
      lastCheckFailed: account.lastCheckFailed,
      checkFailureCount: account.checkFailureCount,
      windows,
    };
  }

  return {
    // Inventory includes passive subscriptions even before the first run.
    // Only restore entries that still belong to an enabled connection.
    syncConnections(connections: UsageConnection[], saved: UsageCheckpoint = []) {
      const current = new Set<string>();
      const byKey = new Map(saved.map(a => [accountKey(a.provider, a.accountId, a.companySlug), a]));
      for (const connection of connections) {
        const { provider, accountId, companySlug } = connection;
        const key = accountKey(provider, sanitizeOpaqueAccountId(accountId), normalizeCompanySlug(companySlug));
        const multipleGrants = current.has(key);
        current.add(key);
        const prior = byKey.get(key);
        const existing = accounts.has(key);
        const account = getOrCreateAccount(provider, accountId, companySlug);
        // Activity comes only from the current inventory query. Never restore it
        // from quota observations or refresh a quota timestamp because of it.
        // The series has no grant label. Fail closed on ambiguous accounts.
        account.lastActivitySeconds = multipleGrants ? null : connection.lastActivitySeconds;
        if (!prior || existing) continue;
        account.lastObservedAt = prior.lastObservedAt;
        account.lastObservedAtMs = parseTimestampMs(prior.lastObservedAt);
        if (prior.plan && provider === "openai" && (prior.plan.type === null || codexPlans.has(prior.plan.type))
          && (!prior.plan.changedAt || Date.parse(prior.plan.changedAt) <= Date.parse(prior.plan.observedAt))
          && Date.parse(prior.plan.observedAt) <= Math.min(now(), account.lastObservedAtMs ?? 0)) {
          account.plan = { ...prior.plan };
        }
        account.lastCheckAt = prior.lastCheckAt;
        account.lastCheckFailed = prior.lastCheckFailed;
        account.checkFailureCount = prior.checkFailureCount;
        account.unavailableReason = prior.unavailableReason;
        for (const window of prior.windows) {
          const observedAtMs = Date.parse(window.observedAt);
          if (observedAtMs > now()) continue;
          const id = canonicalWindowId(provider, window.windowId);
          if ((account.windows.get(id)?.observedAtMs ?? -1) > observedAtMs) continue;
          account.windows.set(id, {
            ...window, windowId: id, observedAtMs, resetAtMs: parseTimestampMs(window.resetAt),
            samples: window.samples.filter(s => s.at >= now() - historyWindowMs && s.at <= observedAtMs && s.resetAt === parseTimestampMs(window.resetAt)).slice(-maxSamplesPerWindow),
          });
        }
      }
      let removed = false;
      for (const key of inventory) {
        if (!current.has(key)) removed = accounts.delete(key) || removed;
      }
      inventory = current;
      if (removed) changed?.();
    },

    onChange(listener: (() => void) | undefined) {
      changed = listener;
    },

    checkpoint(): UsageCheckpoint {
      return [...accounts.values()].filter(a => a.lastObservedAt || a.lastCheckAt).map(account => ({
        provider: account.provider, accountId: account.accountId, companySlug: account.companySlug,
        plan: account.plan && { ...account.plan }, lastObservedAt: account.lastObservedAt, lastCheckAt: account.lastCheckAt,
        lastCheckFailed: account.lastCheckFailed, checkFailureCount: account.checkFailureCount,
        unavailableReason: account.unavailableReason,
        windows: [...account.windows.values()].map(({ observedAtMs, resetAtMs, ...window }) => window),
      }));
    },

    recordCheckObservation(input: CheckObservationInput): AiUnifiedAccountUsageSummary | null {
      if (input.usage.status === "unsupported") return null;
      const account = getOrCreateAccount(input.provider, input.accountId, input.companySlug);
      const checkedAtMs = parseTimestampMs(input.usage.checkedAt) ?? now();
      const checkedAtIso = new Date(checkedAtMs).toISOString();
      if (account.lastCheckAt && checkedAtMs < Date.parse(account.lastCheckAt)) return buildAccountSummary(account, now());
      account.lastCheckAt = checkedAtIso;

      if (input.usage.status === "ok") {
        recordPlan(account, input.usage.planType, input.usage.checkedAt, now());
        account.lastCheckFailed = false;
        account.unavailableReason = null;
        if (account.lastObservedAtMs == null || checkedAtMs >= account.lastObservedAtMs) {
          account.lastObservedAtMs = checkedAtMs;
          account.lastObservedAt = checkedAtIso;
        }
        // The Google CLI returns the full set of supported buckets in one read.
        if (input.provider === "google" && checkedAtMs >= (account.lastObservedAtMs ?? 0)) {
          const reported = new Set(input.usage.limits.map(limit => limit.id));
          for (const id of account.windows.keys()) if (!reported.has(id)) account.windows.delete(id);
        }
        for (const limit of input.usage.limits) {
          if (!/^[a-zA-Z0-9_.:-]{1,160}$/.test(limit.id)) continue;
          const measuredAt = parseTimestampMs(limit.observedAt) ?? checkedAtMs;
          if (measuredAt > checkedAtMs) continue;
          upsertWindow(account, {
            windowId: limit.id,
            windowLabel: limit.label,
            usedPercent: limit.disabled ? null : limit.usedPercent,
            admission: limit.allowed === false ? "rejected" : limit.allowed ? "allowed" : null,
            remainingAmount: input.provider === "google" && !limit.disabled ? limit.remaining : null,
            disabled: limit.disabled,
            resetAt: limit.resetsAt,
            observedAt: new Date(measuredAt).toISOString(),
            observedAtMs: measuredAt,
            source: "check",
            unavailableReason: limit.usedPercent == null ? "missing_used_percent" : null,
          });
        }
      } else {
        account.checkFailureCount += 1;
        account.lastCheckFailed = true;
        account.unavailableReason = input.usage.errorCode ?? "check_failed";
      }

      changed?.();
      return buildAccountSummary(account, now());
    },

    recordRunObservation(input: RunObservationInput): AiUnifiedAccountUsageSummary {
      const account = getOrCreateAccount(input.provider, input.accountId, input.companySlug);
      const observedAtMs = parseTimestampMs(input.snapshot.observedAt) ?? now();
      const observedAtIso = new Date(observedAtMs).toISOString();
      if (input.snapshot.provider === input.provider) {
        recordPlan(account, input.snapshot.planType, input.snapshot.observedAt, now());
      }

      if (account.lastObservedAtMs == null || observedAtMs >= account.lastObservedAtMs) {
        account.lastObservedAtMs = observedAtMs;
        account.lastObservedAt = observedAtIso;
      }

      for (const window of input.snapshot.windows) {
        const measuredAt = parseTimestampMs(window.observedAt ?? null) ?? observedAtMs;
        if (measuredAt > observedAtMs || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(window.id)) continue;
        upsertWindow(account, {
          windowId: window.id,
          windowLabel: window.label,
          usedPercent: window.disabled ? null : window.usedPercent,
          admission: window.status,
          remainingAmount: window.disabled ? null : window.remainingAmount,
          disabled: window.disabled,
          resetAt: window.resetsAt,
          observedAt: new Date(measuredAt).toISOString(),
          observedAtMs: measuredAt,
          source: "run",
          unavailableReason: window.usedPercent == null ? "missing_used_percent" : null,
        });
      }

      changed?.();
      return buildAccountSummary(account, now());
    },

    getAccount(provider: AiProvider, rawAccountId: string, rawCompanySlug: string): AiUnifiedAccountUsageSummary | null {
      const key = accountKey(provider, sanitizeOpaqueAccountId(rawAccountId), normalizeCompanySlug(rawCompanySlug));
      const account = accounts.get(key);
      return account ? buildAccountSummary(account, now()) : null;
    },

    listActivity() {
      const at = now() / 1000;
      return [...accounts.values()].flatMap(({ provider, accountId, companySlug, lastActivitySeconds }) =>
        lastActivitySeconds != null && lastActivitySeconds > at - 86400 && lastActivitySeconds <= at
          ? [{ provider, accountId, companySlug, lastActivitySeconds }] : []);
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
      inventory.clear();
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
  const usable = summary.windows.filter((window) => window.usedPercent != null || window.remainingAmount != null);
  if (usable.length === 0) return undefined;
  return {
    stale: true,
    checkedAt: new Date(Math.max(...usable.map(window => Date.parse(window.observedAt)))).toISOString(),
    source: usable.some((w) => w.source === "run") ? "runner_rate_limits" : "usage_check",
    planType: summary.planType ?? null,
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
      observedAt: window.observedAt,
      remaining: window.remainingAmount ?? null,
      disabled: window.disabled,
      unit: window.remainingAmount != null ? "requests" : "percent",
      limitReached: window.admission === "rejected" ? true : window.usedPercent == null ? null : window.usedPercent >= 100,
      allowed: window.admission === "rejected" ? false : window.admission === "allowed" ? true : null,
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
  const usable = summary.windows.filter((window) =>
    window.status !== "stale"
    && (window.usedPercent != null || window.remainingAmount != null || window.disabled || window.resetAt || window.admission));
  if (usable.length === 0) return null;
  return {
    ...identity,
    status: "ok",
    checkedAt: new Date(Math.max(...usable.map(window => Date.parse(window.observedAt)))).toISOString(),
    source: "runner_rate_limits",
    planType: summary.planType ?? null,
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
      observedAt: window.observedAt,
      remaining: window.remainingAmount ?? null,
      disabled: window.disabled,
      unit: window.remainingAmount != null ? "requests" : "percent",
      limitReached: window.admission === "rejected" ? true : window.usedPercent == null ? null : window.usedPercent >= 100,
      allowed: window.admission === "rejected" ? false : window.admission === "allowed" ? true : null,
    })),
    overage: null,
  };
}

/** Process-wide unified AI usage store shared by usage checks, run reports, and `/metrics`. */
export const aiUsageStore = createAiUsageStore();
