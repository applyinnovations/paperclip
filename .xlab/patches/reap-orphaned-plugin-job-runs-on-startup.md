# Reap stale orphaned `plugin_job_runs` left behind by crashed or restarted server processes

- Branch: `fix/reap-orphaned-plugin-job-runs-on-startup`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic startup reaping

If the Paperclip server pod restarts or is killed while a scheduled plugin job is mid-execution, the `plugin_job_runs` row remained in `status = 'running'` permanently because `plugin-job-scheduler.ts` only cancelled runs on explicit `unregisterPlugin()`. Any unresolved row blocked all subsequent cron dispatches and manual triggers for that job indefinitely (observed live for 21+ hours on the GitHub plugin `reconcile` job). `createPluginJobScheduler` now reaps non-local `pending`/`queued`/`running` runs older than `staleRunTimeoutMs` (default `jobTimeoutMs + settlementTimeoutMs + 60_000`) transactionally (`FOR UPDATE`) during `refresh()` and `triggerJob()`, arms a bounded (`MAX_INT32_MS`) one-shot wake timer at `staleAt` when fresh unresolved foreign runs exist while preserving warm-standby SQL idleness and fresh-foreign-run non-replay invariants, and `pluginJobStore.createRun` stamps `createdAt` from the app clock alongside `startedAt`/`finishedAt`. No schema migration
