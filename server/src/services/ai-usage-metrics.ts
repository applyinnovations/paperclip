/**
 * Prometheus exposition for unified AI provider usage & quota burn-rate metrics
 * on `/metrics` (APP-6361).
 *
 * Labels carry `provider`, opaque `account_id` (never an email address),
 * `company_slug`, and (for window-level metrics) `window_id`.
 */
import { Counter, Gauge, type Registry } from "@prometheus-io/client";
import { aiUsageStore, sanitizeOpaqueAccountId, type AiUsageStore } from "./ai-usage-store.js";

export const AI_USAGE_METRIC_NAMES = [
  "paperclip_ai_usage_used_percent",
  "paperclip_ai_usage_reset_timestamp_seconds",
  "paperclip_ai_usage_last_observed_timestamp_seconds",
  "paperclip_ai_usage_check_failures_total",
  "paperclip_ai_usage_check_failing",
  "paperclip_ai_usage_projected_used_percent_at_reset",
  "paperclip_ai_usage_projected_runout_timestamp_seconds",
] as const;

const toEpochSeconds = (iso: string | null): number | null => {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms / 1000 : null;
};

export function registerAiUsageMetrics(registry: Registry, store: AiUsageStore = aiUsageStore): void {
  new Gauge({
    name: "paperclip_ai_usage_used_percent",
    help: "Observed AI provider quota utilization percentage (0..100+); omitted when unavailable.",
    labelNames: ["provider", "account_id", "company_slug", "window_id"],
    registers: [registry],
    collect() {
      this.reset();
      for (const account of store.listAccounts()) {
        const accountId = sanitizeOpaqueAccountId(account.accountId);
        for (const window of account.windows) {
          if ((window.status === "ok" || window.status === "stale") && window.usedPercent != null) {
            this.set(
              {
                provider: account.provider,
                account_id: accountId,
                company_slug: account.companySlug,
                window_id: window.windowId,
              },
              window.usedPercent,
            );
          }
        }
      }
    },
  });

  new Gauge({
    name: "paperclip_ai_usage_reset_timestamp_seconds",
    help: "Unix epoch timestamp in seconds when the AI provider usage window resets.",
    labelNames: ["provider", "account_id", "company_slug", "window_id"],
    registers: [registry],
    collect() {
      this.reset();
      for (const account of store.listAccounts()) {
        const accountId = sanitizeOpaqueAccountId(account.accountId);
        for (const window of account.windows) {
          const resetSeconds = toEpochSeconds(window.resetAt);
          if (resetSeconds != null) {
            this.set(
              {
                provider: account.provider,
                account_id: accountId,
                company_slug: account.companySlug,
                window_id: window.windowId,
              },
              resetSeconds,
            );
          }
        }
      }
    },
  });

  new Gauge({
    name: "paperclip_ai_usage_last_observed_timestamp_seconds",
    help: "Unix epoch timestamp in seconds of the last successful AI usage observation for this account.",
    labelNames: ["provider", "account_id", "company_slug"],
    registers: [registry],
    collect() {
      this.reset();
      for (const account of store.listAccounts()) {
        const accountId = sanitizeOpaqueAccountId(account.accountId);
        const observedSeconds = toEpochSeconds(account.lastObservedAt) ?? 0;
        this.set(
          {
            provider: account.provider,
            account_id: accountId,
            company_slug: account.companySlug,
          },
          observedSeconds,
        );
      }
    },
  });

  new Counter({
    name: "paperclip_ai_usage_check_failures_total",
    help: "Total failed AI provider usage checks for this account.",
    labelNames: ["provider", "account_id", "company_slug"],
    registers: [registry],
    collect() {
      this.reset();
      for (const account of store.listAccounts()) {
        const accountId = sanitizeOpaqueAccountId(account.accountId);
        this.inc(
          {
            provider: account.provider,
            account_id: accountId,
            company_slug: account.companySlug,
          },
          account.checkFailureCount,
        );
      }
    },
  });

  new Gauge({
    name: "paperclip_ai_usage_check_failing",
    help: "1 when the last AI provider usage check failed or the account is unavailable, 0 when ok.",
    labelNames: ["provider", "account_id", "company_slug"],
    registers: [registry],
    collect() {
      this.reset();
      for (const account of store.listAccounts()) {
        const accountId = sanitizeOpaqueAccountId(account.accountId);
        this.set(
          {
            provider: account.provider,
            account_id: accountId,
            company_slug: account.companySlug,
          },
          account.lastCheckFailed || account.status === "unavailable" ? 1 : 0,
        );
      }
    },
  });

  new Gauge({
    name: "paperclip_ai_usage_projected_used_percent_at_reset",
    help: "Projected AI provider quota utilization percentage at window reset based on recent burn rate.",
    labelNames: ["provider", "account_id", "company_slug", "window_id"],
    registers: [registry],
    collect() {
      this.reset();
      for (const account of store.listAccounts()) {
        const accountId = sanitizeOpaqueAccountId(account.accountId);
        for (const window of account.windows) {
          if (
            (window.status === "ok" || window.status === "stale")
            && window.forecast.projectedUsedPercentAtReset != null
          ) {
            this.set(
              {
                provider: account.provider,
                account_id: accountId,
                company_slug: account.companySlug,
                window_id: window.windowId,
              },
              window.forecast.projectedUsedPercentAtReset,
            );
          }
        }
      }
    },
  });

  new Gauge({
    name: "paperclip_ai_usage_projected_runout_timestamp_seconds",
    help: "Projected Unix epoch timestamp in seconds when the window hits 100% utilization, or 0 if not projected to run out before reset.",
    labelNames: ["provider", "account_id", "company_slug", "window_id"],
    registers: [registry],
    collect() {
      this.reset();
      for (const account of store.listAccounts()) {
        const accountId = sanitizeOpaqueAccountId(account.accountId);
        for (const window of account.windows) {
          if ((window.status === "ok" || window.status === "stale") && window.usedPercent != null) {
            const runoutSeconds = toEpochSeconds(window.forecast.projectedRunoutAt) ?? 0;
            this.set(
              {
                provider: account.provider,
                account_id: accountId,
                company_slug: account.companySlug,
                window_id: window.windowId,
              },
              runoutSeconds,
            );
          }
        }
      }
    },
  });
}
