# The resolved-dependency backstop moves a stranded blocked issue whose blockers are all done back to `todo`

- Branch: `APP-7449-build-explicit-dependentdisposition-on-issue-cancel-24h-cancelled-blocker-escalation-and-all-done-dependency-ba`
- Upstream status: Not yet offered; generic, upstream candidate
- Disposition: upstream-pr — generic issue-graph liveness behaviour in upstream's own backstop
- Review-by: 2027-03-16
- Why-not-Layer-0: the stranded state is in upstream's issue graph and only the server's recovery backstop sees it under the issue lock; a plugin cannot change an issue's status inside that sweep, and no existing record covers `reconcileResolvedDependencyWakeBackstop`.

`reconcileResolvedDependencyWakeBackstop` re-woke a blocked issue whose blockers were all `done` but left it `blocked`. When the owner never ran, or ran and stopped without moving it, the issue kept reading as waiting on finished work, and once the wake for that ready state existed the backstop skipped it for good. Now, after every existing guard passes (not opened by its own assignee agent, no live run or queued wake, no pending interaction, no pause hold, wake circuit not backing off), `recovery/resolved-dependency-auto-heal.ts` also requires no `unblockDescriptor` and no execution recovery hold, then moves the issue `blocked` → `todo` through `issueService.update` with a locked-row check that it is still the same blocked cycle, keeps the `done` blocker edges, and logs `issue.updated` with `reasonCode: "resolved_dependency_backstop_auto_healed"`. The wake follows as before (`payload.autoHealed: true`); an issue whose wake already went out is healed but not woken again. `service.ts` gains the call and the `unblockDescriptor` column in the candidate query. No schema change.
