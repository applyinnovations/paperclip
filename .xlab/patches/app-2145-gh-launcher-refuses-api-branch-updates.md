# gh launcher refuses GitHub API branch updates with a git push hint

- Branch: `APP-2145-build-gh-launcher-refuses-api-branch-updates-update-branch-merges-git-refs-contents-graphql-with-a-git-push-hin` ([#241](https://github.com/applyinnovations/paperclip/pull/241))
- Upstream status: Not offered; depends on the fork's push-attempt attribution and `approval` gate
- Disposition: keep-minimal

Branch writes through GitHub's API (`gh pr update-branch`, `gh repo sync`, `gh api` writes to `pulls/{n}/update-branch`, `merges`, `merge-upstream`, `git/refs` for `refs/heads/*`, `contents/{path}`, and GraphQL mutation operations that call the branch mutations; names in strings, comments, aliases, variables and queries do not count) never report a push attempt, so the `approval` gate records them unattributed and fails closed on that branch for good. When connected, the `gh` launcher now refuses them before spawning `gh`, exit 1, with a hint to use `git fetch`/`merge`/`push`. Branch cleanup (`DELETE git/refs/heads/*`), tag refs, `gh pr merge`, commit comments and reads still pass. Known gaps (the gate still fails closed): stdin bodies (`--input -`, `-F key=@-`) are not inspected and `gh` aliases are not resolved. Lives in `packages/adapter-utils/src/github-launcher.ts` next to the existing `gh repo create|fork` steering; drop it if the gate ever attributes API branch updates.
