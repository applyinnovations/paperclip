# Unified AI provider usage store, passive telemetry posture, and burn-rate forecasts (APP-6360)

- Branch: `feat/usage-metrics`, `fix/owner-quota-refresh-20261217` ([#484](https://github.com/applyinnovations/paperclip/pull/484))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — unifies passive Paperclip Runner rate-limit telemetry and manual/public usage checks into one account+window model with burn-rate forecasting

Manual subscription checks use only an existing authorised session. Codex uses
the app-server rate-limit request. Google uses the pinned client's zero-turn
usage command when the pilot is enabled. Claude reports status, resets and
optional percentages through its normal events. A separate opt-in local
status line is available for interactive sessions. A recovery administrator
cannot widen an audience that the creator has restricted to their own account.

Automatic checks require an explicit list of approved owner grants in
`PAPERCLIP_ACTIVE_QUOTA_SCOPES`. An empty or invalid list disables them.
Only an existing Codex or Antigravity client can supply a reading. The
listener rechecks the owner and session after each read, shares the manual
cache and backoff, and cancels pending work when the last client detaches.
Remove the list to stop automatic checks. Google also requires its pilot.

The store, checkpoint and exporter preserve known Codex plan labels and
their measurement times. A plan change excludes earlier samples from the
forecast. A reset or activity event alone cannot establish a percentage.
The scoped tests cover ownership, session lifetime, backoff, checkpoint
recovery and metrics. Verify deployed values against the client at the
original observation time. No database migration is required.

The Google pilot requires `PAPERCLIP_ANTIGRAVITY_USAGE_PILOT=scoped-v1`
and an exact `PAPERCLIP_ANTIGRAVITY_USAGE_PILOT_SCOPE` company, connection
and grant tuple. A legacy server ignores the versioned value on rollback.
Only the original sole owner can request fresh or cached results. Disabling
the pilot preserves that owner's existing passive observations and counts.
See [deployment settings](../../doc/connections/AI-CONNECTIONS.md).

- **Unified Account + Window Store (`server/src/services/ai-usage-store.ts`):** Canonical record per `(provider, opaque accountId, companySlug)` and `windowId` (email-like IDs are SHA-256 hashed), merging passive Paperclip Runner run reports (`recordAgentProviderRateLimits`, supporting `openai`, `anthropic`, and `google`) and on-demand checks with newest-observation-wins semantics, 24h rolling history, automatic window-reset detection, and server-side 1h/6h burn rate, projected usage at reset, projected run-out time, and headroom calculations. Exposes `GET /companies/:companyId/ai-connections/usage`.
- **Public-API-only background poller (`server/src/services/ai-usage-poller.ts`, wired in `server/src/index.ts`):** Re-entrancy-guarded periodic poller (default 10m via `PAPERCLIP_AI_USAGE_POLL_INTERVAL_MS`, 15s initial delay, disabled in tests) restricted strictly to documented public APIs (`supportsBackgroundAiUsagePolling` -> `openrouter` `/api/v1/key` only; never polls consumer OAuth / undocumented endpoints `openai`, `anthropic`, `google`, or `xai`).

Manual and background checks log one structured `AI usage check failed`
warning per recorded failure. Cached results and skipped checks stay quiet.
Warnings include opaque connection and grant IDs, check type, provider,
method, company slug, failure category and available HTTP, retry and
allowlisted network details. Raw errors and response bodies stay out of logs.

### Recovery and connection inventory

Set `PAPERCLIP_AI_USAGE_STATE_DIR` to a private persistent directory for
one active writer per instance. Leave it unset for memory-only reporting.
The server atomically saves normalized reports and bounded history on change,
then restores them for matching active company, provider and connection IDs.
Reports keep their original timestamps. No credentials or raw provider
responses enter the checkpoint. A bad file or a storage failure logs a
warning and leaves live reports available. An initial inventory also works
when polling is disabled. The existing poller maintains the list of passive
connections without sending them requests.

Manual Codex primary and secondary values share the runner's window IDs.
Review and feature quotas stay separate. A change in either direction to
the reset deadline starts a new history. A status-only event cannot renew a measurement.

Google refresh and account checks run only through the pinned Antigravity
client, including for legacy credentials that carry a client secret. Codex
sign-in checks run only through `codex app-server`. Test hosts carry neither
client, so the upstream suites that mocked Google's token and userinfo
endpoints use `server/src/__tests__/helpers/fake-antigravity-runtime.ts`
(APP-6839). That helper replaces only the Antigravity installation with a
deterministic `agy` peer (`fake-agy-refresh.mjs`). Those suites are
`antigravity-managed-subscription.test.ts`,
`antigravity-credential-recovery.test.ts` and
`antigravity-plugin-task-credential-writeback.test.ts`.
`ai-legacy-compatibility.test.ts` stubs `fetchCodexRpcQuota` and asserts
that only the isolated login directory is checked.
`.xlab/ci-test-map.txt` selects all four whenever this patch's sign-in
sources change. Restore upstream's versions of these suites if this record is
dropped.

Checkpoint `1aadbd1962a8`: `quota-windows.ts` keeps the fork's version, because upstream #25667's cache only serves active quota probing, which the fork replaced with passive telemetry. `ai-connection-usage.ts` keeps upstream's Boundless probe: the passive-only short-circuit applies only when a connection has no routing.
