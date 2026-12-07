# Reopen restores files only; a rebuild failure names its step and is blamed on the saved commit only when restoring it failed

- Branch: `APP-3308-reopen-rebuild-runs-host-provisioning-on-the-control-plane-for-sandboxed-environments` ([#301](https://github.com/applyinnovations/paperclip/pull/301))
- Upstream status: Not yet offered; generic, to be offered upstream after merge
- Disposition: keep-minimal

When a run resumed an archived git workspace, `reopenClosedIsolatedExecutionWorkspaceForIssue` rebuilt it and ran the project's provision command in the server process, with `skipHostProvision` set only for low-trust review and copy-only policy. It never checked the run's environment driver, so a run bound for a sandbox, SSH host or plugin environment ran repository scripts on the control plane. On xlab the server image has no pnpm, so every such reopen failed (`step=workspace_rebuild kind=unknown`, `pnpm: command not found`, 3–4 Dec 2026, APP-3300). The rebuild then reported any failure on a workspace with a git-cache recipe as "The saved workspace commit could not be restored. Check repository access and retry.", and `selectHeartbeatEnvironment` dropped the diagnostic, so the run's setup error pointed at repository access.

- The reopen rebuild never runs host provisioning (`skipHostProvision: true`). Every reopen is consumed by a run, whose preparation reuses the workspace through `ensurePersistedExecutionWorkspaceAvailable` with the run's own `skipHostProvision` (environment driver, low-trust and copy-only policy) and provisions an existing worktree where the run executes. Repository-script containment therefore no longer depends on reopen repeating the run's environment resolution.
- `workspaceReopenFailureMessage` returns the git-restore message only when the failure is a `GitCacheRestorationFailure` or its diagnostic step is a git-cache restoration step (`isGitCacheRestorationStep`), and the workspace has a recipe. Every other rebuild failure gets "Failed to rebuild the execution workspace".
- `selectHeartbeatEnvironment` throws `ExecutionWorkspaceReopenFailure`, which carries the diagnostic and appends `(step: …, kind: …)` to the message, so the run's setup error says where the rebuild stopped.

No schema change.

## Where it lives

The logic is in a new file, `server/src/services/workspace-reopen-failure.ts`: `WORKSPACE_REBUILD_FAILED_MESSAGE`, `isGitCacheRestorationStep` (a `Record` keyed by upstream's `GitCacheRestorationStep` union, so typecheck fails if upstream adds a step), `workspaceReopenFailureMessage` and `ExecutionWorkspaceReopenFailure`. Its unit tests are in the new `server/src/__tests__/workspace-reopen-failure.test.ts`. `git-workspace-restoration.ts` and `git-workspace-restoration-diagnostic.test.ts` are not changed.

## Why the remaining inline lines can't move out

`Disposition: keep-minimal` because the fix changes values inside upstream's reopen and run-selection functions, and upstream tests assert the old behaviour. Neither has an extension point. Each remaining line:

- `server/src/services/execution-workspaces.ts` (`reopenClosedIsolatedExecutionWorkspaceForIssue`, 1 import, 1 comment and 7 changed lines):
  - `skipHostProvision: true` (was `trust.kind === "low_trust_review" || copyOnlyProvisioning`). This is the bug fix. The value is an argument of the rebuild call in the middle of the function, and no hook or option sets it from outside.
  - Three `message:` expressions now call `workspaceReopenFailureMessage` or use `WORKSPACE_REBUILD_FAILED_MESSAGE`. Each sits in a `return` inside the function's closures, where the old inline ternary chose the git-restore message for every failure.
  - `let rebuildCause` and its assignment in the existing `catch`. The message function needs the original error, and the `catch` keeps only its text.
- `server/src/services/heartbeat/environment-selection.ts` (1 import, 1 changed line): `throw new ExecutionWorkspaceReopenFailure(reopened.message, reopened.diagnostic ?? null)` replaces `throw new Error(reopened.message)`. The throw is inside `selectHeartbeatEnvironment`; that is the only place the diagnostic is available before upstream code turns the error into the run's setup error.
- Existing upstream tests. These assert the old behaviour, so they fail unless they change. A new file can't replace them:
  - `execution-workspace-reopen.test.ts`: the host-provision containment matrix asserted that a trusted task's provision command runs on reopen. It now asserts that it never runs. The private-source case asserted that a failed or slow provision command fails or delays the reopen; that can't happen when reopen does not provision, so the case now checks that a configured, failing provision command does not run.
  - `git-workspace-expiration.test.ts`: "restores before provision" asserted that reopen ran the command. It now asserts that reopen does not, and that the consuming run's `ensurePersistedExecutionWorkspaceAvailable` runs it after the saved contents are back. The retry case used a failing provision command to interrupt the reopen. It now interrupts the reopen transaction instead, which keeps the "restored edits survive a retry" assertion.
  - `heartbeat/environment-selection.test.ts` (1 import, 1 appended `it`): the integration check that the run's setup error carries step and kind. It needs the file's private `expired()` fixture and embedded-Postgres setup, which are not exported.

## Lifecycle

This is a generic bug fix in upstream's reopen path and nothing in it is xlab-specific: any install whose server lacks the project toolchain, or whose runs execute elsewhere, hits it. We still plan to offer it upstream as one PR after merge and link it here. Until upstream takes it, we carry it as `keep-minimal`. Drop this record (`drop-on-upstream`) when upstream stops provisioning on reopen, or resolves the run's environment there, and reports rebuild failures by step.

The provision-script stopgap from APP-3300 ([#287](https://github.com/applyinnovations/paperclip/pull/287)) is not part of this patch and is not needed once it ships.

## Checkpoint `f91e05406d0c` (APP-1766)

Upstream pruned `server/src/services/heartbeat/environment-selection.test.ts` (#22831), so the checkpoint keeps upstream's deletion and the appended `it` is gone with it. The integration check now lives in the fork-owned `server/src/services/heartbeat/environment-selection-reopen-failure.test.ts`. It uses its own small fixture: a closed `issue_terminal` workspace from the same issue, which takes the same reopen path as the git-cache-expired workspace the old `expired()` fixture built. `execution-workspaces.ts`, `environment-selection.ts` and the other two upstream test files merged cleanly onto the checkpoint.
