# Verify Google account and model after remote sandbox pack probe for Antigravity

- Branch: `board/APP-3958-accept-antigravity-remote-runtime-ready` ([#315](https://github.com/applyinnovations/paperclip/pull/315))
- Upstream status: Not yet offered; generic Kubernetes/managed-sandbox Antigravity lifecycle verification bug fix (upstream candidate)
- Disposition: keep-minimal

On non-runner-task remote sandboxes (such as Kubernetes exec sandboxes, where `target.kind === "remote"`, `target.transport === "sandbox"`, and `target.runnerTask` is absent), `testAntigravityConnection` (`server/src/services/antigravity-connection-probe.ts:132`) previously returned early after `probeAntigravityExecutionTarget(target, { apiKey })` with `status: "warn"` (`antigravity_remote_runtime_ready`), skipping local admission-only account and model verification. `assertHarnessTestPassed` (`server/src/services/agent-harness-verification.ts:63-73`) intentionally rejects `status: "warn"` without a verified account/model receipt, trapping every Kubernetes-sandbox Antigravity agent in `lifecycleState: "verifying"`.

## Where it lives

- `server/src/services/antigravity-connection-probe.ts` (`testAntigravityConnection`): for released remote sandbox targets (`target.transport === "sandbox"` without `runnerTask`) when managed Google credentials (`context.managedAiCredentialHome`) or `GEMINI_API_KEY` are present, runs `probeAntigravityExecutionTarget` first (failing closed if the remote sandbox lacks the verified provider pack) and then falls through to the existing admission-only `probeNativeRunnerEnvironment({ admissionOnly: true })` check on the server, returning `status: "pass"` with both `antigravity_remote_runtime_ready` (`info`) and `antigravity_metadata_verified` (`info`). SSH remote targets, pending releases, and credential-less probes retain the existing early `remoteProbe` return.
- `server/src/__tests__/antigravity-connection-probe.test.ts`: covers managed remote sandbox verification for both Google sign-in and Gemini API key (proving both remote pack verification and native admission run and pass `assertHarnessTestPassed`), fail-closed behavior when the remote pack check fails or native admission fails, and fallback to `status: "warn"` when no credentials are supplied.

## Why keep-minimal

The early return for `target.kind === "remote"` lives inside upstream's `testAntigravityConnection`, and `assertHarnessTestPassed` intentionally requires verified account/model admission before transitioning an agent out of `verifying`. Running the existing remote pack check followed by the existing server-side admission-only probe keeps `assertHarnessTestPassed` untouched and adds only a minimal guard in `antigravity-connection-probe.ts` until upstream supports native `antigravity_metadata_verified` on non-runner-task remote sandboxes.
