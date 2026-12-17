# Sandbox `claude_local` runs end when Claude is idle after its final result

- Branch: `APP-1422-claude_local-end-the-run-when-claude-sits-idle-after-its-final-turn-200-slot-min-day-held-by-background-waits` ([#183](https://github.com/applyinnovations/paperclip/pull/183))
- Upstream status: Not yet offered; generic, upstream candidate (to offer once it has run in production)
- Disposition: keep-minimal

`claude --print` stays open while a `run_in_background` task or `ScheduleWakeup` is pending, so finished sandbox runs held their slot until the pod shut down (about 200 slot-min/day on 2026-11-30). After the `result` event, silence for the idle window triggers SIGTERM and then SIGKILL after `graceSec` if needed. The monitor settles before workspace restore, even if the CLI exits first. Linux scans process environments for a per-run marker. Without `/proc`, the signal script snapshots PID and parent PID pairs with `ps` and targets the CLI tree. Detached children cannot be audited this way. Environment output from `ps` can omit other processes' markers on macOS, so it cannot prove cleanup.

APP-6707 keeps the terminal Claude result independent of the cleanup verdict. Confirmed success keeps `idle_after_result`. A successful result with unconfirmed cleanup keeps its session and outputs with `idle_after_result_cleanup_unconfirmed`. Missing or failed results, refusals and blocked prompts cannot earn that success. The cleanup failure code `idle_after_result_cleanup_failed` stops continuation retries. Local runs continue to use `terminalResultCleanup`.

Unconfirmed cleanup prevents warm reuse. Lease release requests `stop_and_retain` unless removal was already required. The run warning records the reason and survivor count. A compact system notice checks for a stop receipt after release and counts failures in this run and up to nine previous runs on the issue by the same agent. A missing receipt leaves the stop explicitly unconfirmed.

**Off by default.** The window is the agent's `idleAfterResultSec` adapter config, else the server env `PAPERCLIP_IDLE_AFTER_RESULT_SEC`, else 0 (disabled). We turn it on with `PAPERCLIP_IDLE_AFTER_RESULT_SEC=300` in `applyinnovations/deployments`.

**Where it lives.** The behaviour is in new files: `packages/adapter-utils/src/sandbox-idle-after-result.ts` (the monitor, the config/env resolution, the result fields) and `sandbox-run-process-control.ts` (the pid/marker wrapper and the in-sandbox signal and count scripts), tested in `sandbox-idle-after-result.test.ts`, `claude-local/src/server/execute.idle-after-result.test.ts` and `server/src/services/heartbeat-stop-metadata.idle-after-result.test.ts`. The new `server/src/services/heartbeat/idle-after-result-cleanup-notice.ts` owns the warning, receipt check, bounded history and owner guidance. Its sibling test covers notices, disposition and recovery. The existing `run-state.test.ts` checks that the small cleanup projection retains the veto even on oversized results.

**Why the remaining inline lines can't move out.** Each is a call or field the new modules need from code that has no extension point:

- `execution-target.ts` (5 lines: one import, create the monitor, start the tail with its sink, `.then(settle)` on the runner result, `abort()` on the error path). The stop has to see the live log stream and finish its cleanup before the run settles and the workspace is restored, and both happen only inside `runAdapterExecutionTargetProcess`.
- `sandbox-run-log-stream.ts` (5 lines: one import, an optional `processControl` field, its construction, the invocation from `wrapInvocation`, returning it). The marker env and pid file must be set on the command the tail wraps, and the signal/count execs share the tail's runner, shell and degraded state.
- `server-utils.ts` (2 optional fields): `RunProcessResult.idleAfterResult` and `TerminalResultCleanupOptions.idleAfterResultMs` carry the setting in and the evidence out through upstream's shared types.
- `claude-local/src/server/execute.ts` passes the window, applies the parsed terminal verdict to cleanup evidence and avoids replaying a completed attempt through session repair.
- `heartbeat/run-completion.ts` records the warning after response selection. `heartbeat.ts` hands the result to lease policy and invokes the delayed notice after teardown. `heartbeat/run-control.ts` applies the same policy to recovered releases using the bounded projection in `heartbeat/run-state.ts`.
- `recovery/service.ts` includes the cleanup error in the non-retryable set.
- `server/src/services/heartbeat-stop-metadata.ts` (stop reason union and merge): the server otherwise overwrites the adapter's stop reason with `completed`.
- `ui/src/components/IssueRunLedger.tsx` (two labels): the ledger has no fallback label for unknown stop reasons.
- `skills/paperclip/SKILL.md` (1 sentence): the shared agent rule not to wait for CI or long jobs inside a run.

Also: the moved sandbox tests take `bash` from `PATH`, so they run in the Nix CI shell.
