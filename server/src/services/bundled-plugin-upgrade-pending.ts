/**
 * Fork seam (APP-1641): report a bundled plugin that a boot leaves in
 * `upgrade_pending`.
 *
 * The capability-approval gate itself stays as it is: `loadAll()` starts only
 * `ready` plugins, so the plugin's worker, jobs, event handlers and webhook
 * route are all down until an operator enables it. That is a silent outage
 * (APP-1641: the GitHub gate was down for 24 minutes after a deploy), so it is
 * logged at error level. The live state is also exported as
 * `paperclip_plugin_status` on `/metrics` (see process-metrics.ts).
 */

/**
 * Stable log message for a bundled plugin that boot leaves in
 * `upgrade_pending`. Log-based alerting matches on it, so keep it unchanged.
 */
export const BUNDLED_PLUGIN_UPGRADE_PENDING_MESSAGE =
  "bundled plugin left in upgrade_pending after boot; its worker will not start until an operator approves the new capabilities";

export function reportBundledPluginUpgradePending(
  logger: { error(obj: Record<string, unknown>, msg: string): void },
  plugin: { pluginId: string; pluginKey: string; previousStatus: string },
): void {
  logger.error(plugin, BUNDLED_PLUGIN_UPGRADE_PENDING_MESSAGE);
}
