# Stall wakes and transient retries stop re-running setup failures a retry cannot fix (`inherited_workspace_reuse_unavailable`, stall-wake backoff)

- Branch: `APP-2521-non-retryable-setup-failure-stall-wakes` ([#246](https://github.com/applyinnovations/paperclip/pull/246))
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: keep-minimal

On 2026-12-03 `issue_blocker_stalled` woke APP-1037 24 times in 3.5 h. Every run failed setup the same way: its `reuse_existing` execution workspace was archived after a failed reopen. APP-652 and two Calile issues (THE-11, THE-131, `workspace_validation_failed`) did the same, about every 10 minutes for a day (APP-2521). The stall sweep treated each failed wake as refused and retried it after 10 minutes, so long as the stall lasted.

- An inherited `reuse_existing` workspace that cannot be restored at all (archived, closed or gone) now fails setup with `workspace_validation_failed` (reason `inherited_workspace_reuse_unavailable`, fingerprint per workspace) instead of `setup_failed`. Transient retry skips it, and the issue gets one validation recovery action.
- When a waiter's latest stall wake that ran (for any stall or recovery action) failed deterministically (`workspace_validation_failed`, configuration incomplete, project access denied, `low_trust_*`), the sweep wakes that waiter for no stall while its setup prerequisites are unchanged. Each stall wake records a digest of them in its payload (`waiterSetupPrerequisites`, from `setupPrerequisitesKey`): the issue's workspace binding and settings, the bound workspace's status, the assignee, the agent's adapter, runtime configuration, environment and permissions, the project's visibility, git authority and repositories, and the agent's project access. Repairing any of them (unarchive, clear the binding, fix the model, grant access, reassign) lets the stall through again.
- A waiter with a stall wake still queued, deferred or claimed gets no second one until it settles.

No schema change.

## Where it lives

- Inline in `server/src/services/heartbeat/workspaces.ts` (`provisionExecutionWorkspaceForFreshnessDecision`): the unrestorable-reuse branch throws `WorkspaceValidationFailure` and not `Error`.
- `server/src/services/recovery/stall-wake-setup-prerequisites.ts` (fork-owned): `isDeterministicSetupFailureCode`, `setupPrerequisitesKey` and `waiterStallWakeSetup`, which reads the waiter's setup inputs itself.
- `server/src/services/recovery/blocker-stall-wakeups.ts` (`wakeWaitersOfStalledIssues`): three thin calls in upstream's loop: the deterministic-failure check after upstream's delivered check, the pending-wake check after upstream's carried-run check, and `waiterSetupPrerequisites` on the wake payload.
- Tests: `server/src/__tests__/stall-wake-setup-failure.test.ts` (fork-owned) and `server/src/__tests__/heartbeat-workspace-session.test.ts` (upstream file, with changed cases).

## Checkpoint `f91e05406d0c` (APP-1766)

Upstream's checkpoint rewrote the stall sweep: a stall's failed runs are retried with a doubling wait and given up after `MAX_FAILED_STALL_DELIVERIES` (3), and a held remote workspace defers the wake. That supersedes this patch's own doubling backoff (`refusedStallWakeRetryDelayMs`, capped at 6 h), which is dropped. The per-waiter rules upstream lacks (deterministic setup failures settle every stall until a prerequisite changes; one pending stall wake per waiter) moved into the fork-owned file above. Upstream pruned `issue-blocker-stall-wakeups.test.ts` (#22831); the fork's cases moved to `stall-wake-setup-failure.test.ts`, without the dropped backoff case.

## Why `keep-minimal`

Both changes are inside the decisions upstream's functions make: which error class setup throws, and whether the sweep's existing-wake check lets a new wake through. Neither function has a hook or policy parameter to plug into, so a wrapper or plugin cannot change them. The fix is a bug fix in upstream behaviour and is generic. Offer it upstream after it has run in production, and switch to `upstream-pr` with the PR link. Drop this record (`drop-on-upstream`) if upstream stops re-waking deterministic setup failures itself.
