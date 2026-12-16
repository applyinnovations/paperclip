# Stop repeated equivalent native continuation recovery loops when the same failure cause persists

- Branch: `APP-5755-stop-repeated-equivalent-native-continuation-recovery-loops-when-the-same-failure-cause-persists`
- Upstream status: Not yet offered; generic bugfix candidate for upstream
- Disposition: `keep-minimal` — all streak detection, signature normalization, and settlement policy live in a new fork-owned module (`repeated-failure-continuation-brake.ts`), with minimal thin hooks in the upstream continuation/disposition callers. Offer upstream; switch to `drop-on-upstream` if upstream adopts a per-task same-cause continuation brake.
- Review-by: 2027-03-16
- Why-not-Layer-0: `continueFreshInTransaction`, `settleUnrecoverableExecutions`, `continueNativeInterruption`, and `assigned-work-sweep` make automatic fresh-continuation decisions directly inside the core server transaction with no plugin hook or external policy seam, and no existing patch record covers per-task repeated-equivalent-failure braking on fresh continuations.

When a persistent failure such as `adapter_failed` with `resultJson.failureCause = "workspace_git_scan_failed"` (for example, exhausted workspace manifest free-space reserve) recurred on a task, `continueFreshInTransaction` only enforced the rolling 1-hour `FRESH_CONTINUATIONS_PER_HOUR = 6` cap. Tasks bounced `in_progress -> blocked -> todo -> in_progress -> blocked` back-to-back 6 times per hour and resumed looping every hour as the rolling window slid forward.

## Where the code lives

- `server/src/services/recovery/repeated-failure-continuation-brake.ts` (fork-owned): deterministic failure signature computation (`computeFailureSignature`, combining `errorCode` with `resultJson.failureCause`, workspace failure reason, or normalized error text for generic codes), per-task consecutive same-cause streak detection (`detectRepeatedEquivalentFailure`, threshold = 3, resetting on succeeded runs, distinct failure signatures, forward progress via `lastUsefulActionAt`, or human Retry / user wakes, while exempting graceful `server_shutdown_interrupted`), halt note/evidence helpers, and native interruption hold settlement (`settleHaltedNativeInterruptionHold`).
- `server/src/services/recovery/repeated-failure-continuation-brake.test.ts` (fork-owned): unit and embedded-Postgres regression tests covering repeated `adapter_failed` + `workspace_git_scan_failed` halting cleanly without hourly re-trigger or disposition worker spin, distinct causes, graceful shutdown exemption, progress/success resets, human Retry and user-comment resets, dispatch-refusal markers, and native restart-class holds.

## Why the remaining hooks stay in upstream files

- `server/src/services/fresh-continuation-fallback.ts`: adds `RepeatedFailureHalt` (`kind: "repeated_failure_halted"`) to `FreshContinuationResult`, invokes `detectRepeatedEquivalentFailure` in `continueFreshInTransaction` before the rolling hourly cap when no explicit wake or post-failure user input is present, records `nextCheckAt: null` + `repeatedFailureBrake` + `nextAction` in `recordFreshContinuationCheck`, and restricts `heldExecutionsAwaitingFreshContinuation` so halted holds are only reconsidered when a person explicitly requests Retry (`personAsked`).
- `server/src/services/execution-recovery-resolution.ts`: lets `repeated_failure_halted` settle the task cleanly into a single `blocked` hold with `freshContinuationCheck.nextCheckAt = null`, `repeatedFailureBrake` evidence, and clear `nextAction` / activity / run-event metadata instead of looping.
- `server/src/services/native-interruption-continuation.ts`: delegates `repeated_failure_halted` from `continueNativeInterruption` to `settleHaltedNativeInterruptionHold`.
- `server/src/modules/run-dispatch/adapters/postgres.ts`: records the `repeated_failure_halted` check marker in `settleOlderRunHold` when a queued run is cancelled behind a halted blocker.
- `server/src/services/recovery/assigned-work-sweep.ts`: stops `assigned-work-sweep` from falling through to `enqueueWakeup` when `continueFromSavedWork` returns `repeated_failure_halted`.

No schema change.
