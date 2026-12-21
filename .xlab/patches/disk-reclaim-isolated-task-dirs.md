# Reclaim terminal isolated task directories on archive and under disk pressure

- Branch: `fix/disk-reclaim-isolated-task-dirs` ([#341](https://github.com/applyinnovations/paperclip/pull/341)); `fix/disk-reclaim-superseded-attempts-and-backups`
- Upstream status: Not yet offered; eligible for upstream PR once merged
- Disposition: upstream-pr — generic disk-pressure reclamation on upstream's isolated-workspace retention module (#17472): terminal task directories, superseded attempts and closed-issue harness backups; offer as one upstream PR
- Review-by: 2027-03-14

Adds `sweepIsolatedTaskDirectoriesUnderPressure()` (wired into `reclaimUnderPressure` in `server/src/index.ts` with keyset pagination) so settled `done`/`cancelled` `/isolated-workspaces/<companyId>/<issueId>` directories are reclaimed under disk pressure with ENOSPC-safe removal, and adds `cleanupArchivedIsolatedTaskDirectory()` invoked from `PATCH /api/execution-workspaces/:id` (`status: "archived"`) so explicitly archiving an isolated task directory removes it safely once its issue tree is terminal with zero live consumers (while keeping `retainedByDesign` intact for operator-owned `local_fs` paths).

Modified files: `server/src/index.ts`, `server/src/routes/execution-workspaces.ts`, `server/src/services/git-workspace-expiration.ts`, `server/src/services/isolated-task-directory-retention.ts`, `server/src/__tests__/execution-workspaces-routes.test.ts`, `server/src/__tests__/isolated-task-directory-retention.test.ts`, `server/src/__tests__/worktree-disk-watermark.test.ts`.

## Folded follow-up records

These records extended this change's own carried code and could not ship or drop without it, so they are one logical carried change (APP-6890). Their text is kept as it was; their branches and PRs are on the `Branch:` line above.

### Reclaim superseded isolated workspace attempts and closed-issue harness backups under disk pressure

Folded from `disk-reclaim-superseded-attempts-and-backups.md` (APP-6890). Former upstream status: Not yet offered; eligible for upstream PR once merged Former disposition: `upstream-pr`.

Fixes two disk-pressure reclamation gaps that allowed full-clone attempt directories and closed-issue failover backups to fill the instance volume even while pressure sweeps ran:

1. Extends `sweepIsolatedWorkspaceAttempts()` with keyset cursor pagination (`after` / `next` / `maxScanned`) and safe reclamation of (a) terminal-issue attempt directories whose `execution_workspaces` rows were left `active` (archiving those rows and unbinding closed issues atomically) and (b) superseded attempt directories on open issues that are no longer bound or selected by any issue and have zero attempt-scoped live runs, leases, finalizations, operations, or runtime services.
2. Adds an optional `closedForMs` retention override to `nativeHarnessBackupExpirationService.tick()` and wires closed-issue harness backup expiration into `reclaimVolumeUnderPressure()` so settled failover backups of closed issues are reclaimed under disk pressure instead of waiting the default multi-day retention window.

Modified files: `server/src/index.ts`, `server/src/services/isolated-task-directory-retention.ts`, `server/src/services/native-runtime/native-harness-backup-expiration.ts`, `server/src/__tests__/isolated-task-directory-retention.test.ts`.
