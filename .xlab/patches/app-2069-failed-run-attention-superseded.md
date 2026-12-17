# Drop `failed_run` attention for terminal or superseded issues (APP-2069)

- Branch: `APP-2069-build-exclude-failed_run-attention-items-for-terminal-issues-or-superseded-by-a-successful-run` ([#232](https://github.com/applyinnovations/paperclip/pull/232), integrated in [#353](https://github.com/applyinnovations/paperclip/pull/353) and continued on #232)
- Upstream status: The feed already filters closed issues via `excludeClosedIssues`. The fork also checks retention and successful handoffs.
- Disposition: upstream-pr

The feed, badge and retention drop exhausted failures on done or cancelled issues, after a newer run by the same agent, or after a newer success by any agent on the same issue. Explicit issue bindings take precedence over legacy context. Retention checks the current issue status on both load and deadline recheck. Run history stays intact.
