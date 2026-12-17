# Per-company GitHub Apps (`PAPERCLIP_GITHUB_APPS_FILE`)

- Branch: `feat/per-company-github-apps` ([#18](https://github.com/applyinnovations/paperclip/pull/18))
- Upstream status: Not yet offered
- Disposition: keep-minimal — the host holds each company's App key and mints tokens per company; the plugin capabilities it adds are the seam, and the key handling cannot move into a plugin without exposing keys

Each company (Apply Innovations, The Calile, Playable, KinesisLabs) gets its own App, bot identity and repository access, so Git rulesets can tell companies apart. Adds the `github.app.token` and `github.app.webhooks.verify` plugin capabilities for the forthcoming GitHub plugin. Extends `github-app-installation-credentials.md`

Fixture hygiene (APP-2984): replaced deployment-specific company, key-path, and repository fixture/example names in `doc/connections/GITHUB.md` and `server/src/__tests__/github-app-per-company.test.ts` with generic placeholders while preserving all isolation and security boundary assertions.
