# Stop held event-notification scopes from denying unscoped plugin worker calls

- Branch: `APP-3770-incident-github-plugin-reconcile-passes-see-0-pr-heads-and-webhooks-502-with-invocation_scope_denied-since-19-5` ([#311](https://github.com/applyinnovations/paperclip/pull/311))
- Upstream status: Not yet offered; generic bug fix in upstream code, to be offered upstream after merge
- Disposition: upstream-pr

Lifecycle: nothing in it is xlab-specific. Any install whose plugins get `onEvent` notifications and also make timer-driven or webhook-driven host calls hits the same denial. It is offered upstream as one PR after merge, and that PR is linked here. This record is dropped once upstream fixes it. Placement keeps the drop cheap: one condition in `contextForWorkerMessage` in `server/src/services/plugin-worker-manager.ts`, plus a test and its worker fixture.

`notify()` registers the event's invocation scope with a 15-minute TTL, because a notification has no response that would settle it. `contextForWorkerMessage` denied every worker→host call without an invocation id while any scope was registered, and that included these TTL-held notification scopes. So for 15 minutes after each `onEvent`, the plugin's unscoped calls were refused with `invocation_scope_denied`. Those calls are the reconcile `http.fetch`, `metrics.write` and the webhook's `githubApp.verifyWebhook`. In APP-3770 this made the GitHub plugin's reconcile see 0 PR heads and its webhooks answer 502. Now only in-flight host→worker calls make an unscoped call ambiguous. An unscoped context has no company, so the SDK gate still refuses company-scoped methods. The race that remains while a host→worker call is in flight is tracked separately (APP-3772).
