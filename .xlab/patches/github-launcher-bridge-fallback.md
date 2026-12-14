# GitHub launcher falls back to the run's API URL (bridge)

- Branch: `fix/github-launcher-bridge-fallback`
- Upstream status: Not yet offered
- Disposition: upstream-pr — generic; at checkpoint f91e05406d0c the fallback was rebuilt on upstream's broker-file recovery and askpass launcher

The broker URL is the control plane's cluster-internal address. A sandbox outside the cluster network (mac-lanes Macs) can't reach it, so `git`/`gh` ran without the company App's credentials (`broker_transport_unavailable`), although the run's callback bridge forwards the credentials route. The launcher now tries the API URL when the broker URL can't be reached; Kubernetes pods keep the direct path
