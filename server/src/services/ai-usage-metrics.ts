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
  "paperclip_ai_usage_plan_info",
  "paperclip_ai_usage_used_percent",
  "paperclip_ai_usage_remaining_amount",
  "paperclip_ai_usage_window_disabled",
  "paperclip_ai_usage_reset_timestamp_seconds",
  "paperclip_ai_usage_last_observed_timestamp_seconds",
  "paperclip_ai_usage_last_activity_timestamp_seconds",
  "paperclip_ai_usage_check_failures_total",
  "paperclip_ai_usage_check_failing",
  "paperclip_ai_usage_report_status",
  "paperclip_ai_usage_window_observed_timestamp_seconds",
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
    name: "paperclip_ai_usage_plan_info",
    help: "Current Codex plan reported by the client. Omitted when unavailable or stale.",
    labelNames: ["provider", "account_id", "company_slug", "plan_type"],
    registers: [registry],
    collect() {
      this.reset();
      for (const account of store.listAccounts({ provider: "openai" })) {
        if (!account.planType) continue;
        this.set({
          provider: account.provider, account_id: account.accountId,
          company_slug: account.companySlug, plan_type: account.planType,
        }, 1);
      }
    },
  });

  for (const [name, help] of [
    ["paperclip_ai_usage_remaining_amount", "Provider-reported units remaining in this quota window."],
    ["paperclip_ai_usage_window_disabled", "One when the provider explicitly disables this quota window."],
  ] as const) {
    new Gauge({
      name, help,
      labelNames: ["provider", "account_id", "company_slug", "window_id"],
      registers: [registry],
      collect() {
        this.reset();
        for (const account of store.listAccounts()) {
          for (const window of account.windows) {
            const value = name === "paperclip_ai_usage_window_disabled"
              ? (window.disabled ? 1 : null)
              : (window.disabled ? null : window.remainingAmount);
            if (value == null || !Number.isFinite(value) || value < 0) continue;
            this.set({
              provider: account.provider, account_id: sanitizeOpaqueAccountId(account.accountId),
              company_slug: account.companySlug, window_id: window.windowId,
            }, value);
          }
        }
      },
    });
  }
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
    name: "paperclip_ai_usage_last_activity_timestamp_seconds",
    help: "Last owner-attributed subscription token activity within 24 hours, in Unix seconds. Omitted when unknown.",
    labelNames: ["provider", "account_id", "company_slug"],
    registers: [registry],
    collect() {
      this.reset();
      for (const activity of store.listActivity()) {
        this.set({
          provider: activity.provider, account_id: activity.accountId, company_slug: activity.companySlug,
        }, activity.lastActivitySeconds);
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
    help: "1 only when an actual provider usage check failed. Missing passive data is not a check failure.",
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
          account.lastCheckFailed ? 1 : 0,
        );
      }
    },
  });

  new Gauge({
    name: "paperclip_ai_usage_report_status",
    help: "Quota report state: 0 current, 1 check failed, 2 no percentage, 3 awaiting report, 4 stale, 5 login required.",
    labelNames: ["provider", "account_id", "company_slug"],
    registers: [registry],
    collect() {
      this.reset();
      for (const account of store.listAccounts()) {
        const value = account.lastCheckFailed ? (account.unavailableReason === "authentication_required" ? 5 : 1)
          : account.status === "ok" ? 0 : account.status === "stale" ? 4 : account.lastObservedAt ? 2 : 3;
        this.set({ provider: account.provider, account_id: sanitizeOpaqueAccountId(account.accountId),
          company_slug: account.companySlug }, value);
      }
    },
  });

  new Gauge({
    name: "paperclip_ai_usage_window_observed_timestamp_seconds",
    help: "Time of the last report for this specific quota window, in Unix seconds.",
    labelNames: ["provider", "account_id", "company_slug", "window_id"],
    registers: [registry],
    collect() {
      this.reset();
      for (const account of store.listAccounts()) {
        for (const window of account.windows) {
          const at = toEpochSeconds(window.observedAt);
          if (at != null) this.set({ provider: account.provider, account_id: sanitizeOpaqueAccountId(account.accountId),
            company_slug: account.companySlug, window_id: window.windowId }, at);
        }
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
            !account.lastCheckFailed && window.status === "ok"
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
          if (!account.lastCheckFailed && window.status === "ok" && window.usedPercent != null) {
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
