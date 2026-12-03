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

## Upstream test edit (keep-minimal)

`server/src/__tests__/server-startup-feedback-export.test.ts` gains one line: a `registerConcurrencyScheduleWork` stub in its `heartbeatService` mock. This one line is `keep-minimal`; the feature itself stays `upstream-pr`.

That test replaces the whole `heartbeatService` with a hand-written object and boots `server/src/index.ts` with the scheduler on. With the scheduler on, startup calls `heartbeat.registerConcurrencyScheduleWork(...)` beside the other delivery workers, and without the stub the test fails with `TypeError: heartbeat.registerConcurrencyScheduleWork is not a function`. Every startup worker upstream registers this way has the same one-line stub in that mock, so any new startup worker needs one. It cannot move out:

- A fork-owned test file cannot add a method to a mock that file defines inline through `vi.hoisted`.
- Making startup tolerate a missing method (`heartbeat.registerConcurrencyScheduleWork?.(...)`) changes production code to suit a test, and would hide a real missing registration.
- Registering the worker inside the upstream `registerRunDispatchWork` wrapper instead would remove the `index.ts` line but would put more fork code into an upstream function and change the return value and `stop()` of a worker that six upstream test files use.

The line is part of the upstream PR: upstream needs the same stub once it takes the feature, so it goes away with this record.
