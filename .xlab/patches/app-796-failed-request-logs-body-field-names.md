# Failed-request access logs record body field names, not values (`reqBodyKeys`) (APP-795)

- Branch: `APP-796-build-log-body-field-names-not-values-on-failed-http-access-log-lines` ([#147](https://github.com/applyinnovations/paperclip/pull/147))
- Upstream status: Not yet offered; generic, upstream candidate (extends upstream's tool-call body redaction, paperclipai/paperclip#22635)
- Disposition: upstream-pr

Every access-log line with status >= 400 on a generic route carried the full request body through `redactSensitive`, which strips only credential-shaped keys, so issue titles, descriptions, comment and document bodies reached the logs. Both generic `customProps` branches in `server/src/middleware/logger.ts` now log `reqBodyKeys`, the top-level field names only, via one small `requestBodyKeys` helper. Fully redacted routes (MCP, private webhooks, muse, dot principal, agent commentary/observability, and upstream's tool-call routes) keep `reqBody: "[REDACTED]"`. `reqParams`, route path and `errorContext` are unchanged. Drop when upstream stops logging generic failed-request bodies.
