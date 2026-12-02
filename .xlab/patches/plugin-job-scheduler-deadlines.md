# Plugin job scheduler keeps ticking when a DB or worker wait never settles; scheduler metrics on `/metrics` (`paperclip_plugin_job_scheduler_*`, `paperclip_plugin_job_last_*_timestamp_seconds`)

- Branch: `APP-1743-plugin-job-scheduler-silently-stops-running-the-github-plugin-reconcile-job-1h-after-each-server-restart` ([#207](https://github.com/applyinnovations/paperclip/pull/207))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

Scheduled plugin jobs (the GitHub plugin's `reconcile`) stopped about 1 h after each restart with nothing logged: a tick's `refresh()`, or a dispatch, run-start or completion write that never settled, kept the single tick promise or the job's `activeJobs` slot forever. Each tick and each of those writes now has a client-side deadline; a timed-out completion write is retried without re-running the plugin. A refresh abandoned by its deadline is fenced by a tick generation, so a read that resolves late cannot move the stale-run timer, publish the next deadline or dispatch. `markRunning` only moves a `pending`/`queued` run to `running`, so a start write that lands after the run was settled cannot resurrect it. The metrics let alerting watch the scheduler itself.

## Where it lives

- Seam (new files): `server/src/services/plugin-job-scheduler-deadlines.ts` (the deadline helper, its error type and the started scheduler's diagnostics for `/metrics`) and `server/src/__tests__/plugin-job-scheduler-deadlines.test.ts` (all regression tests). Upstream's `plugin-scheduled-work.test.ts` is unchanged.
- Fork-owned: `server/src/process-metrics.ts` (see `app-195-process-metrics.md`) renders the series; `server/src/index.ts` passes them one line in the fork's process-metrics wiring.

## Why `keep-minimal`

The rest edits upstream code in place, because the defect is in where upstream's code waits:

- `plugin-job-scheduler.ts`: each deadline wraps one existing `await` in `execute`, `dispatch`, `settle` and `tick`; the generation fence is a check after each `await` in `refresh`, and `next` is computed locally and published once. The scheduler exposes no hook around these waits, so a plugin, adapter or env flag cannot reach them. `diagnostics()` gains the per-job timestamps the metrics need.
- `plugin-job-store.ts`: one `where` clause on `markRunning`.

Drop this record (`drop-on-upstream`) when upstream bounds these waits or offers an equivalent. It is generic: offer it upstream as a bug fix.
