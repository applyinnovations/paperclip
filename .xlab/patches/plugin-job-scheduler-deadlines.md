# Plugin job scheduler keeps ticking when a DB or worker wait never settles; scheduler metrics on `/metrics` (`paperclip_plugin_job_scheduler_*`, `paperclip_plugin_job_last_*_timestamp_seconds`)

- Branch: `APP-1743-plugin-job-scheduler-silently-stops-running-the-github-plugin-reconcile-job-1h-after-each-server-restart` ([#207](https://github.com/applyinnovations/paperclip/pull/207))
- Upstream status: Not yet offered; generic, upstream candidate

Scheduled plugin jobs (the GitHub plugin's `reconcile`) stopped about 1 h after each restart with nothing logged: a tick's `refresh()`, or a dispatch, run-start or completion write that never settled, kept the single tick promise or the job's `activeJobs` slot forever. Each tick and each of those writes now has a client-side deadline; a timed-out completion write is retried without re-running the plugin. The metrics let alerting watch the scheduler itself
