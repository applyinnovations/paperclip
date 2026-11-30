# Sandbox runs stop before the pod's shutdown (`PAPERCLIP_RUN_DEADLINE_AT`)

- Branch: `APP-859-warn-agents-before-the-60m-sandbox-run-budget-kills-them-and-stop-paperclip-repo-runs-hitting-it` ([#154](https://github.com/applyinnovations/paperclip/pull/154))
- Upstream status: Not yet offered

The Kubernetes Sandbox shuts down at lease acquire + `podActivityDeadlineSec`
(3,600 s), but the adapter timeout for sandbox runs defaults to 14,400 s, so it
never fired: the controller deleted the pod with the agent in it and the
post-run restore failed against a dead pod (`container not found ("agent")`,
`adapter_failed`), losing unpushed work and retrying into the same kill (12
runs, 726 slot-min on 2026-11-30/12-01, APP-1417). The provider now reports the
pod's `shutdownAt` in lease metadata, the server puts it on the sandbox target,
and the adapter timeout ends 5 min before it so the run stops as an adapter
timeout with a live pod for restore. `claude_local` also gets
`PAPERCLIP_RUN_DEADLINE_AT` and a prompt line with the stop time. No change when
a provider reports no shutdown time. Generic; upstream candidate. Builds on
`kubernetes-sandbox-v1beta1.md` (the Sandbox `shutdownTime`).
