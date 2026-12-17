# Review-path recovery: reconcile linked PRs, keep transient retries, guard empty review stages (APP-7451)

- Branch: `APP-7451-build-pre-escalation-pr-reconciliation-transient-failure-retry-preservation-and-empty-participant-guard-for-rev`; test-full follow-up: `APP-7825-build-fix-test-full-regressions-from-459-review-stage-mocks-and-452-slack-tx-count-ci-test-map-guard-paperclip` ([APP-7825](https://github.com/applyinnovations/paperclip/pulls?q=is%3Apr+in%3Atitle+APP-7825))
- Upstream status: Not yet offered; generic liveness fixes to upstream review-path recovery, upstream candidate.
- Disposition: upstream-pr
- Review-by: 2027-03-16
- Why-not-Layer-0: The behavior lives in the server's review-path recovery transaction (`escalateExhaustedIssueReviewPathRecovery`, under the issue `FOR UPDATE` fence) and the issue create/update routes. A plugin, `deployments`, `xlab-containers` or config cannot run inside that fence or reject an execution policy before it is saved, and no carried record covers review-path recovery.

Approved and merged tasks were stranded `blocked` on the Code Reviewer with a Board-owned `missing_disposition` (`issue_review_path_lost`, `recoveryAttempt: 1 / maxRecoveryAttempts: 1`). Three causes, three fixes:

1. **A corrective run that never completed no longer spends the single recovery attempt.**
   `escalateExhaustedIssueReviewPathRecovery` escalated on any terminal corrective run, so one infrastructure blip (`adapter_failed`, `setup_failed`, cancellation, timeout) during the repair blocked the task for good. A corrective run that did not succeed (`isTransientReviewPathRecoveryFailure`; person- or account-owned failures such as `operator_interrupted` or `configuration_incomplete` still escalate) is now queued again through `buildReviewPathTransientRetryWake`, at most `REVIEW_PATH_TRANSIENT_RETRY_MAX` (3) times, counted in the run context as `reviewPathTransientRetryCount` (separate from `reviewPathRecoveryAttempt`). Each retry wake keys on `issue_review_path_lost:<issue>:<fingerprint>:transient:<n>`, so the existing partial unique index (`agent_wakeup_requests_review_path_recovery_idempotency_uq`) keeps concurrent finalizers to one wake. Escalation now happens only when a corrective run succeeded without a maintained path, the retries are spent, or the retry wake is refused. The run-finalization caller (`run-lifecycle.ts`) and the stranded-work sweep (`recovery/service.ts`) pass their wake function; the sweep counts a queued retry or reconciliation as handled. The generic bounded run retry still runs first: while its scheduled retry is the issue's latest run, the escalation fence does nothing.
2. **Linked pull requests are reconciled before escalating.**
   Under the same issue fence, before creating the `missing_disposition` action, `reconcileReviewPathPullRequests` (`recovery/review-path-pr-reconciliation.ts`) reads the issue's `pull_request` work products (status, review state, metadata; no GitHub call):
   - every tracked PR merged → the task is marked `done` with a system comment and `issue.review_path_reconciled_pr_merged`;
   - an open PR the execution policy already approved (`executionState` completed with `lastDecisionOutcome: "approved"` and every stage in `completedStageIds`) with no draft, conflict, requested-changes or failed-approval signal → the outcome final approval would have applied (`finalStageApprovalOutcome`: hand back to the return assignee and wake it, or close when completion was requested), with `issue.review_path_reconciled_pr_approved`;
   - anything else (no PR, closed unmerged, unapproved, conflicting, changes requested) escalates as before. The update runs in a savepoint; if it is refused (for example an open required quality review) the task escalates unchanged.
3. **Review stages need an active participant.**
   `POST /api/companies/:companyId/issues`, the child-issue create route and `PATCH /api/issues/:id` reject (HTTP 422, `review_stage_no_active_participants`) an execution policy whose `review` stage has no participant or only agents that are terminated or not in the company (`services/review-stage-participants.ts`). Previously normalization silently dropped such a stage. A monitor-only `PATCH` keeps the stored stages and is not checked. When `PATCH` would enter a saved `review` stage whose participants (other than the executor) have all been terminated or removed since, the same 422 refuses the transition instead of parking the task in a dead `in_review`.

Follow-up (APP-7825): the mocked route suites `issue-comment-reopen-routes`, `issue-update-comment-wakeup-routes` and `issue-activity-events-routes` stub `agentService.getById` with an active in-company reviewer where a test saves or enters a review stage, and `.xlab/ci-test-map.txt` runs them, with `issue-execution-policy-routes`, on PRs that change `review-stage-participants.ts`, `issue-execution-policy.ts` or `routes/issues.ts`.

No migrations: retry counts live in the run context, and results use existing `issue_recovery_actions`, `issue_comments` and `activity_log` rows.

## Footprint (`upstream-pr`)

| File | Kind | Why it stays |
| --- | --- | --- |
| `server/src/services/recovery/review-path-recovery.ts` | upstream | Transient-failure classification and the bounded retry wake builder |
| `server/src/services/recovery/review-path-recovery-escalation.ts` | upstream | Reconcile linked PRs, queue the transient retry, then escalate |
| `server/src/services/recovery/review-path-pr-reconciliation.ts` | fork seam | Pure linked-PR classification read by the escalation |
| `server/src/services/review-stage-participants.ts` | fork seam | Review-stage participant validation and stage-entry guard |
| `server/src/services/heartbeat/run-lifecycle.ts` | upstream | Passes `enqueueWakeup` to the escalation (one line) |
| `server/src/services/recovery/service.ts` | upstream | Passes the wake function and handles the new escalation result |
| `server/src/routes/issues.ts` | upstream | Calls the participant checks on create, update and review-stage entry |
| `server/src/services/recovery/review-path-recovery-guards.test.ts` | fork test file | Unit tests for the classifiers and the participant guard |
| `server/src/__tests__/heartbeat-issue-liveness-escalation.test.ts` | upstream test | Escalation integration tests for transient retries and PR reconciliation |
| `server/src/__tests__/issue-execution-policy-routes.test.ts` | upstream test | Route tests for the 422 on create, update and stage entry |
| `server/src/__tests__/issue-comment-reopen-routes.test.ts` | upstream test | Stubs an active reviewer for a review-stage entry |
| `server/src/__tests__/issue-update-comment-wakeup-routes.test.ts` | upstream test | Stubs an active reviewer for a review-stage entry |
| `server/src/__tests__/issue-activity-events-routes.test.ts` | upstream test | Stubs an active reviewer for a saved review stage |
