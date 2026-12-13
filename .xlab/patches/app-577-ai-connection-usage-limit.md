# APP-577: Hold every agent on a limited AI connection until reset and fail over

- Branch: `APP-577-subscription-usage-limit-is-retried-as-transient-50-failed-runs-in-30-min-agents-in-error` ([#155](https://github.com/applyinnovations/paperclip/pull/155))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

Scopes provider usage-limit evidence to the shared AI connection so one limited
run holds every agent bound to that connection until the reset window instead of
retrying each agent into `error`. Adds single-run failover to another enabled,
company-shared, unlimited connection of the same provider and method, surfaces
`usageLimit` on `GET /api/ai-connections` and UI, and emits a read-time
`ai_connection_limit` attention notice.
