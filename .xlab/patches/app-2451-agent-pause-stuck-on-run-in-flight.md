# End a lifecycle step that stays pending, name what it waits for, and let a resume supersede a pending pause (APP-2451)

- Branch: `APP-2451-agent-pause-never-completes-for-agents-with-a-run-in-flight-retries-silently-for-hours-and-blocks-resume` ([#243](https://github.com/applyinnovations/paperclip/pull/243))
- Upstream status: Not yet offered; generic, upstream candidate

A pause whose Stop could not be confirmed (an agent with a run in flight)
returned `pending` from the host step on every attempt. The worker deferred it
for 2 s without an error or a log line, so four agents retried about 1,200
times over six hours, and a board resume could not take effect because
`resume` on a `pausing` agent only removed the holds and waited for the pause
to complete.

- `agentExecutionsHaveStopped` and `stopInvocationsForAgents` report the first
  unmet condition (`run_not_terminal`, `controller_lease_held`,
  `process_alive`, ...) with the run or lease id. The driver returns it as a
  `LifecyclePending`, and the worker logs it once when the wait begins
  ("Agent lifecycle step waiting").
- The worker records `pendingSince` on the operation. A host or plugin step
  still pending after 30 minutes is parked (`retryRequired`) with the
  classified `lifecycle_step_timed_out` error in `lifecycleError`; Retry
  clears it. `pendingLifecycleWork` now skips any parked phase, not only
  `verifying`.
- `lifecycleFailureCode` searches the whole cause chain and aggregated
  errors, so a wrapped `ECONNREFUSED` is no longer `unclassified`. Failure logs
  add error class names and identifier-shaped codes, never messages.
- An explicit resume that leaves no hold moves a `pausing` agent straight to
  `resuming`; the new operation fences the superseded pause's worker. Budget
  and company reconciles keep the existing finish-then-resume behaviour.

No schema change (`pendingSince` lives in the `lifecycleOperation` JSON).
