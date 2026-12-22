# Workspace source locks: bounded waiters and holders, quarantine after a lost lease

- Branch: `APP-1500-fix-paperclip-workspace-finalization-lock-postgres-connection-leak-and-unbounded-advisory-lock-waiter-fan-out` ([#191](https://github.com/applyinnovations/paperclip/pull/191)) · [APP-7061 PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-7061-build-workspace-source-in-process-gate-held-for-hours-with-no-db-lock-behind-it-strands-every-run-on-the-paperc) · [APP-4698 PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-4698-resolve-paperclip-191-merge-conflicts-and-restore-final-head-approval) · [APP-7812 PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-7812-build-allow-single-replica-writer-lease-to-recover-cross-boot-workspace-source-holds-after-pod-replacement-pape) · [APP-8305 PR](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+head%3AAPP-8305-build-recover-unreadable-workspace-source-holds-under-paperclip_single_replica-and-expose-persistent-quarantine)
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

Under about 50 concurrent runs, `withWorkspaceSourceLocks` used up the `paperclip` role's 40 connections. 17 holders sat `idle in transaction` on `pg_advisory_xact_lock` for up to 2h46m, and 16 waiters each kept a dedicated connection (APP-1496, APP-1500).

- APP-7061 applies the original wait deadline through checkout, transaction start, durable hold claims and session setup. An expired acquisition cannot start work. A detached nested waiter cannot claim a gate after its owner finishes. Lost leases keep their gates until work stops.
- Gate claim and release logs identify the key, holder and caller. Each live gate warns every five minutes with the current stage and queue depth.
- Waiters in one process queue on an in-process gate and hold no connection.
- Blocking waits have a deadline (`PAPERCLIP_WORKSPACE_SOURCE_LOCK_WAIT_MS`, `lock_timeout`) and fail with `workspace_source_busy`. They fail with `WorkspaceSourceReentrant` when the key belongs to the caller's own scope.
- A holder fails at `PAPERCLIP_WORKSPACE_SOURCE_LOCK_MAX_HOLD_MS`, or when a probe finds its session gone. Its session has local `idle_in_transaction_session_timeout` and `statement_timeout` values. On failure its work is aborted and its connection closed.
- Each holder writes a hold record under the instance root (`workspace-source-holds/`) and removes it only once its work has stopped. A successor that finds a record whose holder is not proven stopped (same process: its work still runs; another process: the owner-proof rules) refuses the source with `workspace_source_quarantined`. No time limit lifts this.
- APP-4698 excludes controller lease state from filesystem hold takeover. A database fence cannot stop a pending write. Across PID spaces, the source stays quarantined until the writer releases its hold or independent evidence proves it stopped.
- APP-7812 lets a replacement in an opt-in single-replica deployment reclaim a different boot’s hold after verifying its exclusive session lock. The record must have an older positive epoch or predate epoch stamping. Same-boot holders still use local work tracking.
- APP-8305 tracks keys until local work stops, even if the hold becomes unreadable. Only a verified single-replica writer can replace such a file when no other local holder owns the key.
- Each sweep counts a quarantined key once per database client. At three observations the server logs `workspace_source.quarantine_persistent` once and exposes the count as `paperclip_workspace_source_quarantine_persistent{key,reason}`. A successful claim clears both the count and the log suppression. Counts are local to the process.
- Dedicated connections name their subsystem in `application_name`.

No schema migration.

Checkpoint `1aadbd1962a8`: `workspace-source-lock.ts` keeps the fork's bounded gate rewrite whole. Upstream #25826's change, which takes the lock and reads the setting in one round trip, is not carried because the rewrite replaces that code path. `execution-workspace-lifecycle-lock.ts` does take upstream's single round trip, using the try-lock form during sweeps.
