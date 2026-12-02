# Bounded run drain on SIGTERM (`PAPERCLIP_SHUTDOWN_RUN_DRAIN_TIMEOUT_SEC`)

- Branch: `APP-2258-bounded-run-drain-on-sigterm-let-in-flight-runs-finish-before-a-rollout-interrupts-them`
- Upstream status: Not yet offered; generic, upstream candidate (to offer once it has run in production)
- Disposition: upstream-pr

On SIGTERM the ordered shutdown interrupted every in-flight legacy run straight away (`server_shutdown_interrupted` plus a retry), so each rollout threw away all running work: on 2026-12-02, 82 runs and 15.6 run-hours across 6 rollouts (APP-2252). With the setting on, the server first closes run admission (queued and new wakeups stay queued in the database for the next server) and waits, for at most that many seconds, for the runs this process is executing to finish on their own. Everything a running run needs stays up during the wait: the HTTP listener, `/api/health` (still `ok`, so a serving-but-terminating endpoint keeps receiving Service traffic), the delivery workers, the database and Stop. Runs that finish in the window finalise normally, with one log line each (`run finished during shutdown run drain`) and a summary (`shutdown run drain wait complete`: `finishedDuringDrain`, `stillRunningAtDeadline`, `durationMs`). At the deadline the unchanged shutdown continues, and the graceful drain interrupts what is left, exactly as before. Native `paperclip_runner` runs are not waited for, because the drain suspends them for adoption without losing work.

**Off by default.** Unset or `0` keeps today's shutdown. The pod's `terminationGracePeriodSeconds` must cover the timeout plus the rest of the shutdown (about 2 minutes). We set both in `applyinnovations/deployments`.

**Where it lives.** `server/src/services/heartbeat/shutdown-run-wait.ts` (env parsing, the wait and its DB read), tested in `shutdown-run-wait.test.ts`. Inline lines:

- `server/src/index.ts` (1 import, a 4-line nullable hook, 1 assignment, and a 10-line block at the top of `performShutdown`). The wait has to run before the WebSocket close, the `draining` phase and `closeHttpListenerForShutdown`, and those happen only there.
- `server/src/services/heartbeat.ts` (1 import, 5 lines on the service's returned object). The wait reads the module-level `activeRunExecutions` / `activeRunExecutionPromises` sets, which are not exported.
- `server/src/__tests__/heartbeat-process-recovery.test.ts` (1 import, 1 appended test that uses the file's adapter mock and fixtures): the real path where runs finish as succeeded and failed, admission stays closed, and the run still going at the deadline is interrupted with a retry.
