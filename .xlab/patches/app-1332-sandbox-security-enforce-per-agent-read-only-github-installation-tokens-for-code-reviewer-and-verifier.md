# Per-agent down-scoped GitHub App installation tokens (`permissions.githubTokenProfile`: `write` / `review` / `read-only`)

- Branch: `APP-1332-sandbox-security-enforce-per-agent-read-only-github-installation-tokens-for-code-reviewer-and-verifier` ([#174](https://github.com/applyinnovations/paperclip/pull/174))
- Upstream status: Not yet offered; generic, upstream candidate

Security fix. Every agent got the same full installation token, so a Code Reviewer could push to the PRs it reviewed; the approval gate then counted it as an implementer and deadlocked the PRs. Agents now carry a token profile in their permissions (round-trips through `.paperclip.yaml`, board/CEO-only to change). `review` and `read-only` tokens are minted with GitHub's per-token `permissions` (contents read; pull_requests write or read; issues write; checks and statuses read), so GitHub refuses pushes, branch writes and merges with 403. Tokens are cached per company, App installation and profile. A restricted agent gets only its down-scoped App token, never connection, company-secret or env tokens, and an unknown profile fails closed to `read-only`. Extends the GitHub App rows above; no schema migration

Follow-up (APP-1721): `server/src/__tests__/run-trust-preset.test.ts` mocked `git-credentials.js` with a fixed export list, so the `agentGitHubTokenProfile` call this change adds to `github-operation-credentials.ts` failed there. The mock now spreads the real module and overrides only the credential store.
