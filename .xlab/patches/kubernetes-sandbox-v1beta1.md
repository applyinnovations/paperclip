# Kubernetes provider on agent-sandbox `v1beta1`

- Branch: `fix/kubernetes-sandbox-v1beta1` ([#4](https://github.com/applyinnovations/paperclip/pull/4)); `fix/APP-180-kubernetes-agent-id-shutdown-renewal` ([#185](https://github.com/applyinnovations/paperclip/pull/185))
- Upstream status: Not yet offered
- Disposition: decouple-plugin — Wave 2: the Kubernetes provider is itself a sandbox-provider plugin (`packages/plugins/sandbox-providers/kubernetes`), and the `v1beta1` CRD, its `shutdownTime` and the renewal are the bulk of the fork's divergence there; build and ship our provider variant as a separately versioned plugin (Layer 0) or offer the `v1beta1` move upstream, instead of carrying it inside upstream's `plugin.ts`
- Review-by: 2027-01-31

The cluster runs agent-sandbox v1.0.7, which serves `agents.x-k8s.io/v1beta1`; upstream still targets `v1alpha1`. Adds a controller-enforced shutdown deadline so orphaned sandboxes are reaped

## Folded follow-up records

These records extended this change's own carried code and could not ship or drop without it, so they are one logical carried change (APP-6890). Their text is kept as it was; their branches and PRs are on the `Branch:` line above.

### Kubernetes Sandbox `shutdownTime` is renewed while the lease is in use

Folded from `app-180-kubernetes-shutdown-renewal.md` (APP-6890). Former upstream status: Not offered on its own. It extends `kubernetes-sandbox-v1beta1.md`: upstream targets `v1alpha1` and has no Sandbox `shutdownTime` to renew, so this goes upstream together with that record Former disposition: `keep-minimal`.

The Sandbox deadline was creation + `podActivityDeadlineSec` (1 h) and never moved, so the sandbox-controller deleted the pod of any run longer than an hour mid-run. While a command or sync runs in the pod, the worker now keeps `shutdownTime` at least one `podActivityDeadlineSec` ahead. It renews every quarter of the deadline, at most every 5 min, with targets rounded up to whole seconds, and also renews on resume. An idle (orphaned) lease is still reaped one deadline after its last use. A lease with a caller deadline (sign-in) is never extended. Renewal needs `patch` on `sandboxes` in tenant namespaces (deployments#370).
