# Distribution catalog that changes at runtime (`PAPERCLIP_DISTRIBUTION_CATALOG_WATCH`) and a pinned-image sync for it

- Branch: `APP-2268-build-plugin-pins-upgrade-the-running-server-no-pod-rollout` ([#238](https://github.com/applyinnovations/paperclip/pull/238))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

About half of the server's pod rollouts (17 of 35 in 2026-11-26 → 12-02) only delivered a new plugin bundle: each plugin image was an init container, so a pin changed the pod template, although the server can already swap a plugin's worker in place. With `PAPERCLIP_DISTRIBUTION_CATALOG_WATCH=true` (off by default; ignored on managed instances) the server watches `distribution/catalog.json` and, on a swap, re-reads it with the startup checks (last good catalog kept on failure), and hands entries that changed, for keys selected at boot only, to the startup reconcile (`ensureBundledPlugins`: identity/version check, package rebind, `upgrade_pending` in one write on new capabilities). Then it restarts a `ready` worker from the new bundle or stops the old worker of a plugin awaiting approval, and records `plugin.upgraded` activity. The activation guard reads the live catalog. `server/src/plugin-distribution-sync.ts` is a separate process (a sidecar, never the server) that pulls digest-pinned images from one allowed registry into versioned bundle directories and swaps the catalog in atomically. The `deployments` change (pins ConfigMap, sidecar, least-privilege pull user) is separate.

## Footprint

| File | Kind | Why |
| --- | --- | --- |
| `server/src/services/distribution-catalog-watch.ts` | new | Watcher, change selection, runtime reconcile |
| `server/src/plugin-distribution-sync.ts` | new | Sidecar command: pins, OCI pull by digest, tar layers, atomic catalog |
| `server/src/__tests__/distribution-catalog-watch.test.ts`, `plugin-distribution-sync.test.ts` | new | Tests |
| `server/src/services/distribution-plugin-catalog.ts` | upstream | `distributionPluginActivationGuard` also takes a getter, so the guard follows a live catalog |
| `server/src/app.ts` | upstream | Creates the watcher (null when off), passes the getter to the guard, starts it after boot reconcile, closes it on shutdown |
| `doc/plugins/DISTRIBUTION-PLUGINS.md` | upstream | "Changing the catalog at runtime" |
