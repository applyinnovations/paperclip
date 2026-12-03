# Sandbox workspaces enable the repository's own Git hooks (`.githooks`)

- Branch: `APP-1603-agent-workspaces-do-not-enable-repository-git-hooks-githooks-format-failures-reach-ci-instead-of-commit-time` ([#193](https://github.com/applyinnovations/paperclip/pull/193))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

A sandbox workspace's `.git` comes from a fresh host clone on every staging, so it never had `core.hooksPath`. A repository's commit-time checks (for example a `.githooks/pre-commit` that formats staged YAML) never ran for agents, and the failures showed up in CI about 20 minutes later. The workspace `syncIn` operation now ends with a best-effort post-upload command covering the root repository (when present) and every staged managed project repository, recursively: each one with a real `.githooks` directory and no local `core.hooksPath` gets `core.hooksPath=.githooks`. The setting stays in the sandbox (`.git` is excluded from the copy-back; history returns as a bundle), so host-side Git never runs repository hooks.
