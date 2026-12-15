# Specific, secret-free failure codes for the plugin Runner harness probe

- Branch: `fix/APP-3960-plugin-runner-probe-failure-codes` ([#334](https://github.com/applyinnovations/paperclip/pull/334))
- Upstream status: Not yet offered; generic, so offering it upstream is a follow-up, after which this record is dropped
- Disposition: keep-minimal

`probePluginRunnerEnvironment` turned every failure into `runner_hello_probe_failed`, because provider errors may contain credentials. A failed Antigravity harness test in a plugin Runner-task sandbox therefore left only `harness_test_failed` in the server log, and nobody could tell whether the Runner, the account, the model or the provider pack was at fault (APP-3956).

The probe now classifies a failure by the step it failed in and by the Runner transport's own fixed error texts, and returns one of these fixed codes and messages:

- `runner_describe_unavailable`: the Runner `describe` task failed or lacks launch preparation v1.
- `runner_credentials_unavailable`: preparing the selected account's credentials failed.
- `runner_hello_probe_timed_out`: the probe or a PRP command timed out. This maps to the existing `harness_probe_timed_out` lifecycle code through its suffix.
- `runner_exited_before_admission`: `runnerd` exited before the provider admitted the session.
- `antigravity_admission_receipt_mismatch`: the Antigravity admission receipt did not match. The message names only the mismatched receipt fields, such as `effectiveModel`.
- `runner_hello_probe_failed`: setup failures and unrecognized probe errors.

The other codes above keep `harness_test_failed`. For structured provider errors, the harness maps `runner_hello_probe_auth_required` to `harness_auth_failed`, `runner_hello_probe_model_unavailable` to `harness_model_unavailable`, and `runner_hello_probe_timeout` to `harness_probe_timed_out`. The remaining provider codes keep `harness_test_failed` and appear in `checkCodes`.

Each failed probe logs one warning, `Plugin Runner probe failed`, with `agentId`, `checkCode`, the error class name, the mismatched receipt field names, and the Runner version and digest from `describe`. It never logs messages, URLs, env or tokens. `assertHarnessTestPassed` attaches the failed check codes to its error, and the existing `Agent lifecycle operation failed` line logs them as `checkCodes`. `failureCode` is unchanged.

## Where it lives

- New files, all logic:
  - `server/src/services/native-runtime/plugin-runner-probe-failure.ts`: the codes and fixed messages, classification by probe step and by the Runner transport's fixed error texts, the receipt field comparison, the error-class allowlist, the Runner version core, the warning, and the failed test result (including the `runner_revision_mismatch` result).
  - `server/src/services/harness-failure-check-codes.ts`: `harnessFailureCheckCodes` (failed, identifier-shaped check codes for the harness error) and `lifecycleFailureCheckCodes` (reads them back for the log line).
  - Tests: `server/src/services/native-runtime/plugin-runner-probe-failure-codes.test.ts` and `server/src/__tests__/harness-failure-check-codes.test.ts`.
- Upstream source files, call-site lines only:
  - `server/src/services/native-runtime/plugin-runner-probe.ts`: one import line swapped; `agentId` added to the `managed` option type; `const progress = pluginRunnerProbeProgress()`; three one-line progress updates (before `describe`, after it with the Runner artifact, after `probeStarted = true`); the receipt `throw` now throws `antigravityAdmissionReceiptMismatch(result, profile.model)`, keeping upstream's condition; the catch's revision-mismatch line and fixed return become one `return pluginRunnerProbeFailure(...)`.
  - `server/src/services/agent-environment-test.ts`: passes `agentId` to `probeManagedEnvironment` and on to the probe (two signatures, two calls).
  - `server/src/services/agent-harness-verification.ts`: one import, and `...harnessFailureCheckCodes(result)` in the existing `throw`.
  - `server/src/services/agent-lifecycle.ts`: one import, and `...lifecycleFailureCheckCodes(error)` appended to the existing `Agent lifecycle operation failed` fields.
- Upstream test files, expectation lines only: `plugin-runner-probe-antigravity.test.ts` and `plugin-runner-probe-runner-mismatch.test.ts` each change one expected check code, because those cases now get the specific code (`antigravity_admission_receipt_mismatch`, `runner_describe_unavailable`). New coverage is in the fork test files above.

### Why keep-minimal and not a seam

- The probe step is only known inside `probePluginRunnerEnvironment`'s single `try`. Classifying by step needs the one-line progress updates there; wrapping each upstream call instead would rewrite those upstream lines.
- The receipt check must name the mismatched fields, which only the probe's `result` and `profile` hold at the `throw`. Upstream's condition is kept; only the thrown error changes.
- The catch delegates to one helper so revision mismatches, Runner errors and upstream provider checks share the same warning policy.
- The probe's context has no agent id (`AdapterEnvironmentTestContext` is an adapter-utils type), so `agent-environment-test.ts` passes it through the existing `managed` option rather than widening the adapter contract.
- `assertHarnessTestPassed` builds the error and `createAgentLifecycleEffects` writes the log line; neither has a hook, so each gets one spread.
- On an upstream checkpoint, a conflict on these lines is resolved by keeping upstream's code and re-adding the call. If upstream ships equivalent probe failure codes, drop this record and its files.

## Checkpoint `83655e086ff5` review (APP-5370)

Upstream `#23563` (`6e340a3f96`, *Verify onboarding models and explain provider failures*) introduced `setupProbeFailure(error)` (`server/src/services/native-runtime/setup-probe-failure.ts`) in `plugin-runner-probe.ts` to classify structured provider errors (`model_unavailable`, `authentication`, `permission`, `quota_exhausted`, `rate_limit`, `overloaded`, `timeout`). During `APP-6356` merge resolution (PR #353), keeping `pluginRunnerProbeFailure(error, progress, ...)` shadowed that call so structured provider failures fell back to generic `runner_hello_probe_failed`.

APP-6537 (part of APP-6452) restores the call in `plugin-runner-probe-failure.ts`. Only the generic `runner_hello_probe_failed` fallback at `stage === "probe"` delegates to upstream `setupProbeFailure(error)`. Revision mismatch, receipt mismatch, step and transport codes take precedence. A recognized provider failure supplies the upstream check and its fixed message. Otherwise the fork keeps its original cleanup message. Each failure emits one secret-free warning with the final check code.
