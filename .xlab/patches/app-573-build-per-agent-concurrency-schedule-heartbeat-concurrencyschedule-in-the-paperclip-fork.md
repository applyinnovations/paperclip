# Per-agent time-of-day concurrency cap (`heartbeat.concurrencySchedule`)

- Branch: `APP-573-build-per-agent-concurrency-schedule-heartbeat-concurrencyschedule-in-the-paperclip-fork` ([#159](https://github.com/applyinnovations/paperclip/pull/159)); `APP-7816-build-honour-concurrencyschedule-effective-cap-in-run-slot-admission-and-queued-run-dispatch-liveness`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr

Board decision 2026-11-25 (APP-571): 4 concurrent runs per agent by day, 2 in the evening, because about 15 sandboxes at once overheated one node and loaded another. `runtimeConfig.heartbeat.concurrencySchedule` (IANA `timezone`, local `HH:MM` windows that may wrap midnight, lowest overlapping cap wins) sets the cap `startNextQueuedRunForAgent` claims under; running runs are never stopped. A one-shot deadline worker (`server/src/services/heartbeat/concurrency-schedule-work.ts`) starts queued runs when a cap rises. It is recomputed after each pass, at startup and on agent timer notifications; there is no polling. Malformed schedules are a `400`; the agent read reports `effectiveMaxConcurrentRuns`. No schema change.

## Where it lives

- `server/src/services/heartbeat/concurrency-schedule.ts` (pure cap and next-rise computation), called from `parseHeartbeatPolicy` in `timer-policy.ts`.
- `assertAgentRunSlotFree` (`server/src/services/heartbeat/run-slot-admission.ts`) and the undispatched-queued-run listing (`server/src/services/queued-run-dispatch-liveness.ts`) read the same `parseHeartbeatPolicy(agent, now).maxConcurrentRuns` (APP-7816, below).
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

## Checkpoint `f91e05406d0c` (APP-1766)

- Upstream deleted `doc/SPEC-implementation.md` (#20565), so its `concurrencySchedule` line is gone with it. This record is now the only description of the field.
- Startup registers the worker as its own isolated `pass("ConcurrencySchedule", …)` in upstream's `runStartupRecoveryPasses`, right after `RunDispatch`. It no longer adds a top-level `if (config.heartbeatSchedulerEnabled)` line.
- Upstream added a second, SQL-side limit, `maxConcurrentRunsSql()`, checked by `assertAgentRunSlotFree` when a run is claimed and by the undispatched-queued-run liveness listing. It reads only the base `heartbeat.maxConcurrentRuns`, so until APP-7816 a window above the base was refused at claim time (every claim rolled back with `AgentRunSlotsFull`), and a window below the base left the agent's queued runs reported as undispatched.

## Admission and liveness follow the schedule (APP-7816)

Both call sites now use the cap `startNextQueuedRunForAgent` claims under, so windows may raise as well as lower the cap:

- `assertAgentRunSlotFree(tx, run, now = new Date())` reads the agent's `adapterType`, `adapterConfig` and `runtimeConfig` and compares running runs with `parseHeartbeatPolicy(agent, now).maxConcurrentRuns`.
- `readUndispatchedQueuedRuns` / `listUndispatchedQueuedRuns` take an optional `now`. Before paging, `readAgentRunCaps` computes `parseHeartbeatPolicy(agent, now).maxConcurrentRuns` once for every agent in scope with a queued run, and `undispatchedQueuedRunPageQuery` compares live runs with that cap, passed as one `jsonb` parameter. An agent queued after the caps were read falls back to `maxConcurrentRunsSql()`. The cap filter stays in SQL, so a short page still ends the set and the cursor never skips a row.
- `parseHeartbeatPolicy` accepts any `Pick` of `adapterType`, `adapterConfig` and `runtimeConfig` (the only fields it reads), so neither caller casts a partial row.
- `maxConcurrentRunsSql()` stays for the liveness fallback and the restart-chaos evidence snapshot (`tests/restart-chaos/wake-evidence.ts`), which records the base cap of agents without schedules.
- Checkpoint `1aadbd1962a8`: upstream merged its claim-time checks into one query, `assertNoExternalOverlapAndRunSlotFree` in `heartbeat/run-slot-admission.ts`, which compares running runs with `maxConcurrentRunsSql()`. The fork version reads the agent's config in that query and takes the cap from `parseHeartbeatPolicy(agent, now)`, as `assertAgentRunSlotFree` does. The running count keeps the operator-required filter (`runOccupiesConcurrencySlotSql`, APP-5567).

Tests: `server/src/services/heartbeat/run-slot-admission-concurrency-schedule.test.ts`.
