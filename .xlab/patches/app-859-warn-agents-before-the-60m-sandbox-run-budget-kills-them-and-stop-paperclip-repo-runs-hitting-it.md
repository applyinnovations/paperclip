# Sandbox runs stop before the pod's shutdown (`PAPERCLIP_RUN_DEADLINE_AT`)

- Branch: `APP-859-warn-agents-before-the-60m-sandbox-run-budget-kills-them-and-stop-paperclip-repo-runs-hitting-it` ([#154](https://github.com/applyinnovations/paperclip/pull/154))
- Upstream status: Not yet offered; generic, to offer once it has run in production
- Disposition: keep-minimal

The Kubernetes Sandbox shuts down at lease acquire + `podActivityDeadlineSec`
(3,600 s), but the adapter timeout for sandbox runs defaults to 14,400 s, so it
never fired: the controller deleted the pod with the agent in it and the
post-run restore failed against a dead pod (`container not found ("agent")`,
`adapter_failed`), losing unpushed work and retrying into the same kill (12
runs, 726 slot-min on 2026-11-30/12-01, APP-1417). The provider now reports the
pod's `shutdownAt` in lease metadata, the server puts it on the sandbox target
as `podShutdownAt`, and the adapter timeout ends 5 min before it, measured
again immediately before the agent launches, so the run stops as an adapter timeout with a live pod for
restore. When less than one second of run time is left before that 5 min
reserve, the agent is not launched: the timeout resolution and both sandbox
launch paths throw `SandboxRunBudgetExhaustedError`
(`sandbox_run_budget_exhausted`) instead of granting a floor or a 0 ("no
timeout"). `claude_local` also gets `PAPERCLIP_RUN_DEADLINE_AT` and a prompt line
with the stop time. No change when a provider reports no shutdown time. Builds
on `kubernetes-sandbox-v1beta1.md` (the Sandbox `shutdownTime`).

A lease with `renewShutdownTime: true` in its metadata (APP-180: a Sandbox
without a caller deadline has its `shutdownTime` renewed while in use) is not
capped by its recorded `shutdownAt`, which is only the acquire-time deadline;
an attested lease expiry (a caller-limited lease) still caps it (APP-6910).
Without that, a reused renewable lease past ~55 min refused every launch with
`sandbox_run_budget_exhausted` although its pod was not about to stop.

## Footprint (`keep-minimal`)

**Where it lives.** All of the behaviour is in a new file,
`packages/adapter-utils/src/sandbox-pod-shutdown.ts` (budget, refusal, timeout
clamps, deadline env and prompt note, and the server's `shutdownAt`/expiry
merge), tested in `sandbox-pod-shutdown.test.ts`. No upstream test file is
edited.

**Remaining inline lines, and why they cannot move out.**

- `adapter-utils/src/execution-target.ts`: the optional `podShutdownAt` field on
  the sandbox target and its line in `parseAdapterExecutionTarget` (the target
  is the only thing that reaches the adapter, and it is serialized); the
  `sandbox_pod_shutdown` timeout source and its description; one call in
  `resolveAdapterExecutionTargetTimeout`; one call in
  `runAdapterExecutionTargetProcess`, after its awaited progress callback; and
  in `startAdapterExecutionTargetProcessSessionBridge` one call bounding setup
  plus one re-measure right before each of its two agent launches (polled and
  streamed), with the session's existing cleanup on refusal. Every adapter
  resolves its timeout and launches through these three functions, so a clamp
  anywhere else would have to be repeated in each adapter, and only a check
  inside them, after their own awaited preparation (script sync, deferred env,
  payload staging), sees the time that preparation took.
- `adapters/claude-local/src/server/execute.ts`: one import, one env line and
  one prompt-section line. Only the adapter builds its env and prompt.
- `server/src/services/environment-execution-target.ts`: one import and the
  `podShutdownAt` field where the sandbox target is built.
- `plugins/sandbox-providers/kubernetes`: `shutdownAt` in lease metadata (on
  acquire and kept on resume). This provider is already carried by
  `kubernetes-sandbox-v1beta1.md`.
  The `shutdownTime` lease field from APP-1691 is not reused: it is set for the
  `sandbox-cr` backend only and is diagnostic, while `shutdownAt` covers the
  `job` backend too and drives the deadline.

Re-check at each checkpoint; switch to `drop-on-upstream` if upstream adds a
provider shutdown deadline to the execution target.
