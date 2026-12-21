# End a lifecycle step that stays pending, name what it waits for, and let a resume supersede a pending pause (APP-2451)

- Branch: `APP-2451-agent-pause-never-completes-for-agents-with-a-run-in-flight-retries-silently-for-hours-and-blocks-resume` ([#243](https://github.com/applyinnovations/paperclip/pull/243))
- Upstream status: Not yet offered; generic, to be offered upstream after merge
- Disposition: upstream-pr
- Review-by: 2027-03-14

Lifecycle and placement: this is a generic bug fix in upstream's own agent
lifecycle module, and nothing in it is xlab-specific. Any Paperclip install
that pauses an agent while a run is in flight can retry silently forever and
lose a resume to the pending pause. Upstream `master` (`23ca89e3`, 2026-12-03)
has no equivalent: its worker has no pending ceiling, `resume` on `pausing`
still waits for the pause, and `lifecycleFailureCode` reads only one `cause`
level. It is offered upstream as one standalone PR after merge (linked here)
and dropped at the first intake that carries it, with any of our callers moved
to upstream's names. It stays inline, not in a plugin or adapter seam, because
each change belongs to a decision that is already inside upstream's state
machine. The pending ceiling sits in the worker loop that runs the steps,
the superseding resume in `changeLockedAgent`'s transition, the
`pendingSince` clean-up in the store's existing `jsonb` updates, and the
blocker classification in the existing return paths of
`agentExecutionsHaveStopped`. Plugins run as lifecycle steps and cannot change
how the worker defers them. A wrapper would have to duplicate those
functions. The new behaviour adds no config flag, because it is a fix, not an
option. Extends `app-400-pausing-and-stranded-queued-runs.md` (which also holds the
folded `unblock-pausing-cancelled-preparing-runs` record).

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
  clears it. Each step gets its own ceiling: completing the host or a plugin
  clears `pendingSince`, both in Postgres and in the running attempt. `pendingLifecycleWork` now skips any parked phase, not only
  `verifying`.
- `lifecycleFailureCode` searches the whole cause chain and aggregated
  errors, so a wrapped `ECONNREFUSED` is no longer `unclassified`. Failure logs
  add error class names and identifier-shaped codes, never messages.
- An explicit resume that leaves no hold moves a `pausing` agent straight to
  `resuming`; the new operation fences the superseded pause's worker. Budget
  and company reconciles keep the existing finish-then-resume behaviour.

No schema change (`pendingSince` lives in the `lifecycleOperation` JSON).

## Checkpoint `f91e05406d0c` (APP-1766)

Upstream's checkpoint already names what a pending Stop waits for:
`agentExecutionStopBlocker()` returns a reason, the driver returns
`{ pending: reason }`, and the store records `pendingReason` and
`pendingPasses` with a growing retry delay. That supersedes this patch's
`ExecutionStopBlocker` / `onBlocked` / `LifecyclePending` reporting, which is
dropped; the worker now passes upstream's reason through as `waitingFor`
(host: the blocker code or `host_step_pending`, plugin: `plugin_step_pending`)
and logs it once when the wait begins. The rest is carried on top of
upstream's interface: the 30-minute pending ceiling (`pendingSince`, recorded
alongside upstream's `pendingReason`), parking in any phase, the cause-chain
`lifecycleFailureCode` (after upstream's AI-connection classification),
`lifecycleErrorShape`, and the superseding resume.
