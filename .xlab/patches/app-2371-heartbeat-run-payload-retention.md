# Slim finished heartbeat runs' payload columns after a retention window

- Branch: `APP-2371-paperclip-keeps-every-run-forever-heartbeat_runs-is-823-mb-85-kb-run-of-excerpt-context-snapshot-add-retention-` ([#242](https://github.com/applyinnovations/paperclip/pull/242))
- Upstream status: Not yet offered
- Disposition: upstream-pr

Upstream keeps every `heartbeat_runs` row whole forever: a 32 KB
`stdout_excerpt` (already in the run log store), the rendered wake/task
context in `context_snapshot` (tens of KB, growing with the issue thread)
and raw output copies in `result_json`, about 85 KB per run. On our
instance that made `heartbeat_runs` 823 MB of a 1.9 GB database and its
largest source of disk reads (APP-2371, APP-2251).

The change adds one background worker, `heartbeat-run-retention`, built on
the existing deadline-work coordinator, like provider trace retention. After
`PAPERCLIP_HEARTBEAT_RUN_RETENTION_DAYS` (default 7, `0` disables) it trims
the excerpts to their last 2 KB, drops `result_json.stdout`/`stderr`, and
reduces large `context_snapshot` values to their IDs and short fields. It
only touches a run once a newer run exists for its agent and issue, or the
issue is closed. It adds no schema or migration: candidates are found by
`pg_column_size`, and writes are guarded by `xmin`. Seams: two new files,
a queue topic, a config key, and a few appended wiring lines in
`server/src/index.ts`. It is generic and worth offering upstream. Details
are in `doc/DATABASE.md` "Heartbeat run payload retention".
