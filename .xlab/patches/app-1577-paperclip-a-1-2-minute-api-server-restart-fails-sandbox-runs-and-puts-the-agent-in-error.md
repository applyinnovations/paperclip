# A short environment provider outage re-queues the run instead of failing it

- Branch: `APP-1577-paperclip-a-1-2-minute-api-server-restart-fails-sandbox-runs-and-puts-the-agent-in-error` ([#188](https://github.com/applyinnovations/paperclip/pull/188))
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
