# Kubernetes lease release and destroy return a termination receipt

- Branch: `fix/kubernetes-termination-receipts`
- Upstream status: Offered upstream: [paperclipai/paperclip#22589](https://github.com/paperclipai/paperclip/pull/22589) (2026-11-23)
- Disposition: upstream-pr — offered as paperclipai/paperclip#22589 (open at f91e05406d0c)

The provider returned nothing from release/destroy, so a cancelled run's lease never carried a termination receipt and pausing or terminating that agent could never complete (`pausing` forever). It now returns `destroyed` once the Foreground-deleted workload and its pod are confirmed gone, and no receipt if they are still terminating, so the host retries
