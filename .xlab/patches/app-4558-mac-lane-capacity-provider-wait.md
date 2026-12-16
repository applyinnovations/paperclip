# Re-queue environment capacity waits in the `environment_provider_wait` lane with per-cause policies

- Branch: `APP-4558-build-mac-lane-capacity-waits-re-queue-in-the-environment_provider_wait-lane-instead-of-failing-setup`
- Upstream status: Not yet offered; generic, upstream candidate (extends upstream #22139 `environment_provider_wait` lane)
- Disposition: keep-minimal
- Review-by: 2027-03-16
- Why-not-Layer-0: The acquire RPC error envelope (`@paperclipai/plugin-sdk`), host lease-acquisition classifier, `environment_provider_wait` lane policy table, retry budget accounting, task interruption projection, and automatic run brake all live in Core (`packages/plugins/sdk` and `server`). A provider plugin (Layer 0) cannot emit structured capacity-wait evidence across the RPC boundary or opt into an uncharged, unbounded wait-lane cause without this host contract.

When a sandbox provider reports that a lease acquisition is still queued for capacity (for example a busy Mac lane waiting on `cold_start_limit`), Core previously had no structured capacity-wait envelope or per-cause wait policy, so acquisitions failed as `setup_failed`, burned retry budget, and stranded issues in `blocked`.

This change adds:
- Structured capacity-wait evidence in `@paperclipai/plugin-sdk` (`providerState: "queued"` plus closed `^[a-z_]{1,40}$` `waitReason` on `PluginEnvironmentAcquisitionDiagnostic` and `PluginEnvironmentAcquireErrorDiagnostic`, serialized via `environmentAcquireErrorData` with no message-text parsing).
- A shared per-cause policy table (`ENVIRONMENT_PROVIDER_WAIT_POLICIES` in `server/src/services/environment-provider-wait.ts`) so `provider_unavailable` keeps its 30 min / 12-attempt / 1-2-5 min policy, `capacity_wait` enters immediately with fast `<= 1 min` re-acquire backoff (`15s / 30s / 60s`) and no lane ceiling while attempts remain capacity waits, and future causes (such as Sandbox not Ready or tenant quota full) add a row to the same table.
- Uncharged retry/continuation accounting (`enterImmediately: true`, `environmentProviderWaitBudgetSpent`), `keepIdleOnFailure` and `suppressImmediateRecovery` consistency, neutral automatic-run-brake classification for `capacity_wait`, per-cause follower parking, visible `Waiting for "<environment>" (<reason>). Paperclip continues this task automatically.` messaging across run failures, task interruption presentation, and stranded notices, and structured metric/log/run-event recording (`recordEnvironmentProviderWaitSettlement`).

## Where it lives

| File | Kind | Change |
| --- | --- | --- |
| `packages/plugins/sdk/src/environment-creation-cleanup.ts`, `environment-acquire-error.ts`, `index.ts` | upstream, keep-minimal | Add `"queued"` state, `ENVIRONMENT_CAPACITY_WAIT_REASON_RE` / `isEnvironmentCapacityWaitReason`, `waitReason` on `PluginEnvironmentAcquisitionDiagnostic`, and `capacityWait` extraction/validation in `environmentAcquireErrorData` / `readEnvironmentAcquireErrorDiagnostic` |
| `server/src/services/environment-provider-unavailable-error.ts` | upstream, keep-minimal | Read structured capacity-wait evidence before generic timeout, keep definite non-transient HTTP status authoritative, carry `waitCause` and `waitReason` on `EnvironmentProviderUnavailableError` |
| `server/src/services/environment-provider-wait.ts`, `environment-provider-wait-metrics.ts` | upstream, keep-minimal | Shared `ENVIRONMENT_PROVIDER_WAIT_POLICIES` table, `environmentProviderWaitPolicy`, `environmentProviderWaitEntersImmediately`, `environmentProviderWaitBudgetSpent`, cause-aware `environmentProviderWaitMessage`, and `recordEnvironmentProviderWaitSettlement` |
| `server/src/modules/run-dispatch/adapters/environment-provider-wait.ts` | upstream, keep-minimal | Read per-cause `ceilingMs` from `environmentProviderWaitPolicy(wait.cause)` in `parkEnvironmentProviderWaitInTx` |
| `server/src/services/heartbeat/retries.ts`, `run-completion.ts`, `failed-preparation-retry.ts` | upstream, keep-minimal | Single-line hooks for `environmentProviderWaitBudgetSpent`, `environmentProviderWaitEntersImmediately`, `recordEnvironmentProviderWaitSettlement`, `waitCause`/`waitReason` persistence, and `suppressImmediateRecovery` / `keepIdleOnFailure` |
| `server/src/services/task-interruption-loaders.ts`, `task-interruption-presentation.ts`, `recovery/stranded-notice.ts`, `recovery/service.ts` | upstream, keep-minimal | Load and render `environmentProviderWaitCause` and `environmentProviderWaitReason` through `environmentProviderWaitMessage` |
| `server/src/services/recovery/automatic-run-brake.ts` | upstream, keep-minimal | Classify `capacity_wait` runs as `neutral` so queued capacity waits never trip the company-wide automatic run brake |
| `server/src/services/heartbeat/capacity-wait-provider-lane.test.ts` + existing SDK/server unit tests | tests | End-to-end embedded-Postgres and unit tests covering 3× capacity waits past 30 min then success, capacity wait followed by non-capacity refusal, cancel during wait with zero leases left, 30 min ceiling preservation for `provider_unavailable`, per-cause follower parking, metrics, logs, and task presentation |
