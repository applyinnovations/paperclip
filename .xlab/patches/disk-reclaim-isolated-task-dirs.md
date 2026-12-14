# Reclaim terminal isolated task directories on archive and under disk pressure

- Branch: `fix/disk-reclaim-isolated-task-dirs` ([#341](https://github.com/applyinnovations/paperclip/pull/341))
- Upstream status: Not yet offered; eligible for upstream PR once merged
- Disposition: upstream-pr — generic disk-safety improvement for any self-hosted instance

Adds `sweepIsolatedTaskDirectoriesUnderPressure()` (wired into `reclaimUnderPressure` in `server/src/index.ts` with keyset pagination) so settled `done`/`cancelled` `/isolated-workspaces/<companyId>/<issueId>` directories are reclaimed under disk pressure with ENOSPC-safe removal, and adds `cleanupArchivedIsolatedTaskDirectory()` invoked from `PATCH /api/execution-workspaces/:id` (`status: "archived"`) so explicitly archiving an isolated task directory removes it safely once its issue tree is terminal with zero live consumers (while keeping `retainedByDesign` intact for operator-owned `local_fs` paths).

Modified files: `server/src/index.ts`, `server/src/routes/execution-workspaces.ts`, `server/src/services/git-workspace-expiration.ts`, `server/src/services/isolated-task-directory-retention.ts`, `server/src/__tests__/execution-workspaces-routes.test.ts`, `server/src/__tests__/isolated-task-directory-retention.test.ts`, `server/src/__tests__/worktree-disk-watermark.test.ts`.
