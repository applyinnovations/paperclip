# Kubernetes Sandboxes and pods are labelled with their agent, not their run

- Branch: `fix/APP-180-kubernetes-agent-id-shutdown-renewal` ([#185](https://github.com/applyinnovations/paperclip/pull/185))
- Upstream status: Not yet offered; upstream `master` has the same bug. Branch `upstream/k8s-agent-id-label` merges cleanly into upstream `master` and needs someone with `paperclipai/paperclip` access to open it
- Disposition: upstream-pr — a generic bug fix with nothing xlab-specific in it; drop this record when upstream ships it

Every Sandbox and pod carried the run ID in `paperclip.io/agent-id`. A TODO used `runId` as a stand-in, although the host sends `agentId`. So nothing in the cluster could group Sandboxes by agent: not quota sizing, alerts or the orphan sweeper. The label is now the lease's `agentId`. A lease with no agent gets no label. The upstream edit is one argument in `plugin.ts` (`agentId: params.agentId`) and an optional field in `utils.ts`'s `paperclipLabels`; it is the fix itself, so there is nothing to move into a seam.
