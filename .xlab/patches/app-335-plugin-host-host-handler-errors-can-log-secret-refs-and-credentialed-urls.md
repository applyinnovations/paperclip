# Plugin host handler errors never echo secret refs, credentialed URLs or bound values

- Branch: `APP-335-plugin-host-host-handler-errors-can-log-secret-refs-and-credentialed-urls` ([#97](https://github.com/applyinnovations/paperclip/pull/97))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

Security fix. `dispatchWorkerRequest` in `plugin-worker-manager.ts` logged every host handler failure and returned it to the worker as raw text. `secrets.resolve` echoed the plugin's whole `secretRef` (a raw token pasted into a secret config field), and `http.fetch` echoed `user:pass@` and `?token=`. Those messages now describe only the shape of the bad input, and every handler error is scrubbed by the new additive module `server/src/services/plugin-host-error-redaction.ts` (URL userinfo/query/fragment, the drizzle `params:` section through end of message, bearer and secret-field text) before it is logged or sent to the worker. Upstream's dispatch path changes in one call site. Unblocks showing host handler error text in the APP-334 alert.
