# GitHub App installation credentials

- Branch: `feat/github-app-installation-credentials` ([#3](https://github.com/applyinnovations/paperclip/pull/3))
- Upstream status: Not yet offered
- Disposition: keep-minimal — the host mints installation tokens from a key it holds, so it cannot move into a plugin without handing the key out. Upstream's GitHub App connection work in the range (#21641, #22978) is not equivalent; any replacement needs Security Watch and CTO sign-off

Agents clone, push and open PRs as `paperclip-xlab-now[bot]` with one-hour tokens; no personal tokens

Native `paperclip_runner` sandbox runs reach the App too ([#336](https://github.com/applyinnovations/paperclip/pull/336), APP-4822). Upstream's `resolveManagedGitHubIdentitySelection` reports `configured` only when a GitHub tool connection exists. That decides whether a native sandbox run gets the session supervisor's run-scoped broker or anonymous, token-free `git`/`gh` launchers. So a company whose only GitHub access is the operator App could not push from native runs, while `claude_local`/`codex_local` runs, which always get a broker, could. Fork-owned `withOperatorGitHubApp()` (`server/src/services/github-app-operator-selection.ts` + `.test.ts`) reports a company with an operator App (env or `PAPERCLIP_GITHUB_APPS_FILE`) as configured. Upstream `server/src/services/heartbeat/execution-configuration.ts` needs a minimal 2-line adapter call to apply `withOperatorGitHubApp()` to `githubSelection` while keeping `useHostGitHub` on the connection-only selection — this wiring cannot move out because `prepareHeartbeatExecutionConfiguration` computes both `useHostGitHub` and the downstream `githubSelection` directly from `githubIdentity.value` with no extension hook.

Fixture hygiene (APP-2984): replaced deployment-specific app slug, bot login, repository, and remote fixture names in `github-app-installation-credentials.test.ts` and `github-operation-credentials.test.ts` with generic placeholders while preserving all credential and security boundary assertions.
