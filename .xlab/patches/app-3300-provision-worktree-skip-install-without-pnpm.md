# Skip the dependency install in setup-paperclip-worktree.sh when pnpm is not on PATH

- Branch: `APP-3300-runs-fail-setup-with-saved-workspace-commit-could-not-be-restored-22-in-24h-and-strand-issues-in-blocked` ([#287](https://github.com/applyinnovations/paperclip/pull/287))
- Upstream status: Not yet offered; generic, a candidate for upstream
- Disposition: keep-minimal

Why `keep-minimal`: the guard must sit inside `scripts/setup-paperclip-worktree.sh` (renamed from `scripts/provision-worktree.sh` in upstream #20269), after the script has set up the worktree and decided an install is needed, and before it runs `pnpm install`. The script has no hook at that point, and callers invoke it directly (`scripts/provision-worktree-runtime.sh` or an explicit `provisionCommand`), so there is no fork seam to move it to. A wrapper under `.xlab/` that skipped the whole script when pnpm is missing would also skip the worktree setup that works without pnpm; a wrapper that skipped only the install would have to copy the script. The change is one guarded `exit 0` (12 lines with its comment) and one test added to the script's existing test file.

Removal: this is a temporary stopgap. Drop it when APP-3308 is deployed to production, which makes the reopen rebuild skip host provisioning for non-local environments the way heartbeat preparation does, so the server pod no longer runs this script. Delete this file in the same PR that removes the guard and its test.

Reopening an archived execution workspace rebuilds it on the Paperclip server pod and ran the project's provision command there. The server image has no pnpm, so the script exited with `pnpm: command not found`, the rebuild failed, and the run's setup reported "The saved workspace commit could not be restored" (22 times in 24 h on 4 Dec 2026). Now the script logs that pnpm is unavailable, skips the install and leaves the dependency fingerprint unwritten, so the run's own provisioning where the agent executes still installs. Covered by `scripts/__tests__/provision-worktree-self-heal.test.mjs`.
