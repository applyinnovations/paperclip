import type { AiProvider, AiUnifiedAccountUsageSummary } from "@paperclipai/shared";
import { aiUsageStore, sanitizeOpaqueAccountId, type AiUsageStore } from "./ai-usage-store.js";

export const DEFAULT_PREEMPTIVE_QUOTA_HOLD_PERCENT = 90;
const FALLBACK_PREEMPTIVE_HOLD_MS = 15 * 60_000;

export interface PreemptiveQuotaHold {
  provider: AiProvider;
  accountId: string;
  connectionId: string | null;
  windowId: string;
  windowLabel: string;
  usedPercent: number;
  projectedUsedPercentAtReset: number | null;
  thresholdPercent: number;
  reason: "used_percent_threshold" | "projected_runout";
  resetAt: Date;
  resetReported: boolean;
  observedAt: string;
}

function formatPercent(value: number): string {
  const clamped = Math.max(0, Math.min(100, Math.round(value * 10) / 10));
  return Number.isInteger(clamped) ? `${clamped}%` : `${clamped.toFixed(1)}%`;
}

function formatShortIsoUtc(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const normalized = new Date(parsed).toISOString();
  if (normalized.endsWith(":00.000Z")) return `${normalized.slice(0, -8)}Z`;
  if (normalized.endsWith(".000Z")) return `${normalized.slice(0, -5)}Z`;
  return normalized;
}

/**
 * Formats one concise line summarizing the bound account's remaining quota per
 * known active window and its next reset time (APP-6362).
 *
 * Unknown, unavailable, stale, or already-reset windows are omitted — never
 * displays `0%` or fabricated values. Returns `null` when no known active
 * window exists.
 */
export function formatAiQuotaContextLine(
  summary: AiUnifiedAccountUsageSummary | null,
  options?: { nowMs?: number },
): string | null {
  if (!summary) return null;
  const nowMs = options?.nowMs ?? Date.now();
  const segments: string[] = [];

  for (const window of summary.windows) {
    if (window.status !== "ok") continue;
    if (window.usedPercent == null || !Number.isFinite(window.usedPercent)) continue;
    if (window.resetAt != null) {
      const resetMs = Date.parse(window.resetAt);
      if (Number.isFinite(resetMs) && resetMs <= nowMs) continue;
    }
    const label = (window.windowLabel || window.windowId).trim();
    const remaining = formatPercent(100 - window.usedPercent);
    const resetPart = window.resetAt ? ` (resets ${formatShortIsoUtc(window.resetAt)})` : "";
    segments.push(`${label} ${remaining} remaining${resetPart}`);
  }

  if (segments.length === 0) return null;
  return `AI quota (${summary.provider}): ${segments.join(", ")}`;
}

/**
 * Resolves the configured pre-emptive hold utilization threshold percentage
 * (default 90%, overridable via `PAPERCLIP_AI_QUOTA_PREEMPTIVE_HOLD_PERCENT`).
 */
export function getPreemptiveQuotaHoldThresholdPercent(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override > 0 && override <= 100) {
    return override;
  }
  const raw = process.env.PAPERCLIP_AI_QUOTA_PREEMPTIVE_HOLD_PERCENT;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 100) return parsed;
  }
  return DEFAULT_PREEMPTIVE_QUOTA_HOLD_PERCENT;
}

/**
 * Determines whether a run is low-priority and therefore eligible for
 * pre-emptive quota holding (Decision D4 / APP-6362).
 *
 * `high` and `critical` issues and manual on-demand runs are NEVER held
 * pre-emptively.
 */
export function isLowPriorityRun(input: {
  invocationSource?: string | null;
  triggerDetail?: string | null;
  wakeReason?: string | null;
  issuePriority?: string | null;
}): boolean {
  if (input.invocationSource === "on_demand" && input.triggerDetail === "manual") return false;
  if (input.issuePriority === "critical" || input.issuePriority === "high") return false;
  if (input.issuePriority === "low") return true;
  if (input.invocationSource === "timer") return true;
  if (
    input.wakeReason === "heartbeat_timer"
    || input.wakeReason === "routine"
    || input.wakeReason?.startsWith("routine_")
  ) {
    return true;
  }
  return false;
}

/**
 * Evaluates whether a bound AI account should trigger a pre-emptive hold for
 * low-priority runs based on `aiUsageStore` (Decision D4 / APP-6362).
 *
 * Triggers when ANY known active window has:
 * - `usedPercent >= thresholdPercent` (default 90), OR
 * - `forecast.projectedUsedPercentAtReset > 100`.
 *
 * When multiple windows trigger, picks the one with the earliest future reset
 * so held runs recheck as soon as the nearest window resets.
 */
