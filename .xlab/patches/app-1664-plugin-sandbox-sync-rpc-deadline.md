# Plugin sandbox sync RPCs default to the driver's acquire budget

- Branch: `APP-1664-fix-mac-lanes-plugin-worker-keeps-2-3-gib-after-an-abandoned-environmentsyncout` ([#197](https://github.com/applyinnovations/paperclip/pull/197))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

Placement: one helper in `server/src/services/environment-runtime.ts`, called by `callPluginEnvironmentSync`, plus the exported constant `PLUGIN_SANDBOX_SYNC_DEFAULT_TIMEOUT_MS`. It reuses the driver lookup `environmentAcquire` already does, so it needs no config seam; nothing in it is xlab-specific.

`callPluginEnvironmentSync` passed no RPC timeout when the provider config set no `timeoutMs` and the caller sent no `minimumTimeoutMs`, so `environmentSyncIn`/`environmentSyncOut` fell back to the worker manager's 30 s default. A provider that resumes a parked sandbox before it syncs (mac-lanes waits up to its 15 min acquire budget) therefore timed out on every sync-out on 2026-12-01, failing the run while the worker went on syncing (APP-1658, APP-1664). Sync RPCs now default to `max(5 min, driver.defaultAcquireTimeoutMs)`, as `environmentAcquire` does; a configured `timeoutMs` and a per-call `minimumTimeoutMs` keep their effect. Extends `app-195-cap-sandbox-transfers.md`'s sync path. The host still does not cancel the worker's call when it stops waiting (APP-1668).
