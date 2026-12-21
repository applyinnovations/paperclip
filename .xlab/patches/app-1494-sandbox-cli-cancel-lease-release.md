# Cancelling a sandbox CLI run releases its lease at once (`executeWithSandboxCancellation`, `cancelActiveWork: true`)

- Branch: `APP-1494-paperclip-cancelling-a-run-mid-execution-must-release-its-sandbox-lease-cancelactivework` ([#201](https://github.com/applyinnovations/paperclip/pull/201))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic sandbox cancellation bug fix for all direct CLI adapters

A direct-CLI run on a sandbox target (claude, codex, cursor, gemini, kimi, opencode, pi) never registered for Stop. Cancel marked the run `cancelled` but released nothing, so the lease and the remote agent stayed until the agent exited by itself (33 min on 2026-12-01, which blocked a host's only cold-start slot). Grok-local's wrapper is now a shared adapter-utils helper (`executeWithSandboxCancellation`) that all eight CLI adapters use: on Stop it calls `stopRemoteStartup`, which releases the run's leases with `cancelActiveWork: true` without waiting for the in-flight execute.
