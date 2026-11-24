# Worktree setup self-heals stale worktree state; setup-failure and worktree-removal logs name the issue

- Branch: `APP-145-paperclip-back-off-blocker-stall-wakes-after-setup-failures-log-issueid-find-why-worktrees-lose-git-app-138` ([#81](https://github.com/applyinnovations/paperclip/pull/81))
- Upstream status: Not yet offered; generic, upstream candidate (branch `fix/worktree-setup-self-heal` pushed for an upstream PR)
- Disposition: upstream-pr — nothing in it is fork-specific; the self-heal logic lives in a new file (`git-worktree-self-heal.ts`) called once from worktree setup, and the remaining upstream edits are log fields

A worktree directory emptied or deleted while git still registered it failed setup with `setup_failed` on every run, forever (APP-110, APP-113, APP-120, APP-124, APP-125, APP-126 on 2026-11-23). Before `git worktree add`, setup now removes an empty target directory (`rmdir`), moves a non-empty one without `.git` to `.paperclip/stale-worktrees/`, and runs `git worktree prune`; a directory with a `.git` still fails loudly. `heartbeat execution setup failed` now logs `issueId` and the workspace validation `reasonCode`, and each worktree removal path logs an info line, so the next deletion names its cause. No schema change
