# APP-6362: Quota context line and pre-emptive low-priority holds

- Branch: `release/2026-12-13`, [APP-8044 PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-8044-build-classify-antigravity-ai-credits-balance-refusal-derive-quota-reset-time-and-gate-shared-connection-siblin)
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

## APP-8044 follow-up

Antigravity can end a turn with a low-credit warning and no tool call.
The ACP runtime now reports a terminal quota failure and uses its admitted
session to read a missing Gemini reset. Unrecognized warnings on tool-free
turns generate a redacted provider notice. A plugin cannot change how the
runner classifies a completed ACP turn or gate a sibling before dispatch.

A confirmed refusal applies to all priorities on the same managed account
and quota scope. The server saves a missing reset from active Gemini usage
and rechecks the store when it reads older failures. Reported Antigravity
windows can span a week. With no reset, a one-hour cooldown starts at the
failure time and leaves the original billing refusal terminal. The existing
failover, wait and notice paths use the same connection evidence.
