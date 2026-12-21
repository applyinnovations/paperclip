# APP-6362: Quota context line and pre-emptive low-priority holds

- Branch: `release/2026-12-13`
- Upstream status: not yet submitted
- Disposition: upstream-pr

## Summary

- Adds `server/src/services/ai-quota-policy.ts` with:
  - `formatAiQuotaContextLine()` to render a concise one-line remaining-quota and next-reset summary from `aiUsageStore` (omitting unavailable/stale/expired windows and never fabricating `0%`).
  - `evaluatePreemptiveQuotaHold()` and `isLowPriorityRun()` to pre-emptively hold low-priority runs (`priority === "low"` or timer/routine wakeups; never `high`/`critical` or manual runs) when any active window reaches `usedPercent >= 90` (configurable via `PAPERCLIP_AI_QUOTA_PREEMPTIVE_HOLD_PERCENT`) or `projectedUsedPercentAtReset > 100`.
  - `createQuotaHoldNoticeDeduplicator()` / `quotaHoldNoticeKey()` to deduplicate board notices to exactly one per `(accountId, windowId, resetAt)` cycle (`APP-1003`).
- Enriches run context (`context.aiQuotaSummary` and `paperclipTaskMarkdown*`) in `server/src/services/heartbeat/execution-configuration.ts`.
  - Checkpoint `1aadbd1962a8`: the summary is built by one helper, `appendAiQuotaSummary`, which also runs on upstream's new warm-cache execution-configuration path. The pre-emptive hold reads issue priority from `readIssueConversationIdentity` in `heartbeat/claimed-run-prefetch.ts`.
- Extends `server/src/services/heartbeat/provider-limit-wait.ts` and `server/src/services/heartbeat.ts` to reuse `#155`'s wait/release machinery for pre-emptive holds so held low-priority runs automatically release at reset.
- Extends `server/src/services/ai-connection-limits.ts` and `server/src/services/attention.ts` to surface active pre-emptive holds as one deduplicated `ai_connection_limit` board notice per `(accountId, windowId, resetAt)`.
