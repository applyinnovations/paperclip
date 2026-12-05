# Reopen restores files only; a rebuild failure names its step and is blamed on the saved commit only when restoring it failed

- Branch: `APP-3308-reopen-rebuild-runs-host-provisioning-on-the-control-plane-for-sandboxed-environments` ([#301](https://github.com/applyinnovations/paperclip/pull/301))
- Upstream status: Not yet offered; generic, to be offered upstream after merge
- Disposition: upstream-pr

When a run resumed an archived git workspace, `reopenClosedIsolatedExecutionWorkspaceForIssue` rebuilt it and ran the project's provision command in the server process, with `skipHostProvision` set only for low-trust review and copy-only policy. It never checked the run's environment driver, so a run bound for a sandbox, SSH host or plugin environment ran repository scripts on the control plane. On xlab the server image has no pnpm, so every such reopen failed (`step=workspace_rebuild kind=unknown`, `pnpm: command not found`, 3–4 Dec 2026, APP-3300). The rebuild then reported any failure on a workspace with a git-cache recipe as "The saved workspace commit could not be restored. Check repository access and retry.", and `selectHeartbeatEnvironment` dropped the diagnostic, so the run's setup error pointed at repository access.

- The reopen rebuild never runs host provisioning (`skipHostProvision: true`). Every reopen is consumed by a run, whose preparation reuses the workspace through `ensurePersistedExecutionWorkspaceAvailable` with the run's own `skipHostProvision` (environment driver, low-trust and copy-only policy) and provisions an existing worktree where the run executes. Repository-script containment therefore no longer depends on reopen repeating the run's environment resolution.
- `workspaceReopenFailureMessage` returns the git-restore message only when the failure is a `GitCacheRestorationFailure` or its diagnostic step is a git-cache restoration step (`isGitCacheRestorationStep`), and the workspace has a recipe. Every other rebuild failure gets "Failed to rebuild the execution workspace".
- `selectHeartbeatEnvironment` throws `ExecutionWorkspaceReopenFailure`, which carries the diagnostic and appends `(step: …, kind: …)` to the message, so the run's setup error says where the rebuild stopped.

No schema change.

## Where it lives

- Inline in `server/src/services/execution-workspaces.ts` (`reopenClosedIsolatedExecutionWorkspaceForIssue`): the `skipHostProvision` argument of the rebuild and the three failure messages. `workspaceReopenFailureMessage` is a new export in the same file.
- `server/src/services/git-workspace-restoration.ts`: the `GitCacheRestorationStep` union is derived from the exported `GIT_CACHE_RESTORATION_STEPS` list, and `isGitCacheRestorationStep` is added.
- `server/src/services/heartbeat/environment-selection.ts`: `ExecutionWorkspaceReopenFailure` and its one `throw`.
- Tests: `execution-workspace-reopen.test.ts` (the host-provision containment cases now expect no provisioning for every policy; the private-source case checks a configured provision command does not run), `git-workspace-expiration.test.ts` (provisioning runs on the consuming run's restore, after the saved contents are back; an interrupted reopen keeps restored edits), `git-workspace-restoration-diagnostic.test.ts` and `heartbeat/environment-selection.test.ts`.

## Lifecycle

This is a generic bug fix in upstream's reopen path and nothing in it is xlab-specific: any install whose server lacks the project toolchain, or whose runs execute elsewhere, hits it. Offer it upstream as one PR after merge and link it here. Drop this record (`drop-on-upstream`) when upstream stops provisioning on reopen, or resolves the run's environment there, and reports rebuild failures by step.

The provision-script stopgap from APP-3300 ([#287](https://github.com/applyinnovations/paperclip/pull/287)) is not part of this patch and is not needed once it ships.
