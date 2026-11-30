# Per-agent time-of-day concurrency cap (`heartbeat.concurrencySchedule`)

- Branch: `APP-573-build-per-agent-concurrency-schedule-heartbeat-concurrencyschedule-in-the-paperclip-fork` ([#159](https://github.com/applyinnovations/paperclip/pull/159))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

Board decision 2026-11-25 (APP-571): 4 concurrent runs per agent by day, 2 in the evening, because about 15 sandboxes at once overheated one node and loaded another. `runtimeConfig.heartbeat.concurrencySchedule` (IANA `timezone`, local `HH:MM` windows that may wrap midnight, lowest overlapping cap wins) sets the cap `startNextQueuedRunForAgent` claims under; running runs are never stopped. A one-shot deadline worker (`server/src/services/heartbeat/concurrency-schedule-work.ts`) starts queued runs when a cap rises. It is recomputed after each pass, at startup and on agent timer notifications; there is no polling. Malformed schedules are a `400`; the agent read reports `effectiveMaxConcurrentRuns`. No schema change.

## Where it lives

- `server/src/services/heartbeat/concurrency-schedule.ts` (pure cap and next-rise computation), called from `parseHeartbeatPolicy` in `timer-policy.ts`.
- `server/src/services/heartbeat/concurrency-schedule-work.ts`, registered beside the other delivery work in `server/src/index.ts`.
- `packages/shared/src/concurrency-schedule.ts` and `packages/shared/src/validators/concurrency-schedule.ts` for types and validation, hooked into the agent schemas with one call.

The feature is generic and config-driven (off unless a schedule is set), so offer it upstream as is and drop this record once upstream ships an equivalent.
