# Stop cancels remote provider leases for runs without another stop channel (APP-1393)

- Branch: `APP-1393-stop-cancels-provider-lease` ([#180](https://github.com/applyinnovations/paperclip/pull/180))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

When a legacy sandbox run has no registered adapter control and no host process (for example, executing inside a remote sandbox provider RPC such as `mac-lanes`), `cancelRunInternal` releases its active remote provider leases with `cancelActiveWork: true` before promoting successors so provider capacity is freed promptly.
