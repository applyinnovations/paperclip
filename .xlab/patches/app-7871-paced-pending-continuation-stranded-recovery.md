# Stranded recovery recognizes paced pending continuations and the pre-provider setup max-age

- Branch: `APP-7871-build-prevent-24h-false-alarm-runtime_outage-escalations-on-paced-pending-continuations-paperclip` ([#505](https://github.com/applyinnovations/paperclip/pull/505))
- Upstream status: Not yet offered; generic bug fix in upstream code, upstream candidate
- Disposition: `upstream-pr` — small fix to upstream's stranded recovery, no deployment knowledge
- Review-by: 2027-03-17
- Why-not-Layer-0: The bug is in upstream's `reconcileStrandedAssignedIssues` (`server/src/services/recovery/service.ts`), which reads the issue and run rows inside the core recovery sweep. A plugin, deployment or config cannot change which execution paths that sweep counts or how long it defers a failed run to the assigned-work sweep. No carried patch record covers this code.

`reconcileStrandedAssignedIssues` disagreed with the assigned-work sweep about
when a task still has an automatic path. In production (APP-7830) a disk-full
outage failed 53 runs before provider work. Their continuations were recorded
within minutes, then waited for delivery behind the agent's paced recovery
queue (`QUEUED_RECOVERY_RUNS_PER_AGENT`). A day later the stranded sweep
blocked all 53 tasks and opened a false `runtime_outage:disk_full` issue,
because of two bugs:

- `hasActiveExecutionPath` did not count a durable pending continuation
  (`continuationDelivery: "pending"`) or a restored task's held wake. It now
  reads the same bounded predicate as the assigned-work sweep. That predicate
  is shared in `server/src/services/recovery/pending-continuation-path.ts`: a
  recent continuation, or one waiting behind its owner's queued recovery runs,
  counts as a path. An orphaned continuation does not, so it cannot hide a
  stall.
- `assignedWorkSweepOwnsFailedRun` always used the 24h bound. It now uses the
  bound the stranded hold uses (`strandedContinuationMaxAgeMs`), which is 7
  days for a setup failure before provider work. The recovery run projection
  (`run-result-read.ts`) now keeps the small `executionRecovery` marker so
  that this check can see the marker.

Regression tests are in
`server/src/__tests__/stranded-paced-pending-continuation.test.ts`.
