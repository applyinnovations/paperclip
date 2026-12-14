# Retry in-flight sandbox runs that lose the Kubernetes API mid-exec (`kubernetes_api_unavailable`)

- Branch: `APP-1610-paperclip-in-flight-sandbox-runs-fail-with-adapter_failed-when-the-kubernetes-api-server-restarts` ([#195](https://github.com/applyinnovations/paperclip/pull/195))
- Upstream status: Not yet offered. The provider classification and the host's typed code are generic and are to be offered upstream after merge
- Disposition: keep-minimal

During a cluster upgrade the API server restarts and every pod exec fails with `ECONNREFUSED 10.96.0.1:443`, so in-flight runs failed as `adapter_failed` and needed a manual retry. The Kubernetes provider now types connection-level exec, WebSocket-upgrade, readiness and pod-lookup failures (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EHOSTUNREACH`, `EAI_AGAIN`) as `kubernetes_api_unavailable`. A command that ran and exited non-zero keeps `adapter_failed`. A confirmed pod loss (`confirmSandboxLost`) is checked first and keeps its own result.

The run fails with `kubernetes_api_unavailable` and gets the bounded transient retry (two attempts, 30 s then 60 s) from its saved session on the same execution workspace, like `process_lost`. The retry starts provider work only after each interrupted sandbox in its chain has a provider termination receipt (`heartbeat/kubernetes-api-retry-guard.ts`). A lease that was released without one is torn down again through `environmentRuntime.confirmReleasedRunLeaseTermination`. A release refused while the API is down leaves the lease in `pending_cleanup`, and dispatch already waits for that cleanup. No schema migration.

## Footprint

The logic lives in fork-only files. Upstream files carry only the calls into them, plus the code in the lists that upstream keeps inline.

| File | Upstream? | What it carries |
| --- | --- | --- |
| `server/src/services/kubernetes-api-unavailable-error.ts` | no | Code, typed error, result → error mapping |
| `server/src/services/heartbeat/kubernetes-api-retry-guard.ts` | no | Termination guard before dispatch; run-completion retry decision (`scheduleKubernetesApiUnavailableRetry`) |
| `packages/plugins/sandbox-providers/kubernetes/src/kubernetes-api-unavailable.ts` | no | Errno classification and the typed execute result |
| Tests: `kubernetes-api-retry-guard.test.ts`, `__tests__/heartbeat-kubernetes-api-retry.test.ts`, plugin `plugin-execute-api-unavailable.test.ts` | no | Unit tests and the assembled-heartbeat regression |
| Kubernetes plugin `plugin.ts` | yes | One import and a `kubernetesApiUnavailableResult(...) ??` in front of the existing result at four catch sites (readiness, pod lookup, fast-upload flush, exec); the pod lookup gains its own `try`/`catch` |
| `plugin-sdk` `protocol.ts` | yes | One optional `errorCode` field on `PluginEnvironmentExecuteResult` |
| `environment-execution-target.ts` | yes | Throws the typed error when the provider result carries the code |
| `heartbeat.ts` | yes | One import and one guard call before workspace preparation |
| `heartbeat/run-completion.ts` | yes | The code in the failure-code chains and the interaction-retry list; one call to `scheduleKubernetesApiUnavailableRetry` |
| `heartbeat/retries.ts`, `failed-preparation-retry.ts`, `legacy-execution-recovery.ts` | yes | The code added to existing retryable-code lists |
| `environment-runtime.ts` | yes | New method `confirmReleasedRunLeaseTermination` (no change to existing methods) |
| `heartbeat/retries.test.ts`, `heartbeat/run-completion.test.ts`, `__tests__/environment-execution-target.test.ts` | yes (upstream tests) | Added cases only; no existing assertion changed |

## Why `keep-minimal`

None of the remaining upstream edits can move into a plugin, a new file or an env flag:

- **Classification in `plugin.ts`.** The errno exists only inside the provider's own `catch` around the Kubernetes client call; a result returned to the host has only `stderr` text, which a command in the pod can also print. So the result must be typed at the catch site. The helper and the errno list are in a new file; each catch site keeps one expression.
- **`protocol.ts` field.** The host can only tell a transport failure from a command result if the execute result carries it. Plugins cannot extend the SDK result type, and `metadata` is free-form and untyped. It is optional, so other providers are unaffected.
- **Typed error in `environment-execution-target.ts`.** This is the only place where a provider execute result becomes adapter output. Past it, adapters see a timed-out exec and report their own timeout or exit failure, and the cause is lost. The code-to-error mapping is in the fork-only file.
- **Guard call in `heartbeat.ts`.** The guard must run inside the run's own preparation, before workspace preparation acquires the retry's sandbox, and it must be able to fail the run. Plugin events are asynchronous and cannot block a dispatch, and no upstream pre-dispatch hook exists. The guard is in the fork-only module; `heartbeat.ts` carries one call.
- **Run completion and the retryable-code lists.** Upstream decides failure codes and retry eligibility in inline lists (`failureErrorCode`, `setupFailureErrorCode`, `TRANSIENT_WORKSPACE_PREPARATION_CODES`, the interaction-retry and reconciliation lists), and every other transient code (`process_lost`, `plugin_worker_unavailable`, `environment_provider_unavailable`, …) is listed there the same way. A new code has to be added where upstream reads it. The mid-exec retry decision itself is in `scheduleKubernetesApiUnavailableRetry`; run completion only calls it and reads its outcome.
- **`environment-runtime.ts` method.** Re-confirming a settled lease needs the runtime's private driver lookup, lease snapshot and lease service, which exist only inside the `environmentRuntimeService` closure. It is a new method; no existing method body changed.
- **Upstream test files.** The added cases use those files' private fixtures: the embedded-Postgres run fixture and the mocked run-completion and retry dependencies. Copying them into fork files would duplicate several hundred lines of fixture that drift from upstream. The cases are added blocks; no upstream assertion changed. The end-to-end boundary is tested in the fork-only `heartbeat-kubernetes-api-retry.test.ts`.

**Removal:** offer the provider classification, the SDK field and the typed host code upstream. If upstream ships an equivalent transient code for provider transport loss, switch to it at the checkpoint and set `drop-on-upstream`.

## Checkpoint `master@f91e05406d0c` (APP-1766) sync

- `isTransientWorkspacePreparationCode` moved to upstream's `failed-preparation-retry.ts`, so the code is added to `TRANSIENT_WORKSPACE_PREPARATION_CODES` and the interaction exception there.
- Upstream moved workspace preparation (which acquires the run's sandbox) ahead of the session-derived destructuring where the guard was called. The guard now runs right after session preparation and before workspace preparation. The assembled-heartbeat regression failed at the old position (the retry acquired a sandbox before the guard ran) and passes at the new one.
- Run completion gained the storage wait and the native pre-dispatch retry. The mid-exec retry decision moved into `scheduleKubernetesApiUnavailableRetry` and sits alongside them; a scheduled Kubernetes API retry skips the other retries and suppresses immediate recovery.
- `doc/execution-semantics.md` was removed upstream (#21699), so its paragraph is dropped. This record and the guard module's comments carry the description.

## Checkpoint `83655e086ff5` review (APP-5370)

Assessed against upstream `#23764`, `#23770`, `#23779`, and `#23982`. Upstream's workspace/runtime retry codes (`WORKSPACE_STORAGE_INCOMPLETE_CODE`, `WORKSPACE_RUNTIME_UPDATING_CODE`, workspace-provider timeout retries, and `pending_cleanup` retry in `environment-run-orchestrator.ts`) do not cover Kubernetes API mid-exec transport errnos (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EHOSTUNREACH`, `EAI_AGAIN`) or released-lease termination receipt confirmation (`confirmReleasedRunLeaseTermination`). Keeping `keep-minimal`.
