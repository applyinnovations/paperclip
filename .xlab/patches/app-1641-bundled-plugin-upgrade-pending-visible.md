# Bundled plugin left in `upgrade_pending` is visible (boot error log, `paperclip_plugin_status{plugin_key,status,bundled}` on `/metrics`)

- Branch: `APP-1641-alert-when-a-bundled-plugin-is-left-in-upgrade_pending-after-a-deploy-github-gate-was-down-11-42-12-06-on-2026-` ([#198](https://github.com/applyinnovations/paperclip/pull/198))
- Upstream status: Not yet offered; generic, upstream candidate

On 2026-12-01 a GitHub plugin bundle added a capability, so `reconcileBundledPluginManifest` moved the plugin to `upgrade_pending` and `loadAll` skipped it. For 24 minutes the approval gate was down and its webhooks returned 400, and nothing alerted (APP-1641). `ensureBundledPlugins` now logs at error level, with a stable message, each bundled plugin a boot leaves in `upgrade_pending`, and the process-metrics registry exports each installed plugin's status, read live from `plugins` on every scrape (a failed read keeps the last values). The Mimir rule `PaperclipBundledPluginUpgradePending` in `deployments` alerts on it. Extends `app-195-process-metrics.md`. The capability-approval gate is unchanged. No schema change
