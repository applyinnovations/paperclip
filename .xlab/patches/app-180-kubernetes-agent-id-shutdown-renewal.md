# Kubernetes Sandboxes are labelled with their agent, and their `shutdownTime` is renewed while the lease is in use

- Branch: `fix/APP-180-kubernetes-agent-id-shutdown-renewal` ([#185](https://github.com/applyinnovations/paperclip/pull/185))
- Upstream status: Agent label: not yet offered; upstream has the same bug (branch `upstream/k8s-agent-id-label` ready, needs someone with `paperclipai/paperclip` access to open it). Renewal: rides with `kubernetes-sandbox-v1beta1.md`, because upstream has no Sandbox `shutdownTime` to renew

**Agent label.** Every Sandbox and pod carried the run ID in `paperclip.io/agent-id`. A TODO used `runId` as a stand-in, although the host sends `agentId`. So nothing in the cluster could group Sandboxes by agent: not quota sizing, alerts or the orphan sweeper. The label is now the lease's `agentId`. A lease with no agent gets no label.

**Renewal.** The Sandbox deadline was creation + `podActivityDeadlineSec` (1 h) and never moved, so the sandbox-controller deleted the pod of any run longer than an hour mid-run (APP-1238, APP-1689). While a command or sync runs in the pod, the worker now keeps `shutdownTime` at least one `podActivityDeadlineSec` ahead. It renews every quarter of the deadline, at most every 5 min, with targets rounded up to whole seconds, and also renews on resume. An idle (orphaned) lease is still reaped one deadline after its last use. A lease with a caller deadline (sign-in) is never extended. Renewal needs `patch` on `sandboxes` in tenant namespaces (deployments#370). Extends `kubernetes-sandbox-v1beta1.md`.
