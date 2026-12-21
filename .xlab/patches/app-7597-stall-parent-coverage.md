# Keep Board recovery requests on the stalled issue (APP-7597)

- Branch: `APP-7597-build-stop-duplicate-board-request_confirmation-cards-from-issue_blocker_stalled-wakes-paperclip`
- Upstream status: Generic bug fix, not yet offered
- Disposition: keep-minimal
- Review-by: 2027-03-10
- Why-not-Layer-0: Plugins and deployment settings cannot select stall waiters or change native prompt and completion feedback. APP-2521 handles setup failures, a separate cause.

A wakeable parent handles recovery for sibling dependents. Each sweep checks coverage on demand. Siblings take over when the parent cannot act. A separate, cited request on the waiting task still qualifies for a human blocker.

- `server/src/services/recovery/blocker-stall-wakeups.ts` selects parent IDs and calls `server/src/services/recovery/stall-wake-parent-coverage.ts`. Both paths share the failed delivery count.
- `packages/adapter-utils/src/server-utils.ts` owns the wake predicate and role guidance. In `server/src/services/native-runtime/`, `native-execution-input.ts` substitutes the reminder, `native-completion-feedback.ts` passes the run context and `native-human-blocker-feedback.ts` corrects unsupported user blockers after checking evidence.
- `server/scripts/benchmark-blocker-stall-waiters.ts` adds the same parent ID projection to older benchmark baselines and reports the adjustment. SQL and parameter comparisons stay exact.
- Tests cover these paths in `server/src/__tests__/stall-wake-parent-coverage.test.ts`, `packages/adapter-utils/src/server-utils.test.ts`, `server/src/services/native-runtime/native-execution-input.test.ts` and `server/src/services/native-runtime/native-human-blocker-feedback.test.ts`.

The inline edits select behavior at existing decisions with no extension hooks. Drop them when upstream covers both routing and feedback.
