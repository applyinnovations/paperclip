# Plugin webhook response status: `onWebhook` may return `{ status }`

- Branch: `APP-4250-build-honor-plugin-onwebhook-http-status-codes-in-applyinnovations-paperclip-rebase-app-685-paperclip-127-for-p` (successor to [#127](https://github.com/applyinnovations/paperclip/pull/127), first built under APP-685)
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

`POST /api/plugins/:pluginId/webhooks/:endpointKey` answered 200 to every delivery the worker handled, including ones the plugin rejected for a bad signature or a missing webhook secret, so the provider's delivery history showed success and no HTTP alert could see the failure. `onWebhook` can now return `{ status }` (an integer 2xx, 4xx or 5xx; anything else, including no result, stays 200); a 4xx/5xx is recorded as a failed delivery. Plugins that return nothing are unchanged.

Placement: the contract is in the plugin SDK (`PluginWebhookResult` in `define-plugin.ts` and `protocol.ts`, passed through `worker-rpc-host.ts`). The status rule lives in its own file, `server/src/routes/plugin-webhook-response-status.ts`; the host route only reads the returned status and uses it for the response and the delivery record. Only the plugin knows whether it rejected a delivery, so the status cannot be decided in the host. Nothing in it is deployment-specific. Users: the GitHub plugin (`paperclip-plugin-github`) and the App Store Connect plugin (`paperclip-plugin-appstore`, 401 on a bad `X-Apple-SIGNATURE`).
