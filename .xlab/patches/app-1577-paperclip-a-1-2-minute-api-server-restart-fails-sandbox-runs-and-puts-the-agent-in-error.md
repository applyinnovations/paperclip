# A short environment provider outage re-queues the run instead of failing it

- Branch: `APP-1577-paperclip-a-1-2-minute-api-server-restart-fails-sandbox-runs-and-puts-the-agent-in-error` ([#188](https://github.com/applyinnovations/paperclip/pull/188)) · `APP-7476-build-paperclip_environment_provider_unavailable_total-is-never-incremented-wire-recordenvironmentproviderwait-` · `APP-1679-build-re-queue-runs-through-transient-postgres-unavailability-at-bootstrap-db-wait-lane-on-top-of-188`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

xlab has one Kubernetes API server, so every Kubernetes upgrade or API server config apply stops it for a minute or two. On 2026-12-01 (APP-1564) that failed 8 sandbox runs before any agent work and put the Verifier in `error`: lease and sandbox-create got `ECONNREFUSED` on 10.96.0.1:443, the 2-retry/90 s bootstrap budget ran out, and a readiness wait cut by the second stop surfaced as an opaque `setup_failed`.

A provider refusal before agent work now waits in its own uncharged `environment_provider_wait` lane (10 × 30 s). The agent stays idle while a wait is scheduled and goes to `error` only on exhaustion. Each wait is counted on `/metrics` (`paperclip_environment_provider_unavailable_total`, extending `app-195-process-metrics.md`), logged and added to the run timeline. The Kubernetes provider keeps polling a Sandbox through API unavailability within `podStartTimeoutSec`, and a failed ready-plus-release keeps the errno on its cause so the host classifies it. No schema migration.

## Where it lives

The policy, reporting and their tests live in fork-owned files. Upstream files carry only the calls into them and the inline remainder listed below.

| File | Kind | Change |
| --- | --- | --- |
| `server/src/services/environment-provider-wait.ts` | fork-only | The lane (`ENVIRONMENT_PROVIDER_UNAVAILABLE_RETRY`), its budget, the interaction carry-over and exhaustion rule, and `settleEnvironmentProviderWait` (metric, log, run event, keep-idle decision) |
| `server/src/services/environment-provider-wait-metrics.ts` | fork-only | `/metrics` counter, read by `process-metrics.ts` (`app-195-process-metrics.md`) |
| `server/src/services/heartbeat/retries.ts` | upstream, keep-minimal | One import and five hook calls: an early return in `failedRunRetryBudgetSpent`; one `opts = withEnvironmentProviderWaitRetry(run, opts)` line next to upstream's runner-revision lane in `scheduleBoundedRetryForRun`; and the lane appended to three existing conditions (exhaustion escalation, interaction payload, explicit-continuation admission) |
| `server/src/services/heartbeat/run-completion.ts` | upstream, keep-minimal | One import; `const setupRetry =` on the existing retry call; one `settleEnvironmentProviderWait` call after it; `providerWaitRetryScheduled` appended to `keepIdleOnFailure`; the provider code removed from `interactionOwnsRetry` |
| `server/src/services/execution-recovery-attempt.ts` | upstream, keep-minimal | `"environment_provider_wait"` added to `UNCHARGED_RETRY_LANES` |
| `server/src/modules/run-dispatch/domain/wake-context.ts` | upstream, keep-minimal | The lane's reason constant and one clause in `isResolvedInteractionContinuationWakeContext`, beside upstream's runner-revision clause |
| `packages/plugins/sandbox-providers/kubernetes/src/kube-api-availability.ts` | fork-only | Structured API-unavailable classifier, `KubeApiAvailabilityEvent`, `logKubeApiAvailability` |
| `packages/plugins/sandbox-providers/kubernetes/src/sandbox-cr-orchestrator.ts` | upstream, keep-minimal | `waitForSandboxReady` keeps polling through API unavailability on the same deadline and throws the last API error at the deadline; `onApiAvailability` option |
| `packages/plugins/sandbox-providers/kubernetes/src/sandbox-orchestrator.ts` | upstream, keep-minimal | `onApiAvailability` on the `waitForCompletion` options type |
| `packages/plugins/sandbox-providers/kubernetes/src/plugin.ts` | upstream, keep-minimal | One import, an `onApiAvailability` callback on each of the two readiness waits, and `{ cause }` on the ready-plus-release `AggregateError` |
| `server/src/services/environment-provider-wait.test.ts`, `server/src/services/heartbeat/environment-provider-wait-retries.test.ts`, `packages/plugins/sandbox-providers/kubernetes/test/unit/kube-api-availability.test.ts`, `…/plugin-acquire-ready.test.ts`, `server/src/process-metrics.test.ts` | fork-only tests | Lane policy, reporting, independent failure accounting, accepted-interaction payload and exhaustion escalation against a real database, and the provider's readiness wait |
| `server/src/services/heartbeat/run-completion.test.ts` | upstream test, keep-minimal | One appended end-to-end case |

## Why keep-minimal and not a seam

The retry scheduler has no lane registry: each uncharged lane (upstream's own `runner_revision_wait` included) is an inline branch on `retryReason` or `errorCode` inside `scheduleBoundedRetryForRun`, `failedRunRetryBudgetSpent`, `UNCHARGED_RETRY_LANES` and `isResolvedInteractionContinuationWakeContext`. There is no plugin or config hook that can add a lane, so the lane needs a call at each of those decision points. Each call is one line or one appended clause into the fork module, beside upstream's equivalent runner-revision branch. A lane registry would be a redesign of an upstream subsystem (layer 3).

In `failRunSetup` the provider wait needs the retry result and the classified provider error, both locals of that function, and it decides `keepIdleOnFailure` on the same `finalizeAgentStatus` call. The two lines that pass those locals to `settleEnvironmentProviderWait`, and the flag on that call, are the minimum.

`waitForSandboxReady` is a bug fix inside the poll loop of an upstream function (layer 2): a poll that the API server cannot answer must not end the wait. It cannot be wrapped from outside without re-implementing the loop.

The end-to-end `failRunSetup` case stays in `run-completion.test.ts`: it drives the real completion module through eleven refusals with the real scheduler, and needs that file's completion dependency harness (about 100 lines, wired to every `HeartbeatRunCompletionDependencies` member). A copy would drift with each upstream change to that type. All other regression coverage is in fork-owned test files.

Offer it upstream as one PR (the lane, the readiness wait and the cause). Once upstream carries an equivalent, drop this record and the fork module.

## Follow-up: wire `/metrics` counter into upstream wait lane (APP-7476)

Upstream adopted its own `environment_provider_wait` lane in `server/src/services/environment-provider-wait.ts` and `server/src/services/heartbeat/retries.ts`, leaving `server/src/services/environment-provider-wait-metrics.ts` registered on `/metrics` without any non-test caller. `APP-7476` adds `recordEnvironmentProviderWaitDecision` in the fork-only `server/src/services/environment-provider-wait-metrics.ts` (extracting `httpStatus`/`providerCode` from `run.resultJson.providerFailure`, incrementing `paperclip_environment_provider_unavailable_total{outcome,reason}`, and logging a structured `environment_provider_wait` warning) and calls it from two one-line hooks in `server/src/services/heartbeat/retries.ts`: once when a non-reused `environment_provider_wait` retry is committed (`requeued`) and once on `environment_provider_wait` exhaustion (`exhausted`). Regression coverage in `server/src/services/heartbeat/retries.test.ts` drives `scheduleBoundedRetryForRun` end-to-end and scrapes `/metrics`.

## Follow-up: transient Postgres unavailability at run bootstrap (APP-1679)

On 2026-12-01 (APP-1647 / APP-1644), a ~48-minute PostgreSQL connection exhaustion burst (`53300: too many connections`) caused bootstrap setup failures to consume bounded retries and strand tasks in `blocked`. `APP-1679` adds the fork-only `server/src/services/database-unavailable-wait.ts` classifier and uncharged `database_unavailable_wait` lane (exponential backoff `30s -> 1m -> 2m -> 4m -> 8m -> 10m` capped at a 1-hour ceiling / 12 attempts, leaving `environment_provider_wait`'s 30-minute budget unchanged).

- Classifies pre-dispatch setup errors across `cause` and `AggregateError.errors` as `database_unavailable` for SQLSTATE `53300` / `too many connections` / `too many clients`, SQLSTATE `57P03` / `the database system is shutting down|starting up|not yet accepting connections|in recovery mode`, and `ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH` targeting `:5432` or the configured `DATABASE_URL` port/host (SQLSTATE `code` first, message text as fallback).
- Keeps all classifier, backoff, budget, and metric/log logic in fork-only `server/src/services/database-unavailable-wait.ts`, wired through minimal seams in `server/src/modules/run-dispatch/domain/wake-context.ts`, `server/src/modules/run-dispatch/index.ts`, `server/src/services/execution-recovery-attempt.ts`, `server/src/services/failed-preparation-retry.ts`, `server/src/services/legacy-execution-recovery.ts`, `server/src/services/continuation-cause.ts`, `server/src/services/heartbeat/retries.ts`, `server/src/services/heartbeat/run-completion.ts`, `server/src/services/recovery/service.ts`, `server/src/services/recovery/stranded-notice.ts`, `server/src/services/recovery/stranded-runtime-routing.ts`, `server/src/services/task-interruption-presentation.ts`, and quiet wait labels in `ui/src/lib/runRetryState.ts`, `ui/src/components/IssueMonitorBanner.tsx`, `ui/src/components/IssueScheduledRetryCard.tsx`, and `ui/src/components/issue-properties/IssueProperties.tsx`.
- While waiting, the issue stays active (never `blocked`), `failureRetries` is uncharged (`databaseWaits` tracked independently), and `failRunSetup` calls `finalizeAgentStatus(..., "interrupted", ...)` instead of `"failed"` so the agent returns to `idle` and never enters `error`. On exhaustion, the run timeline and stranded-recovery escalation name `database unavailable for ~1h at run setup`.
- Extends `paperclip_environment_provider_unavailable_total` on `/metrics` with `reason="database_unavailable"` for `outcome="requeued"` and `outcome="exhausted"`, emits structured `database_unavailable_wait` warning logs, and keeps the `"heartbeat execution setup failed"` error log verbatim so `PaperclipRunSetupDatabaseUnavailable` continues firing.
- Note: `doc/execution-semantics.md` (removed upstream in `#21699`) and `.xlab/PATCHES.md` (retired in favor of `.xlab/patches/<slug>.md`) are no longer present in the repository.
- Regression coverage lives in fork-only `server/src/services/database-unavailable-wait.test.ts` and `server/src/services/heartbeat/database-unavailable-wait-retries.test.ts`.
