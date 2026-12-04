# Skip the dependency install in provision-worktree.sh when pnpm is not on PATH

- Branch: `APP-3300-runs-fail-setup-with-saved-workspace-commit-could-not-be-restored-22-in-24h-and-strand-issues-in-blocked` ([#287](https://github.com/applyinnovations/paperclip/pull/287))
- Upstream status: Not yet offered; generic, a candidate for upstream
- Disposition: drop when APP-3308 stops the control plane running host provisioning for non-local environments

Reopening an archived execution workspace rebuilds it on the Paperclip server pod and runs the project's provision command `bash ./scripts/provision-worktree.sh` there. The server image has no pnpm, so the script exited with `pnpm: command not found`, the rebuild failed, and the run's setup reported "The saved workspace commit could not be restored" (22 times in 24 h on 4 Dec 2026). Now the script logs that pnpm is unavailable, skips the install and leaves the dependency fingerprint unwritten, so the run's own provisioning where the agent executes still installs. Covered by `scripts/__tests__/provision-worktree-self-heal.test.mjs`.
