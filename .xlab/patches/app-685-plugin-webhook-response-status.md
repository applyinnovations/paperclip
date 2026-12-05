# Plugin webhook response status: `onWebhook` may return `{ status }`

- Branch: `APP-685-return-non-2xx-when-a-github-webhook-fails-verification-and-alert-on-it` ([#127](https://github.com/applyinnovations/paperclip/pull/127))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

`POST /api/plugins/:pluginId/webhooks/:endpointKey` answered 200 to every delivery the worker handled, including ones the plugin rejected for a bad signature or a missing webhook secret, so the provider's delivery history showed success and no HTTP alert could see the failure. `onWebhook` can now return `{ status }` (2xx, 4xx or 5xx; anything else stays 200); a 4xx/5xx is recorded as a failed delivery. Plugins that return nothing are unchanged.

Placement: the contract is in the plugin SDK (`PluginWebhookResult` in `define-plugin.ts` and `protocol.ts`, passed through `worker-rpc-host.ts`); the host route reads the returned status. Only the plugin knows whether it rejected a delivery, so the status cannot be decided in the host. Nothing in it is xlab-specific. The GitHub plugin's use of it is in `applyinnovations/paperclip-plugin-github`.
