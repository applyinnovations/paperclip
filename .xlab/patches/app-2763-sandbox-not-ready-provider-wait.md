# Re-queue a Sandbox that never reaches Ready in the provider-wait lane

- Branch: `APP-2763-build-re-queue-a-sandbox-that-never-reaches-ready-in-the-provider-wait-lane-1-h-bound-named-cause-no-leftover-p`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: `keep-minimal` — extends upstream's `environment_provider_wait` lane and Kubernetes sandbox provider with a per-cause policy table, structured not-Ready diagnostics, cleanup confirmation, metrics, and cause-naming escalation notices.

When a Kubernetes Sandbox does not reach Ready within `podStartTimeoutSec` (for example due to an admission refusal, init/main container `CrashLoopBackOff`, `ImagePullBackOff`/`ErrImagePull`, or an `Unschedulable` pod), the plugin previously released the Sandbox without confirming termination and rethrew a plain timeout error, which the host recorded as a non-retryable `setup_failed` and moved the issue to `blocked`.

This change routes acquire-time Sandbox readiness timeouts into the existing uncharged `environment_provider_wait` lane (upstream #22139, extending `app-1577-paperclip-a-1-2-minute-api-server-restart-fails-sandbox-runs-and-puts-the-agent-in-error.md` and staying consistent with `app-2439-agents-left-in-error-after-infra-setup-failed-runs-never-recover-on-their-own.md`) with a ~1 h bound and a named cause, while introducing a shared per-cause policy table (`ENVIRONMENT_PROVIDER_WAIT_POLICIES`) so future wait causes (such as APP-4558 capacity waits) add a single row. No schema migration.

## Where it lives

| File | Kind | Change |
| --- | --- | --- |
| `packages/plugins/sdk/src/environment-acquire-error.ts`, `packages/plugins/sdk/src/index.ts` | upstream, keep-minimal | Closed `SANDBOX_NOT_READY_REASONS` enum (`admission_denied`, `crash_loop`, `image_pull`, `unschedulable`, `not_ready`), bounded `detail` sanitization, and `sandboxNotReady` extraction in `environmentAcquireErrorData` / `readEnvironmentAcquireErrorDiagnostic` |
| `packages/plugins/sandbox-providers/kubernetes/src/sandbox-not-ready.ts` | fork-only | Structured Kubernetes Sandbox/pod/event classifier and best-effort pre-release diagnosis |
| `packages/plugins/sandbox-providers/kubernetes/src/sandbox-cr-orchestrator.ts` | upstream, keep-minimal | Optional `sandboxNotReady` field on `SandboxCrTimeoutError` (preserving its `did not reach Ready phase` message) |
| `packages/plugins/sandbox-providers/kubernetes/src/plugin.ts` | upstream, keep-minimal | Diagnose `SandboxCrTimeoutError` before release, confirm Sandbox and pod are gone via `confirmLeaseResourcesGone` before re-queuing, and keep `readyError` on `AggregateError.cause` when release/confirmation fails |
| `server/src/services/environment-provider-wait.ts` | upstream, keep-minimal | Shared per-cause policy table (`ENVIRONMENT_PROVIDER_WAIT_POLICIES`: `provider_unavailable` 30 m existing, `sandbox_not_ready` 1 h immediate/uncharged with 1/2/5/10/15 m backoff), `environmentProviderWaitBudgetSpent`, cause-aware `environmentProviderWaitMessage`, and `recordEnvironmentProviderWaitSettlement` (metric, log, run event) |
| `server/src/services/environment-provider-wait-metrics.ts` | fork-only | Accept closed `SANDBOX_NOT_READY_REASONS` values as `reason` labels on `paperclip_environment_provider_unavailable_total` |
| `server/src/services/environment-provider-unavailable-error.ts` | upstream, keep-minimal | Classify structured `notReadyReason` / `notReadyDetail` from `readEnvironmentAcquireErrorDiagnostic` and format `providerFailure.message` with the named cause |
| `server/src/modules/run-dispatch/adapters/environment-provider-wait.ts` | upstream, keep-minimal | Read per-cause `ceilingMs` from `environmentProviderWaitPolicy(wait.cause)` when parking follower waits |
| `server/src/services/heartbeat/retries.ts` | upstream, keep-minimal | Enter `environment_provider_wait` immediately for causes with `enterImmediately`, and consult `environmentProviderWaitBudgetSpent` in `failedRunRetryBudgetSpent` |
| `server/src/services/heartbeat/run-completion.ts` | upstream, keep-minimal | Persist `waitCause` / `notReadyReason` / `notReadyDetail` on `resultJson.environmentProvider`, call `recordEnvironmentProviderWaitSettlement`, and keep `keepIdleOnFailure` while a provider wait is scheduled |
| `server/src/services/recovery/run-result-read.ts`, `server/src/services/recovery/service.ts`, `server/src/services/recovery/stranded-notice.ts` | upstream, keep-minimal | Project `environmentProvider` for recovery and name the last Sandbox-not-Ready cause in the stranded escalation notice |
| `server/src/services/task-interruption-loaders.ts`, `server/src/services/task-interruption-presentation.ts` | upstream, keep-minimal | Project `notReadyReason` / `notReadyDetail` from `contextSnapshot.environmentProviderWait` so waiting tasks show the cause |
| `packages/plugins/sdk/tests/environment-acquire-error.test.ts`, `packages/plugins/sandbox-providers/kubernetes/test/unit/plugin-acquire-ready.test.ts`, `packages/plugins/sandbox-providers/kubernetes/test/unit/sandbox-not-ready.test.ts`, `server/src/services/environment-provider-unavailable-error.test.ts`, `server/src/services/environment-provider-wait.test.ts`, `server/src/process-metrics.test.ts`, `server/src/services/heartbeat/sandbox-not-ready-provider-wait.test.ts` | tests | Unit and embedded-Postgres end-to-end coverage for classification, cleanup confirmation, per-cause 1 h policy, metrics/logs/events, and single cause-naming escalation |

## Why keep-minimal and not a seam

The `environment_provider_wait` lane, acquire-error RPC envelope, retry scheduler, and stranded escalation notice are all upstream subsystems without an external registration hook. Putting the Kubernetes diagnosis logic and tests in fork-only files and keeping the upstream edits to narrow, generic extensions makes the change easy to offer upstream and drop on intake once merged.
