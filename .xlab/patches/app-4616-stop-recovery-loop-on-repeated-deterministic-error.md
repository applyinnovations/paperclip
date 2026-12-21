# Stop automatic recovery from re-waking an issue after 3 consecutive identical deterministic failures (`recovery/deterministic-recovery-loop-breaker.ts`)

- Branch: `APP-4616-recovery-re-wakes-an-issue-indefinitely-when-every-run-fails-with-the-same-deterministic-error`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal
- Review-by: 2027-03-21
- Why-not-Layer-0: Core recovery workers (`settleUnrecoverableExecutions`, `continueFreshInTransaction`, `deliverReconciledExecutions`, `deliverPendingRecoveryWakes`, and `assignedWorkSweep`) decide in-process inside the server whether to restore and re-wake a failed issue; no plugin hook, deployment config, or existing patch record intercepts these recovery loops.

On 2026-12-06 Builder ran 25 consecutive failed runs across APP-3951 and APP-4226, re-woken every 15–20 minutes by recovery (`issue_recovery_action_restored`) with the same deterministic Kubernetes `syncIn` tar error (and APP-4616 itself later looped 40+ times on `setup_failed: workspace_source_quarantined`). Fresh-continuation fallback only capped runs per rolling hour, so after backing off for an hour recovery kept restoring and re-waking the issue indefinitely.

Now recovery tracks consecutive recovery-triggered terminal runs on an issue that fail with the same `errorCode` and the same normalized `error` (normalizing per-attempt ephemeral values such as timestamps, UUIDs, long hex digests, pod/sandbox/run/lease/session IDs, PIDs, attempt numbers, loopback ports, and durations while keeping exit codes, file paths, and error names intact). After 3 consecutive identical deterministic failures:

- Recovery stops re-waking the issue, invalidates any pending automatic continuation delivery, moves the issue to `blocked` while keeping its current assignee unchanged, records one active board-owned `repeated_recovery_failure` action so sweeps leave the task alone while a human Retry remains unblocked, and posts one deduplicated system comment naming the repeating error and all failing recovery run IDs.
- A different `errorCode`, a different normalized `error`, a `succeeded` run, or a non-recovery run (such as a user Retry) resets the consecutive count.
- No schema or migration change.

## Where it lives

- Fork-owned: `server/src/services/recovery/deterministic-recovery-loop-breaker.ts` (`normalizeRecoveryError`, `detectConsecutiveDeterministicRecoveryFailure`, `readConsecutiveDeterministicRecoveryFailure`, `buildRepeatedRecoveryFailureComment`, `blockIssueForRepeatedRecoveryFailure`) and `server/src/__tests__/deterministic-recovery-loop-breaker.test.ts`.
- Thin inline calls in upstream recovery seams:
  - `server/src/services/fresh-continuation-fallback.ts`: check before creating a fresh continuation (when `!explicitWake`), returning `repeated_failure_blocked`, and skip `recordFreshContinuationCheck` for that verdict.
  - `server/src/services/execution-recovery-resolution.ts`: early-return on `repeated_failure_blocked` in `settleUnrecoverableExecutions`, and guard automatic deliveries in `deliverReconciledExecutions` (including already-pending continuations saved by an earlier release).
  - `server/src/services/native-interruption-continuation.ts`: return early on `repeated_failure_blocked` without scheduling a recheck.
  - `server/src/services/recovery/legacy-workspace-rehome.ts`: guard `deliverPendingRecoveryWakes` before emitting `issue_recovery_action_restored`.
  - `server/src/services/recovery/assigned-work-invariant.ts` & `server/src/services/recovery/assigned-work-sweep.ts`: recognize `repeated_recovery_failure` as a board wait and guard `claimContinuation` / `act` against re-waking.
  - `server/src/services/heartbeat/queue.ts`: skip coalesced automatic wakes when `continueFreshInTransaction` returns `repeated_failure_blocked`.

## Why `keep-minimal`

The loop is driven directly by upstream's core recovery workers and fresh-continuation fallback, which expose no extension hook or policy callback to veto an automatic re-wake or atomically transition the issue and recovery holds inside the same transaction. All detection, normalization, comment formatting, and transactional blocking live in the fork-owned module; each upstream file carries only a thin guard call. Generic bug fix suitable to offer upstream.
