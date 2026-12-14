# Sandbox `claude_local` runs end when Claude is idle after its final result

- Branch: `APP-1422-claude_local-end-the-run-when-claude-sits-idle-after-its-final-turn-200-slot-min-day-held-by-background-waits` ([#183](https://github.com/applyinnovations/paperclip/pull/183))
- Upstream status: Not yet offered; generic, upstream candidate (to offer once it has run in production)
- Disposition: keep-minimal

`claude --print` stays open while a `run_in_background` task or `ScheduleWakeup` is pending, so finished sandbox runs held their slot until the pod shut down (about 200 slot-min/day on 2026-11-30). After the `result` event, a sandbox run with no output for the idle window gets SIGTERM, then SIGKILL after `graceSec`, sent to the CLI and to every process that carries the run's marker env. It is recorded as a success with stop reason `idle_after_result`. The escalation continues after the CLI exits and must confirm no marked process is left before the run settles and the workspace is restored; an unconfirmed cleanup fails the run with `idle_after_result_cleanup_failed`. Local runs already stop after the result through `terminalResultCleanup`.

**Off by default.** The window is the agent's `idleAfterResultSec` adapter config, else the server env `PAPERCLIP_IDLE_AFTER_RESULT_SEC`, else 0 (disabled). We turn it on with `PAPERCLIP_IDLE_AFTER_RESULT_SEC=300` in `applyinnovations/deployments`.

**Where it lives.** The behaviour is in new files: `packages/adapter-utils/src/sandbox-idle-after-result.ts` (the monitor, the config/env resolution, the result fields) and `sandbox-run-process-control.ts` (the pid/marker wrapper and the in-sandbox signal and count scripts), tested in `sandbox-idle-after-result.test.ts`, `claude-local/src/server/execute.idle-after-result.test.ts` and `server/src/services/heartbeat-stop-metadata.idle-after-result.test.ts`. No upstream test file is edited.

**Why the remaining inline lines can't move out.** Each is a call or field the new modules need from code that has no extension point:

- `execution-target.ts` (5 lines: one import, create the monitor, start the tail with its sink, `.then(settle)` on the runner result, `abort()` on the error path). The stop has to see the live log stream and finish its cleanup before the run settles and the workspace is restored, and both happen only inside `runAdapterExecutionTargetProcess`.
- `sandbox-run-log-stream.ts` (5 lines: one import, an optional `processControl` field, its construction, the invocation from `wrapInvocation`, returning it). The marker env and pid file must be set on the command the tail wraps, and the signal/count execs share the tail's runner, shell and degraded state.
- `server-utils.ts` (2 optional fields): `RunProcessResult.idleAfterResult` and `TerminalResultCleanupOptions.idleAfterResultMs` carry the setting in and the evidence out through upstream's shared types.
- `claude-local/src/server/execute.ts` (1 import, 1 option line, 2 result-field spreads, 2 changed lines): passes the window and turns the evidence into the run's success or failure.
- `server/src/services/heartbeat-stop-metadata.ts` (one union member, one 4-line local and one changed line): the server otherwise overwrites the adapter's stop reason with `completed`.
- `ui/src/components/IssueRunLedger.tsx` (1 line): the ledger has no fallback label for unknown stop reasons.
- `skills/paperclip/SKILL.md` (1 sentence): the shared agent rule not to wait for CI or long jobs inside a run.

Also: the moved sandbox tests take `bash` from `PATH`, so they run in the Nix CI shell.
