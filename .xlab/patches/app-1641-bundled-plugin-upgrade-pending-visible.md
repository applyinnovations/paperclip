# Bundled plugin left in `upgrade_pending` is visible (boot error log, `paperclip_plugin_status{plugin_key,status,bundled}` on `/metrics`)

- Branch: `APP-1641-alert-when-a-bundled-plugin-is-left-in-upgrade_pending-after-a-deploy-github-gate-was-down-11-42-12-06-on-2026-` ([#198](https://github.com/applyinnovations/paperclip/pull/198))
- Upstream status: Not offered; the metric extends `app-195-process-metrics.md`, which is not upstream
- Disposition: keep-minimal

On 2026-12-01 a GitHub plugin bundle added a capability, so `reconcileBundledPluginManifest` moved the plugin to `upgrade_pending` and `loadAll` skipped it. For 24 minutes the approval gate was down and its webhooks returned 400, and nothing alerted (APP-1641). `ensureBundledPlugins` now logs at error level (through the fork seam `bundled-plugin-upgrade-pending.ts`), with a stable message, each bundled plugin a boot leaves in `upgrade_pending`, and the process-metrics registry exports each installed plugin's status, read live from `plugins` on every scrape (a failed read keeps the last values). The Mimir rule `PaperclipBundledPluginUpgradePending` in `deployments` alerts on it. Extends `app-195-process-metrics.md`. The capability-approval gate is unchanged. No schema change.

## Follow-up: the cause, at warn (APP-1552)

- Branch: `APP-1552-paperclip-server-warn-with-the-new-capability-list-when-a-bundled-plugin-goes-to-upgrade_pending` ([#230](https://github.com/applyinnovations/paperclip/pull/230))
- Upstream status: Not yet offered; unlike the metric half, this part is generic and can be offered upstream on its own
- Disposition: keep-minimal

The error line above says a plugin is down; it does not say why. On 2026-12-01 the only line naming the cause was an `info` one that left out the capability. When reconcile moves a bundled plugin to `upgrade_pending` because its shipped bundle adds capabilities beyond the approved set, the server now also logs at `warn` with a stable message (`BUNDLED_PLUGIN_CAPABILITY_APPROVAL_MESSAGE`) and `{ pluginKey, version, addedCapabilities }`, so a Loki rule can match on it. It covers every distribution-bundled plugin. The approval decision and the single atomic status/manifest write are unchanged.

## Footprint (`keep-minimal`)

The logic lives in fork-only files. The change cannot be offered upstream on its own because the metric half extends APP-195's fork-only `/metrics` listener.

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/bundled-plugin-upgrade-pending.ts` | new | Stable log messages, the error-level report and (APP-1552) the warn with the added capabilities |
| `server/src/__tests__/bundled-plugin-upgrade-pending.test.ts` | new | Boot-log tests, including the APP-1552 warn; nothing added to upstream `bundled-plugins.test.ts` |
| `server/src/process-metrics.ts`, `process-metrics.test.ts` | fork-only (APP-195) | `paperclip_plugin_status` gauge and `readPluginStatuses` |
| `server/src/services/bundled-plugins.ts` | upstream | One import, and the `upgrade_pending` branch inside `ensureBundledPlugins` now also matches a plugin still pending from an earlier boot and calls the seam. Only that loop knows which bundled plugins this boot leaves pending, and it exposes no hook to observe that from outside. APP-1552: the `requiresApproval` return inside `reconcileBundledPluginManifest` also calls `reportBundledPluginCapabilityApproval`; only that function holds the bundle and approved manifests at the moment it gates the plugin, and it returns nothing but the status. |
| `server/src/app.ts` | upstream | One line publishing `app.locals.bundledPluginKeys`; the resolved bundled plugin list exists only inside `createApp`. |
| `server/src/index.ts` | upstream | Passes the plugin-status reader and the bundled key list to APP-195's fork `startConfiguredProcessMetrics`, and sets the key list once `createApp` returns. |
