# Accept `antigravity_remote_runtime_ready` + `ai_connection_tested` in harness verification

- Branch: `board/APP-3958-accept-antigravity-remote-runtime-ready` ([#315](https://github.com/applyinnovations/paperclip/pull/315))
- Upstream status: Not yet offered; generic remote-sandbox Antigravity lifecycle verification bug fix (upstream candidate)
- Disposition: keep-minimal

On non-runner-task remote sandboxes (such as Kubernetes exec sandboxes, where `target.kind === "remote"` and `!(target.transport === "sandbox" && target.runnerTask)`), `server/src/services/agent-environment-test.ts:620-630` calls `requireServerAdapter("paperclip_runner").testEnvironment(context)` (`probeAntigravityExecutionTarget`) and explicitly admits the resulting `status: "warn"` payload containing `sandbox_test_identity` (`info`), `ai_connection_tested` (`info`), and `antigravity_remote_runtime_ready` (`warn`), deferring Google account and model checks to the agent's first run.

However, `assertHarnessTestPassed` (`server/src/services/agent-harness-verification.ts:63-70`) only recognized `cursor_cloud_account_ready` as a non-hello-probe `paperclip_runner` verification receipt. As a result, `incomplete` evaluated to `true` and unconditionally threw `harness_test_failed`, trapping every Kubernetes-sandbox Antigravity agent in `lifecycleState: "verifying"`.

## Where it lives

- `server/src/services/agent-harness-verification.ts` (`assertHarnessTestPassed`): admits `paperclip_runner` verification when **both** `ai_connection_tested` (`level === "info"`) and `antigravity_remote_runtime_ready` (`level !== "error"`) are present and neither `status === "fail"` nor an authentication failure occurred. Unbound/unauthenticated results (lacking `ai_connection_tested`) continue to fail.
- `server/src/__tests__/agent-harness-verification.test.ts`: covers the exact Kubernetes-sandbox receipt (`sandbox_test_identity` + `ai_connection_tested` + `antigravity_remote_runtime_ready`), rejects missing `ai_connection_tested`, rejects unrelated adapters / error-level checks, and rejects auth failures.

## Why keep-minimal

The allowlist of passing verification receipts lives directly inside upstream's `assertHarnessTestPassed` function, and there is no plugin seam around `assertHarnessTestPassed` for built-in `paperclip_runner` adapters. Keep this minimal two-predicate check in place until upstream either admits `antigravity_remote_runtime_ready` + `ai_connection_tested` directly or enables native `antigravity_metadata_verified` on Kubernetes exec sandboxes.
