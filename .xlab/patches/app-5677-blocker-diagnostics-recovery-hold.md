# Blocker diagnostics: no false `done_but_blocking`, report execution recovery holds; company context on dependency-wake backstop warnings

- Branch: `APP-5677-build-fix-done_but_blocking-diagnostic-recovery-hold-visibility-and-zombie-metric-exclusions-paperclip` ([#455](https://github.com/applyinnovations/paperclip/pull/455))
- Upstream status: Not yet offered; generic bug fix, upstream candidate
- Disposition: upstream-pr — fixes upstream's blocker diagnostics (#9114) and dependency-wake backstop logs (#22818); drop once upstream takes it
- Review-by: 2027-03-16
- Why-not-Layer-0: the diagnostics responses and the backstop warnings are built inside upstream's `server/src/routes/issues.ts` and `server/src/services/recovery/service.ts`; a plugin cannot change a core route's response or a core service's log fields, and no existing record carries these functions.

`GET /api/issues/:id/diagnostics/blockers` (and the wake and subtree diagnostics built from it) flagged every `done` blocker on a `blocked` issue as `done_but_blocking`, even when an open, `cancelled` or finalize-pending sibling explained the hold, when part of the set was hidden or truncated, or when an active execution recovery hold kept the issue blocked on purpose (agents get 409 from `assertAgentMayLeaveBlocked`). Sweeps read those as stale blocker holds. `buildIssueBlockerDiagnosticsResponse` now sets the flag only when the visible set is complete, `readiness.isDependencyReady` is true and there is no recovery hold. The hold is read with the same `getExecutionBlocker(..., { recoveryHoldOnly: true })` lookup the 409 guard uses (batched with `listExecutionBlockersForIssues` for subtree nodes) and returned as a new nullable `executionRecoveryHold` field (`recoveryActionId`, `cause`, `nextAction`) on the blocker response and subtree nodes; the blocker and wake diagnoses describe it instead of a stale hold.

The issue graph liveness backstop's `failed to enqueue dependency wake ...` warning now carries `companyId`, and `... is backing off blocked tasks whose resolved-dependency runs keep failing` is logged once per company with `companyId`. Message strings are unchanged. No schema change.