export function evaluatePreemptiveQuotaHold(input: {
  provider: AiProvider;
  accountId: string;
  connectionId?: string | null;
  companySlug: string;
  now?: Date;
  thresholdPercent?: number;
  store?: AiUsageStore;
}): PreemptiveQuotaHold | null {
  const store = input.store ?? aiUsageStore;
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const thresholdPercent = getPreemptiveQuotaHoldThresholdPercent(input.thresholdPercent);

  const summary = store.getAccount(input.provider, input.accountId, input.companySlug);
  if (!summary) return null;

  let chosen: PreemptiveQuotaHold | null = null;
  for (const window of summary.windows) {
    // An interactive subscription check is informational and cannot schedule work.
    if (window.source === "check" && (input.provider === "openai" || input.provider === "google")) continue;
    if (window.status !== "ok") continue;
    if (window.usedPercent == null || !Number.isFinite(window.usedPercent)) continue;

    let resetMs: number | null = null;
    if (window.resetAt != null) {
      const parsed = Date.parse(window.resetAt);
      if (Number.isFinite(parsed)) {
        if (parsed <= nowMs) continue;
        resetMs = parsed;
      }
    }

    const projected = window.forecast.projectedUsedPercentAtReset;
    const hitUsedThreshold = window.usedPercent >= thresholdPercent;
    const hitProjectedRunout = projected != null && Number.isFinite(projected) && projected > 100;
    if (!hitUsedThreshold && !hitProjectedRunout) continue;

    const resetReported = resetMs !== null;
    const resetAt = new Date(resetMs ?? nowMs + FALLBACK_PREEMPTIVE_HOLD_MS);
    const candidate: PreemptiveQuotaHold = {
      provider: summary.provider,
      accountId: summary.accountId,
      connectionId: input.connectionId ?? null,
      windowId: window.windowId,
      windowLabel: window.windowLabel || window.windowId,
      usedPercent: window.usedPercent,
      projectedUsedPercentAtReset: projected,
      thresholdPercent,
      reason: hitUsedThreshold ? "used_percent_threshold" : "projected_runout",
      resetAt,
      resetReported,
      observedAt: window.observedAt,
    };

    if (!chosen || candidate.resetAt.getTime() < chosen.resetAt.getTime()) {
      chosen = candidate;
    }
  }

  return chosen;
}

/**
 * Canonical deduplication key for board notices per `(accountId, windowId, resetAt)`
 * tuple (APP-1003 / APP-6362).
 */
export function quotaHoldNoticeKey(input: {
  accountId: string;
  windowId: string;
  resetAt: Date | string;
}): string {
  const accountId = sanitizeOpaqueAccountId(input.accountId);
  const windowId = (input.windowId || "default").trim();
  const resetIso = typeof input.resetAt === "string"
    ? (Number.isFinite(Date.parse(input.resetAt)) ? new Date(input.resetAt).toISOString() : input.resetAt)
    : input.resetAt.toISOString();
  return `${accountId}:${windowId}:${resetIso}`;
}

/**
 * Deduplicates board notice emissions so that multiple agents or runs hitting
 * the same `(companyId, accountId, windowId, resetAt)` hold emit exactly one
 * board notice per reset cycle (APP-1003).
 */
export function createQuotaHoldNoticeDeduplicator(options?: { maxEntries?: number }) {
  const maxEntries = options?.maxEntries ?? 2000;
  const seen = new Map<string, number>();

  function prune(nowMs: number) {
    for (const [key, resetAtMs] of seen) {
      if (resetAtMs <= nowMs) seen.delete(key);
    }
    while (seen.size > maxEntries) {
      seen.delete(seen.keys().next().value!);
    }
  }

  return {
    /**
     * Claims the right to emit a board notice for `(companyId, accountId, windowId, resetAt)`.
     * Returns `true` only on the first claim for this reset cycle; subsequent claims return `false`.
     */
    claim(input: {
      companyId: string;
      accountId: string;
      windowId: string;
      resetAt: Date | string;
      nowMs?: number;
    }): boolean {
      const nowMs = input.nowMs ?? Date.now();
      prune(nowMs);
      const resetAtMs = typeof input.resetAt === "string" ? Date.parse(input.resetAt) : input.resetAt.getTime();
      const effectiveResetMs = Number.isFinite(resetAtMs) ? resetAtMs : nowMs + FALLBACK_PREEMPTIVE_HOLD_MS;
      const key = `${input.companyId}\0${quotaHoldNoticeKey(input)}`;
      const existing = seen.get(key);
      if (existing !== undefined && existing > nowMs) {
        return false;
      }
      seen.set(key, effectiveResetMs);
      return true;
    },
    clear(): void {
      seen.clear();
    },
    get size(): number {
      return seen.size;
    },
  };
}

/** Process-wide deduplicator for board notices emitted on quota holds (APP-1003). */
export const quotaHoldNoticeDeduplicator = createQuotaHoldNoticeDeduplicator();
