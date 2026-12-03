# Claude subscription OAuth for environment drivers

- Branch: `fix/claude-oauth-sandbox-passthrough` ([#2](https://github.com/applyinnovations/paperclip/pull/2))
- Upstream status: Not yet offered
- Disposition: keep-minimal — the subscription token is injected where the environment driver builds the sandbox env; a plugin cannot add a credential to another adapter's process

Sandboxed Claude agents authenticate with the shared `CLAUDE_CODE_OAUTH_TOKEN`
