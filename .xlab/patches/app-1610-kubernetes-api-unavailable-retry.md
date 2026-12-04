# Retry in-flight sandbox runs that lose the Kubernetes API mid-exec (`kubernetes_api_unavailable`)

- Branch: `APP-1610-paperclip-in-flight-sandbox-runs-fail-with-adapter_failed-when-the-kubernetes-api-server-restarts` ([#195](https://github.com/applyinnovations/paperclip/pull/195))
- Upstream status: Not yet offered
- Disposition: keep-minimal

During a cluster upgrade the API server restarts and every pod exec fails with `ECONNREFUSED 10.96.0.1:443`, so in-flight runs failed as `adapter_failed` and needed a manual retry. The Kubernetes provider now types connection-level exec, WebSocket-upgrade, readiness and pod-lookup failures (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EHOSTUNREACH`, `EAI_AGAIN`) as `kubernetes_api_unavailable`. A command that ran and exited non-zero keeps `adapter_failed`. A confirmed pod loss (`confirmSandboxLost`) is checked first and keeps its own result.

The run fails with `kubernetes_api_unavailable` and gets the bounded transient retry (`retries.ts`, next to `process_lost`) from its saved session on the same execution workspace. The retry starts provider work only after each interrupted sandbox in its chain has a provider termination receipt (`heartbeat/kubernetes-api-retry-guard.ts`); a lease that was released without one is torn down again through `environmentRuntime.confirmReleasedRunLeaseTermination`.

**Where it lives.** New files: `server/src/services/kubernetes-api-unavailable-error.ts`, `server/src/services/heartbeat/kubernetes-api-retry-guard.ts`, and their tests (`kubernetes-api-retry-guard.test.ts`, `__tests__/heartbeat-kubernetes-api-retry.test.ts`, the plugin's `plugin-execute-api-unavailable.test.ts`). Inline changes are the classification calls in the Kubernetes plugin's `plugin.ts`/`pod-exec.ts`, one optional error-code field in `plugin-sdk` `protocol.ts`, the typed error in `environment-execution-target.ts`, the code mapping in `run-completion.ts`, the retryable code in `retries.ts` and `legacy-execution-recovery.ts`, the guard call in `heartbeat.ts`, the re-confirmation in `environment-runtime.ts`, and a note in `doc/execution-semantics.md`. No schema migration.
