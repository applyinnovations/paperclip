import type { AiAuthMethod, AiProvider } from "./ai-connections.js";
import type { AiProviderRouting } from "./ai-provider-routing.js";

/** A provider observation, never an estimate from Paperclip's run costs. */
export interface AiConnectionUsageLimit {
  id: string;
  label: string;
  /** Null means the account-wide allowance; named model/features stay separate. */
  scope: string | null;
  windowDurationSeconds: number | null;
  /** Provider-named reset cadence when no exact duration is available. */
  resetInterval?: string | null;
  resetsAt: string | null;
  usedPercent: number | null;
  remainingPercent: number | null;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  disabled?: boolean;
  observedAt?: string;
  unit: string | null;
  limitReached: boolean | null;
  /** Only set when the provider reports admission explicitly. */
  allowed: boolean | null;
}

export interface AiConnectionUsageOverage {
  enabled: boolean | null;
  /** Null when enabling overage does not prove a funded usable balance. */
  available: boolean | null;
  unlimited: boolean | null;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  balance: number | null;
  unit: string | null;
}

/**
 * The last successful provider observation, kept while a later check failed.
 * It is always stale: its limits describe the account at `checkedAt`, not now.
 */
export interface AiConnectionUsageLastGood {
  stale: true;
  /** When the provider returned this observation. */
  checkedAt: string;
  source: string | null;
  planType: string | null;
  limits: AiConnectionUsageLimit[];
  overage: AiConnectionUsageOverage | null;
}

export interface AiConnectionUsage {
  connectionId: string;
  grantId: string;
  provider: AiProvider;
  method: AiAuthMethod;
  status: "ok" | "unsupported" | "unavailable" | "error";
  /** When Paperclip last asked the provider. A cached result keeps its original time. */
  checkedAt: string;
  source: string | null;
  planType: string | null;
  limits: AiConnectionUsageLimit[];
  overage: AiConnectionUsageOverage | null;
  errorCode?: "unsupported" | "connection_unavailable" | "authentication_required" | "permission_denied" | "rate_limited" | "provider_unavailable" | "invalid_response" | "passive_telemetry_only";
  message?: string;
  /**
   * Set on a failed check that is backed off: Paperclip sends no new provider
   * check for this credential before this time and returns this result instead.
   */
  retryAt?: string;
  /**
   * Only on a failed check: the previous successful observation for the same
   * credential. `limits` and `overage` of a failed result stay empty, so a
   * failed check never reads as zero, fresh or exhausted usage.
   */
  lastGood?: AiConnectionUsageLastGood;
}

export type AiUsageObservationSource = "check" | "run";
export type AiUsageWindowStatus = "ok" | "stale" | "unavailable";

export interface AiUsageWindowForecast {
  burnRatePercentPerHour1h: number | null;
  burnRatePercentPerHour6h: number | null;
  projectedUsedPercentAtReset: number | null;
  projectedRunoutAt: string | null;
  headroomPercent: number | null;
}

export interface AiUnifiedUsageWindowRecord {
  provider: AiProvider;
  /** Opaque stable account identifier (never an email address). */
  accountId: string;
  companySlug: string;
  windowId: string;
  windowLabel: string;
  admission?: "allowed" | "warning" | "rejected" | null;
  remainingAmount?: number | null;
  disabled?: boolean;
  /** 0..100+ when known; null when unknown/unavailable (never coerced to 0). */
  usedPercent: number | null;
  resetAt: string | null;
  observedAt: string;
  source: AiUsageObservationSource;
  status: AiUsageWindowStatus;
  unavailableReason: string | null;
  forecast: AiUsageWindowForecast;
}

export interface AiUnifiedAccountUsageSummary {
  provider: AiProvider;
  accountId: string;
  companySlug: string;
  /** Current reported tier. A newer quota notice may omit this field. */
  planType?: string | null;
  planObservedAt?: string | null;
  status: AiUsageWindowStatus;
  unavailableReason: string | null;
  lastObservedAt: string | null;
  lastCheckAt: string | null;
  lastCheckFailed: boolean;
  checkFailureCount: number;
  windows: AiUnifiedUsageWindowRecord[];
}

export function supportsAiConnectionUsage(
  provider: AiProvider,
  method: AiAuthMethod,
  routing?: Pick<AiProviderRouting, "kind">,
): boolean {
  if (method === "subscription") {
    return !routing && (provider === "openai" || provider === "anthropic" || provider === "xai" || provider === "google");
  }
  return provider === "openrouter" || routing?.kind === "boundless";
}

/**
 * Only documented public APIs are eligible for automated periodic background
 * polling. Consumer OAuth / undocumented endpoints are never background-polled.
 */
export function supportsBackgroundAiUsagePolling(provider: AiProvider, method: AiAuthMethod): boolean {
  return provider === "openrouter" && method === "api_key";
}

/**
 * Providers whose subscription usage is collected strictly via passive
 * runner telemetry (never active HTTP probing or spoofed User-Agent headers).
 */
export function isPassiveOnlyAiUsageProvider(provider: AiProvider, method: AiAuthMethod): boolean {
  return method === "subscription" && provider === "anthropic";
}
