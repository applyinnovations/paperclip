# GitHub App installation credentials

- Branch: `feat/github-app-installation-credentials` ([#3](https://github.com/applyinnovations/paperclip/pull/3)) · [APP-8209 PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-8209-build-fix-execution-workspace-repositories-anonymous-auth-fallback-and-retry-poisoning-for-private-non-catalog-)
- Upstream status: Not yet offered
- Disposition: keep-minimal — the host mints installation tokens from a key it holds, so it cannot move into a plugin without handing the key out. Upstream's GitHub App connection work in the range (#21641, #22978) is not equivalent; any replacement needs Security Watch and CTO sign-off

Agents clone, push and open PRs as `paperclip-xlab-now[bot]` with one-hour tokens; no personal tokens

Native `paperclip_runner` sandbox runs reach the App too ([#336](https://github.com/applyinnovations/paperclip/pull/336), APP-4822). Upstream's `resolveManagedGitHubIdentitySelection` reports `configured` only when a GitHub tool connection exists. That decides whether a native sandbox run gets the session supervisor's run-scoped broker or anonymous, token-free `git`/`gh` launchers. So a company whose only GitHub access is the operator App could not push from native runs, while `claude_local`/`codex_local` runs, which always get a broker, could. Fork-owned `withOperatorGitHubApp()` (`server/src/services/github-app-operator-selection.ts` + `.test.ts`) reports a company with an operator App (env or `PAPERCLIP_GITHUB_APPS_FILE`) as configured. Upstream `server/src/services/heartbeat/execution-configuration.ts` needs a minimal 2-line adapter call to apply `withOperatorGitHubApp()` to `githubSelection` while keeping `useHostGitHub` on the connection-only selection — this wiring cannot move out because `prepareHeartbeatExecutionConfiguration` computes both `useHostGitHub` and the downstream `githubSelection` directly from `githubIdentity.value` with no extension hook.

APP-8209 extends the run credential path to trusted task repository requests outside the catalog. The controller owns receipt writes and checkout publication, so a plugin cannot check access before insert or repair admission. The GitHub helper probes the normalized Git endpoint anonymously first. If GitHub denies access, the requesting run must have a managed identity or company App that can read that repository. The server repeats the check with the admitting run's credentials. No token enters the receipt. The reserved `run-github:` ID distinguishes these managed receipts from anonymous public checkouts. Older servers reject unknown catalog IDs.

An unpinned failed URL request stays visible as `needs_repair`. When the checkout is absent, the next admission leaves it alone. Call `prepare_repository` again after restoring access to retry the same ref. Existing files and pinned receipts still require normal verification. Runner tool help and generated contracts describe private URL access.

## Footprint

Upstream tests that request a task repository by URL stub the Git access probe (`ghFetch`) as readable so they stay offline. Stubs added from checkpoint `1aadbd1962a8` on carry a `// Fork (github-app-installation-credentials):` comment.

| File | Kind | What |
| --- | --- | --- |
| `server/src/__tests__/task-workspace-binding.test.ts` | upstream | file-wide `ghFetch` stub |
| `server/src/__tests__/task-workspace-repositories-persistence.test.ts` | upstream | file-wide `ghFetch` stub |
| `server/src/__tests__/workspace-preparation-history.test.ts` | upstream | file-wide `ghFetch` stub |
| `server/src/services/heartbeat/workspace-preparation-part-2.test.ts` | upstream | file-wide `ghFetch` stub for "retains task-directory provenance through shared workspace preparation" (upstream moved it here from `workspace-preparation.test.ts` at checkpoint `1aadbd1962a8`) |
| `server/src/services/remote-workspaces.integration.test.ts` | upstream | file-wide `ghFetch` stub; the `needs_repair` case of "cold restores a workspace and prepares its preserved %s repository through normal admission" first checks that admission leaves the dormant URL request alone, then retries it with `request` before upstream's admission steps (checkpoint `1aadbd1962a8`) |
