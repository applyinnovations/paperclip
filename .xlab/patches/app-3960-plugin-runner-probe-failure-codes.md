# Specific, secret-free failure codes for the plugin Runner harness probe

- Branch: `fix/APP-3960-plugin-runner-probe-failure-codes`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — a generic diagnostics fix in upstream's plugin Runner probe; nothing deployment-specific

`probePluginRunnerEnvironment` turned every failure into `runner_hello_probe_failed`, because provider errors may contain credentials. A failed Antigravity harness test in a plugin Runner-task sandbox therefore left only `harness_test_failed` in the server log, and nobody could tell whether the Runner, the account, the model or the provider pack was at fault (APP-3956).

The probe now classifies a failure by the step it failed in and by the Runner transport's own fixed error texts, and returns one of these fixed codes and messages:

- `runner_describe_unavailable`: the Runner `describe` task failed or lacks launch preparation v1.
- `runner_credentials_unavailable`: preparing the selected account's credentials failed.
- `runner_hello_probe_timed_out`: the probe or a PRP command timed out. This maps to the existing `harness_probe_timed_out` lifecycle code through its suffix.
- `runner_exited_before_admission`: `runnerd` exited before the provider admitted the session.
- `antigravity_admission_receipt_mismatch`: the Antigravity admission receipt did not match. The message names only the mismatched receipt fields, such as `effectiveModel`.
- `runner_hello_probe_failed`: anything else, as before.

The other codes keep `harness_test_failed`: none of the existing configuration codes fits them, and those codes stop automatic verification retries.

Each failed probe logs one warning, `Plugin Runner probe failed`, with `agentId`, `checkCode`, the error class name, the mismatched receipt field names, and the Runner version and digest from `describe`. It never logs messages, URLs, env or tokens. `assertHarnessTestPassed` attaches the failed check codes to its error, and the existing `Agent lifecycle operation failed` line logs them as `checkCodes`. `failureCode` is unchanged.

## Where it lives

- `server/src/services/native-runtime/plugin-runner-probe.ts`: classification and the warning.
- `server/src/services/agent-environment-test.ts`: passes `agentId` to the probe.
- `server/src/services/agent-harness-verification.ts`: attaches `checkCodes`.
- `server/src/modules/agent-lifecycle/application/failure.ts` and `server/src/services/agent-lifecycle.ts`: `lifecycleFailureCheckCodes` on the lifecycle log line.
