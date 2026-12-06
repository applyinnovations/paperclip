# Kubernetes provider on agent-sandbox `v1beta1`

- Branch: `fix/kubernetes-sandbox-v1beta1` ([#4](https://github.com/applyinnovations/paperclip/pull/4))
- Upstream status: Not yet offered
- Disposition: upstream-pr — upstream still targets `v1alpha1` at f91e05406d0c

The cluster runs agent-sandbox v1.0.7, which serves `agents.x-k8s.io/v1beta1`; upstream still targets `v1alpha1`. Adds a controller-enforced shutdown deadline so orphaned sandboxes are reaped
