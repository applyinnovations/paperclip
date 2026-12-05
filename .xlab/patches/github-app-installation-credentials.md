# GitHub App installation credentials

- Branch: `feat/github-app-installation-credentials` ([#3](https://github.com/applyinnovations/paperclip/pull/3))
- Upstream status: Not yet offered
- Disposition: keep-minimal — the host mints installation tokens from a key it holds, so it cannot move into a plugin without handing the key out. Upstream's GitHub App connection work in the range (#21641, #22978) is not equivalent; any replacement needs Security Watch and CTO sign-off

Agents clone, push and open PRs as `paperclip-xlab-now[bot]` with one-hour tokens; no personal tokens
