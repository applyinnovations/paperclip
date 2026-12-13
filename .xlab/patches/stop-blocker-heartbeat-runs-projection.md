# Project and filter `heartbeat_runs` in stop-blocker queries (APP-6364)

- Branch: `feat/astra-oom-runner`
- Upstream status: Not yet offered; generic upstream OOM bug fix, to be offered upstream after merge
- Disposition: upstream-pr

Lifecycle and placement: this is a generic upstream bug fix in Paperclip's agent stop-blocker queries (`server/src/services/heartbeat.ts` and `server/src/services/agent-execution-stop.ts`), with no deployment-specific coupling and no schema change.

Previously, both `agentInvocationStopBlocker` (`server/src/services/heartbeat.ts`) and `agentExecutionStopBlocker` (`server/src/services/agent-execution-stop.ts`) executed `db.select().from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds))`, loading every historical `heartbeat_runs` row for pausing agents including multi-megabyte TOAST columns (`result_json`, `context_snapshot`, `stdout_excerpt`, `stderr_excerpt`, `runner_profile_json`). With 4 concurrent lifecycle workers sweeping pausing agents on startup, this loaded gigabytes of uncompressed JSON into V8 heap and caused a deterministic OOM crash loop before agents could transition from `pausing` to `paused`.

Fix:
- In `agentInvocationStopBlocker`, query `leasesToRelease` first so `needsRelease` run IDs are known, then select only the 5 scalar columns read by the loop (`id`, `companyId`, `agentId`, `status`, `controllerLeaseExpiresAt`) and filter in SQL to non-terminal statuses, unexpired `controllerLeaseExpiresAt`, or run IDs in `needsRelease` / in-process tracking maps.
- In `agentExecutionStopBlocker`, check leases and coordinators first, then select only the 10 scalar columns needed by the stop-proof sweep and filter in SQL to non-terminal, unexpired controller-lease, cancelled, PID-bearing, or abandoned-coordinator runs; only load the full run row one-by-one when a cancelled PID-less run requires stop-proof inspection.
- Added unit tests in `server/src/services/agent-invocation-stop-blocker.test.ts` verifying scalar column projection and SQL terminal-run filtering.
