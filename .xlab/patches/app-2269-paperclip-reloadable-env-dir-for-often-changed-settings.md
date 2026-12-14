# Often-changed settings from a watched directory (`PAPERCLIP_RELOADABLE_ENV_DIR`), applied without a restart

- Branch: `APP-2269-build-paperclip_reloadable_env_dir-for-often-changed-settings-app-279-build-1` ([#249](https://github.com/applyinnovations/paperclip/pull/249))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

Every `paperclip.env` change rolled the server even when only a setting changed (11 and 15 interrupted runs for the two retention and idle-timeout changes on 2026-12-02). The server now reads an allowlist of settings from a directory of `KEY` files (a ConfigMap mounted as a directory with no `subPath`) into `process.env` at startup, watches it (`..data` swap, debounced, read through `..data` so one reload sees one version), and applies a change live: the execution-policy keys (`PAPERCLIP_K8S_*`, `PAPERCLIP_EXECUTION_ALLOWED_SANDBOX_PROVIDERS`) re-run the execution-policy bootstrap; the workspace retention and expiration keys are read by the terminal-workspace reaper at the start of each sweep, which also resets its in-memory schedule as a restart would; `PAPERCLIP_IDLE_AFTER_RESULT_SEC` and `PAPERCLIP_HIDDEN_SETTINGS` were already read per use. A key off the allowlist, or also set in the environment, rejects the directory: startup refuses, a later change keeps the last good values; a value the execution-policy parser rejects is not applied. A consumer that fails to apply an accepted change (the database unreachable) keeps it pending: the reload runs as delivery work on the shared coordinator (`DELIVERY_QUEUES.reloadableEnv`), which retries it every 30 s until it applies, with no work scheduled while nothing is pending. Each change is recorded as an `instance.reloadable_env.applied` activity with the old and new values only once applied. Follows the watcher rules of `app-262-build-paperclip-plugin-config-file-plugin-config-from-a-file-read-only-when-managed.md`. Off when unset.

## Where it lives

- Seam (new files): `server/src/services/reloadable-env.ts` (directory read, watch, desired versus applied state, retry), `server/src/services/reloadable-env-settings.ts` (the allowlist, the consumers, the activity record, and the three startup functions `loadReloadableEnvAtStartup`, `registerWorkspaceRetentionReload` and `startReloadableEnv`), `server/src/workspace-retention-config.ts` (the retention parser and the live readers `currentWorkspaceRetentionSettings`, `currentGitRestorePointRetentionDays`, `currentWatermarkRestorePoints`). Tests are new files too: `reloadable-env.test.ts`, `reloadable-env-execution-policy.test.ts` (a real environment row, including a failed write retried) and `execution-workspaces-live-retention.test.ts`. No upstream test file is changed.
- Inline, `server/src/index.ts`: two appended imports; one call each for `loadReloadableEnvAtStartup`, `registerWorkspaceRetentionReload` and `startReloadableEnv`; the reaper's retention options, the restore-point retention period and the watermark's `restorePoints` each replaced by one call to a live reader.
- Inline, `server/src/services/execution-workspaces.ts`: one appended import; the optional `currentRetentionSettings` option; `executionWorkspaceService` takes a copy of its options so they can be replaced; the cooldown becomes a `let`; `refreshRetentionSettings` (called once at the start of a sweep) replaces the settings and clears the sweep's deadlines and memos.
- Inline, `server/src/services/git-restore-point-ledger.ts`: `retentionDays` may be a function, read on each use.
- Inline, `server/src/config.ts`: the retention keys are parsed by `readWorkspaceRetentionConfig` instead of inline.
- Inline, `server/src/services/delivery-work-notifications.ts`: one appended `DELIVERY_QUEUES` entry.

## Why `keep-minimal`

Each inline remainder is a value an upstream function captured once at construction that must now be read per use, so the change has to be where it is captured:
- `index.ts` builds the reaper, the restore-point retention and the watermark with values from `loadConfig()`; only the call site can hand them a reader instead. Startup order (load before `loadConfig`, register once the reaper workers exist, start last) is likewise only expressible in `startServerWithDatabaseTeardown`, so each step is one call into the seam.
- The reaper's deadlines, cursors and memos are local variables of the `executionWorkspaceService` closure; no option, wrapper or new service instance can clear them without also dropping its unrelated in-memory state (compaction memos, inspection backoffs). Only code inside the closure can.
- `gitRestorePointRetentionService` computes `retentionMs` once from its options.
- `config.ts`: one parser, so the boot value and the live value of each retention key can never disagree.
- The coordinator only accepts queues listed in `DELIVERY_QUEUES`; reusing its retry lifecycle, as the sleep-aware background work rule requires, needs the one entry.

Drop the matching part (`drop-on-upstream`) if upstream makes these settings live or adds a runtime config source. It is generic: offer it upstream after merge, and switch to `upstream-pr` with the PR link once offered.

## Checkpoint `f91e05406d0c` (APP-1766)

Upstream now waits for the terminal-workspace worker in the background (`startupTimeline.background("terminal_workspaces", ...)`) instead of awaiting it. `registerWorkspaceRetentionReload` only registers a wake callback, so it follows that line without waiting for readiness. `startReloadableEnv` runs just before upstream's `markIdleStartup` (which may now wait on the idle-wake backup). `DELIVERY_QUEUES.reloadableEnv` is appended after upstream's new queues.
