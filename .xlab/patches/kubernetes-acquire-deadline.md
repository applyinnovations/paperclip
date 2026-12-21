# Bound the lifetime of an unclaimed Kubernetes sandbox

- Branch: `fix/kubernetes-acquire-deadline-recovery-20261216` · `APP-7621-build-implement-creationoperationversion-1-and-automated-creation-reconciliation-for-kubernetes-sandbox-provide`
- Upstream status: Not yet offered
- Disposition: upstream-pr

A host RPC could time out while the provider still waited for a pod. A pod admitted after the failure consumed a quota slot without a lease. The host now supplies its absolute deadline for acquisition. Kubernetes starts the Sandbox with a short controller expiry and only extends it after readiness and pod identification. The extension and failed setup cleanup check the original UID. A lost create reply still leaves an expiry. The policy uses existing create, patch and delete access and requires no list permission or migration.

The Kubernetes driver declares its default pod startup budget for fresh leases so previously saved environments without an override can wait for a cold start. Configuration validation preserves explicit host timeouts across edits, including proxy changes. The host still adds its RPC overhead and the provider still enforces the shorter of its readiness limit and the remaining host deadline.

The Kubernetes provider now uses the host creation UUID to name each Sandbox or Job. Recovery gets that exact object without listing workloads. Before deletion, it verifies company, run, operation, target and observed UID. Foreground deletion uses the UID as a precondition. The host can resolve a version 1 sandbox provider's confirmed absence after the saved settle deadline. Earlier absence and API failures remain retryable. Only the host owns the durable operation and can record that transition.
