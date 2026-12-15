# Routines: `coalesce_if_pending` debounce concurrency policy

- Branch: `APP-3944-routines-coalesce_if_pending-policy-so-webhook-bursts-debounce-into-one-pending-execution-issue`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

Adds a fourth routine `concurrencyPolicy` value, `coalesce_if_pending` (APP-3944, part of APP-3778), giving webhook- and event-driven stateless routines classic debounce semantics of at most one running execution issue plus one pending execution issue:

- Excludes the trigger `payload` and `createdByRunId` from `createRoutineDispatchFingerprint` when `concurrencyPolicy === "coalesce_if_pending"`, while keeping revision, env, assignee, workspace, title, and description so a brief change still opens a fresh issue.
- Coalesces incoming triggers into an open execution issue that has not started (bound/linked run is `queued` or `scheduled_retry`, or an orphaned `todo` issue with no live heartbeat run). When absorbing into an orphaned `todo` issue, enqueues an assignee wakeup so it runs.
- When the only open execution issue is already `running`, creates one pending follow-up issue; subsequent triggers coalesce into that pending issue while keeping every trigger payload on its `routine_runs` row for audit.
- Existing policies (`coalesce_if_active`, `skip_if_active`, `always_enqueue`) keep their exact behaviour.
- Adds `coalesce_if_pending` to `ROUTINE_CONCURRENCY_POLICIES`, the routine edit dialog concurrency policy picker (with one-line explanations), routine run-rules summary, and cron fire preview.

No schema migration.
